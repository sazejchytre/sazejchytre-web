/**
 * The private administrator commands, as functions over a Payload instance.
 * `src/scripts/admin-access.ts` is the shell entry point; tests call these
 * directly.
 *
 *   init     create the first administrator, while no usable one exists
 *   verify   prove an existing account's current password and bind it
 *   recover  set a new password on an existing account in any state
 *            (incomplete, corrupted, locked out, invalid lock), revoke its
 *            sessions and pending reset token, verify and bind it
 *   status   report, without credentials, what the presence check sees
 *
 * ATOMIC. Each command is ONE database transaction: the advisory lock, the
 * checks, every write and the verification commit together or not at all.
 * An interruption at any step — an error, Ctrl-C, a killed process, a lost
 * connection, the command deadline — rolls everything back, and the command
 * can simply be run again.
 *
 * CONFIRMED OUTCOME. Success is reported only when the database confirms it;
 * the command does not rely on the result of the adapter's
 * `commitTransaction`. It records its transaction id before committing and
 * afterwards asks the database, on another connection, whether that
 * transaction committed (`pg_xact_status`): PostgreSQL can roll a
 * transaction back at COMMIT (an error raised at COMMIT, or a transaction
 * already aborted by an earlier error). Then it checks, in one statement, that exactly the
 * account it changed is usable with exactly the binding it wrote. Only then
 * is the result returned:
 *
 *   rolled back       CommandRefusal, exit 1, nothing changed
 *   status unknown    CommandOutcomeUnknown, exit 4
 *   committed, but the account no longer matches (changed concurrently
 *   after the commit)  CommandOutcomeUnknown, exit 4
 *
 * BOUNDED. The transaction carries server-side statement and lock-wait
 * limits, so the database cancels anything that runs too long and the
 * transaction cannot commit. Every Payload call is awaited to its end before
 * the transaction is ended; nothing keeps running after a rollback. The
 * shell entry point adds a process deadline.
 *
 * LOCKED IN EVERY ENVIRONMENT. The lock and the checks do not depend on
 * NODE_ENV.
 *
 * NO SECRETS IN OUTPUT. Passwords come from the caller (a hidden prompt or
 * standard input, never an argument). Nothing returned or thrown by these
 * functions contains a password, salt, hash, digest or session token:
 * database errors are reduced to their class and SQLSTATE, because driver
 * messages can carry query parameters.
 *
 * NO EMAIL. Recovery never relies on Payload's password-reset email; this
 * deployment has no email adapter for administrators.
 */
import { sql } from '@payloadcms/db-postgres/drizzle'
import {
  commitTransaction,
  createLocalReq,
  initTransaction,
  killTransaction,
  type Payload,
  type PayloadRequest,
} from 'payload'

import { USERS_SLUG } from '../access.ts'

import { bootstrapContext } from './bootstrap.ts'
import {
  DEFAULT_LIMITS,
  applyTransactionLimits,
  countUsable,
  lockAdministrators,
  rowsOf,
  transactionOf,
  usableDigest,
  verifyPasswordInTransaction,
  type TransactionLimits,
} from './hooks.ts'
import {
  BINDING_KEY_PREFIX,
  DIGEST_SQL,
  HAS_CREDENTIAL_SQL,
  LOCKED_SQL,
  OUTCOME_UNKNOWN_EXIT_CODE,
  USABLE_ADMINISTRATORS_FROM_SQL,
  VALID_LOCK_STATE_SQL,
} from './policy.ts'

export class CommandRefusal extends Error {
  readonly exitCode: number
  /** False when the message already says what was or was not changed. */
  readonly appendNothingChanged: boolean
  constructor(message: string, exitCode = 2, appendNothingChanged = true) {
    super(message)
    this.name = 'CommandRefusal'
    this.exitCode = exitCode
    this.appendNothingChanged = appendNothingChanged
  }
}

/** The outcome could not be confirmed. Exit 4; the message says what is known. */
export class CommandOutcomeUnknown extends CommandRefusal {
  constructor(message: string) {
    super(message, OUTCOME_UNKNOWN_EXIT_CODE, false)
    this.name = 'CommandOutcomeUnknown'
  }
}

/**
 * Test hook: called at each step. Throwing (or never returning) interrupts.
 * At 'before-commit' it also receives the open transaction.
 */
export type Checkpoint = (
  step: string,
  transaction?: { execute: (query: unknown) => Promise<unknown> },
) => Promise<void> | void

export type CommandOptions = {
  checkpoint?: Checkpoint
  /** Server-side limits for the transaction (tests shorten them). */
  limits?: TransactionLimits
  /** Called right before COMMIT is sent: from here on the outcome is open. */
  onCommitStart?: () => void
}

export type CommandResult = {
  id: number
  usableAdministrators: number
  lines: string[]
}

/** A message that is safe to print: never a raw driver message. */
export const safeMessage = (error: unknown): string => {
  if (error instanceof CommandRefusal) return error.message
  const named = error as {
    name?: unknown
    status?: unknown
    message?: unknown
    code?: unknown
  }
  // Payload's own API errors carry fixed, value-free messages.
  if (
    typeof named.status === 'number' &&
    typeof named.message === 'string' &&
    named.message.length < 300 &&
    !/failed query|params:|insert into|update "|select /i.test(named.message)
  ) {
    return named.message
  }
  // The driver error is often wrapped (`cause`); only its SQLSTATE is used.
  const cause = (error as { cause?: { code?: unknown } }).cause
  const sqlState =
    typeof named.code === 'string'
      ? named.code
      : typeof cause?.code === 'string'
        ? cause.code
        : undefined
  const known = sqlState ? SQLSTATE_MEANINGS[sqlState] : undefined
  if (known) return `${known} (SQLSTATE ${sqlState}).`
  const name = typeof named.name === 'string' ? named.name : 'Error'

  return `${name}${sqlState ? ` ${sqlState}` : ''}`
}

/** Fixed, value-free explanations for the SQLSTATEs these commands meet. */
const SQLSTATE_MEANINGS: Record<string, string> = {
  '55P03':
    'A lock wait exceeded the limit: another change to administrator accounts is in progress. Try again when it has finished',
  '57014': 'A statement exceeded the time limit and was cancelled',
  '40P01': 'The database resolved a deadlock by cancelling this command',
  '08006': 'The database connection was lost',
}

type Pool = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>
}

const poolOf = (payload: Payload): Pool =>
  (payload.db as unknown as { pool: Pool }).pool

type Transaction = {
  req: PayloadRequest
  db: Awaited<ReturnType<typeof transactionOf>>
}

/** What the command established, checked again after the commit. */
type Established = { id: number; digest: string; lines: string[] }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Did this transaction commit? Asked on another connection. "in progress"
 * is waited out briefly: COMMIT may still be finishing when a connection
 * broke under it.
 */
export const transactionStatus = async (
  payload: Payload,
  xid: string,
): Promise<'committed' | 'aborted' | 'unknown'> => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let status: unknown
    try {
      const { rows } = await poolOf(payload).query(
        'SELECT pg_xact_status($1::xid8)::text AS "status"',
        [xid],
      )
      status = rows[0]?.status
    } catch {
      return 'unknown'
    }
    if (status === 'committed' || status === 'aborted') return status
    if (status !== 'in progress') return 'unknown'
    await sleep(100)
  }

  return 'unknown'
}

const inTransaction = async (
  payload: Payload,
  options: CommandOptions,
  work: (tx: Transaction) => Promise<Established>,
): Promise<CommandResult> => {
  const { checkpoint, limits = DEFAULT_LIMITS, onCommitStart } = options
  const req = await createLocalReq({ context: bootstrapContext() }, payload)
  await initTransaction(req)

  let established: Established
  let xid: string
  try {
    const db = await transactionOf(req)
    await applyTransactionLimits(db, limits)
    const [row] = rowsOf(
      await db.execute(sql`SELECT pg_current_xact_id()::text AS "xid"`),
    )
    xid = String(row?.xid ?? '')
    if (!/^\d+$/.test(xid)) throw new Error('no transaction id')
    await lockAdministrators(db)

    established = await work({ req, db })

    // The transaction must still be the one this command opened. If Payload
    // ended it underneath (it rolls back on any error inside a sign-in),
    // later statements would have run outside it.
    if ((await transactionOf(req)) !== db) {
      throw new Error('the transaction ended before the commit')
    }
    await checkpoint?.('before-commit', db)
  } catch (error) {
    await killTransaction(req)
    throw error
  }

  onCommitStart?.()
  try {
    await commitTransaction(req)
  } catch {
    throw new CommandOutcomeUnknown(
      'The commit did not answer normally, so its outcome is unknown. Run "status" to see the current state.',
    )
  }
  await checkpoint?.('after-commit')

  const status = await transactionStatus(payload, xid)
  if (status === 'aborted') {
    throw new CommandRefusal(
      'The database rolled the transaction back at commit.',
      1,
    )
  }
  if (status !== 'committed') {
    throw new CommandOutcomeUnknown(
      'Whether the transaction committed could not be confirmed. Run "status" to see the current state.',
    )
  }

  // One statement, one snapshot: exactly this account, usable, with exactly
  // the binding this command wrote. Another usable administrator cannot make
  // it pass, and a change made after the commit makes it fail.
  let confirmed = false
  let usable = 0
  try {
    const { rows } = await poolOf(payload).query(
      `SELECT EXISTS (SELECT 1 FROM ${USABLE_ADMINISTRATORS_FROM_SQL}
                         AND u."id" = $1 AND k."data"->>'digest' = $2) AS "confirmed",
              (SELECT count(*)::int FROM ${USABLE_ADMINISTRATORS_FROM_SQL}) AS "usable"`,
      [established.id, established.digest],
    )
    confirmed = rows[0]?.confirmed === true
    usable = Number(rows[0]?.usable ?? 0)
  } catch {
    throw new CommandOutcomeUnknown(
      'The transaction committed, but the result could not be read back. Run "status" to see the current state.',
    )
  }
  if (!confirmed) {
    throw new CommandOutcomeUnknown(
      `The transaction committed, but account id ${established.id} no longer matches it: another operation changed it at the same time. Run "status" to see the current state.`,
    )
  }

  return {
    id: established.id,
    usableAdministrators: usable,
    lines: established.lines,
  }
}

type LockState = 'none' | 'temporary' | 'invalid'

type AccountRow = {
  id: number
  email: string
  hasCredential: boolean
  lock: LockState
}

const LOCK_STATE_SQL = `CASE WHEN NOT ${VALID_LOCK_STATE_SQL} THEN 'invalid'
                             WHEN ${LOCKED_SQL} THEN 'temporary'
                             ELSE 'none' END`

/**
 * Find an account. Without `forUpdate` the row is NOT locked: a failed
 * sign-in records the failure from a separate connection (so the lockout
 * counts even when the sign-in's own transaction rolls back), and a row
 * lock held here would make that write wait for this transaction, which
 * waits for the sign-in.
 */
const findAccount = async (
  db: Transaction['db'],
  selector: { email?: string | undefined; id?: number | undefined },
  { forUpdate = false }: { forUpdate?: boolean } = {},
): Promise<AccountRow | undefined> => {
  const where =
    selector.id !== undefined
      ? sql`u."id" = ${selector.id}`
      : sql`lower(u."email") = lower(${selector.email ?? ''})`
  const [row] = rowsOf(
    await db.execute(sql`
      SELECT u."id", u."email",
             (${sql.raw(HAS_CREDENTIAL_SQL)}) AS "hasCredential",
             ${sql.raw(LOCK_STATE_SQL)} AS "lock"
        FROM "users" u WHERE ${where}
       ORDER BY ${
         selector.id !== undefined
           ? sql`u."id"`
           : sql`(u."email" = ${selector.email ?? ''}) DESC, u."id"`
       }
       LIMIT 1${forUpdate ? sql` FOR UPDATE` : sql``}`),
  )
  if (!row) return undefined

  return {
    id: Number(row.id),
    email: String(row.email ?? ''),
    hasCredential: row.hasCredential === true,
    lock: (['none', 'temporary', 'invalid'] as const).includes(
      row.lock as LockState,
    )
      ? (row.lock as LockState)
      : 'invalid',
  }
}

/** The digest of a now-usable account, or a refusal. */
const establishedDigest = async (
  db: Transaction['db'],
  id: number,
  failure: string,
): Promise<string> => {
  const digest = await usableDigest(db, id)
  if (digest === undefined) throw new CommandRefusal(failure, 1)

  return digest
}

/* -------------------------------------------------------------------------- */

export const initAdministrator = (
  payload: Payload,
  {
    email,
    name,
    password,
    ...options
  }: { email: string; name: string; password: string } & CommandOptions,
): Promise<CommandResult> =>
  inTransaction(payload, options, async ({ req, db }) => {
    await options.checkpoint?.('locked')
    const usable = await countUsable(db)
    if (usable > 0) {
      throw new CommandRefusal(
        `refused: ${usable} usable administrator(s) already exist. Create further administrators in the admin panel while signed in, or use "recover" for an existing account.`,
      )
    }
    if (await findAccount(db, { email })) {
      throw new CommandRefusal(
        'refused: an account with this email already exists but is not usable. Use "recover" for it.',
      )
    }

    // The creation hooks run inside this transaction: the locked "none
    // usable" check, then Payload's sign-in against the new credential,
    // which writes the binding.
    const created = await payload.create({
      collection: USERS_SLUG,
      data: { email, name, password },
      overrideAccess: true,
      context: bootstrapContext(),
      depth: 0,
      req,
    })
    const id = Number(created.id)
    await options.checkpoint?.('created')

    return {
      id,
      digest: await establishedDigest(
        db,
        id,
        'the new account could not be verified.',
      ),
      lines: [
        `administrator created (id ${id})`,
        'password verified with Payload sign-in and checked independently; credential bound; commit confirmed',
      ],
    }
  })

export const verifyAdministrator = (
  payload: Payload,
  {
    email,
    password,
    ...options
  }: { email: string; password: string } & CommandOptions,
): Promise<CommandResult> =>
  inTransaction(payload, options, async ({ req, db }) => {
    await options.checkpoint?.('locked')
    const account = await findAccount(db, { email })
    if (!account)
      throw new CommandRefusal('refused: no account with this email.')
    if (!account.hasCredential) {
      throw new CommandRefusal(
        'refused: the account has no usable stored credential. Use "recover" to set a new password.',
      )
    }
    if (account.lock === 'invalid') {
      throw new CommandRefusal(
        'refused: the account has a lockout state that Payload cannot have set (a lock longer than one lock period, or an invalid failure count). Use "recover" to reset it and set a new password.',
      )
    }
    if (account.lock === 'temporary') {
      throw new CommandRefusal(
        'refused: the account is temporarily locked after failed sign-ins. The lock expires by itself; "recover" clears it and sets a new password.',
        3,
      )
    }

    try {
      await verifyPasswordInTransaction(req, {
        id: account.id,
        email: account.email,
        password,
        mode: 'existing',
      })
    } catch (error) {
      const message = safeMessage(error)
      throw new CommandRefusal(
        /policy|changed while|did not complete|different account|could not be bound|could not be confirmed/.test(
          message,
        )
          ? `refused: ${message} Nothing was changed.`
          : 'refused: the password does not match the stored credential. Nothing else was changed; like any failed sign-in, the attempt counts towards the lockout.',
        2,
        false,
      )
    }
    await options.checkpoint?.('verified')

    return {
      id: account.id,
      digest: await establishedDigest(
        db,
        account.id,
        'the credential could not be bound.',
      ),
      lines: [
        `password verified for account id ${account.id}; credential bound; commit confirmed`,
      ],
    }
  })

export const recoverAdministrator = (
  payload: Payload,
  {
    email,
    id,
    name,
    password,
    ...options
  }: {
    email?: string | undefined
    id?: number | undefined
    name?: string | undefined
    password: string
  } & CommandOptions,
): Promise<CommandResult> =>
  inTransaction(payload, options, async ({ req, db }) => {
    await options.checkpoint?.('locked')
    // Locked: this command rewrites the row before it signs in, and the new
    // password is checked before Payload's sign-in, so no failure write can
    // be waiting behind this lock.
    const account = await findAccount(db, { email, id }, { forUpdate: true })
    if (!account) throw new CommandRefusal('refused: no such account.')
    const emailIsValid = /^[^@\s]+@[^@\s]+$/.test(account.email)
    if (!emailIsValid && email === undefined) {
      throw new CommandRefusal(
        'refused: the account has no valid email. Select it with --id and give the new address with --email.',
      )
    }

    // Clear the lockout (temporary or invalid) and any pending reset token,
    // and revoke every session: whoever holds one authenticated with the old
    // credential.
    await db.execute(sql`
      UPDATE "users"
         SET "lock_until" = NULL, "login_attempts" = 0,
             "reset_password_token" = NULL, "reset_password_expiration" = NULL
       WHERE "id" = ${account.id}`)
    await db.execute(
      sql`DELETE FROM "users_sessions" WHERE "_parent_id" = ${account.id}`,
    )
    await options.checkpoint?.('cleared')

    // Through Payload, so the new hash is Payload's own; the update hooks
    // check the policy, re-verify the password with Payload's sign-in in
    // this transaction and bind it.
    await payload.update({
      collection: USERS_SLUG,
      id: account.id,
      data: {
        password,
        // A damaged email is replaced only when a new one is given.
        ...(email !== undefined && !emailIsValid ? { email } : {}),
        ...(name ? { name } : {}),
      },
      overrideAccess: true,
      context: bootstrapContext(),
      depth: 0,
      req,
    })
    await options.checkpoint?.('password-set')

    // The verification sign-in created no lasting session; make sure.
    await db.execute(
      sql`DELETE FROM "users_sessions" WHERE "_parent_id" = ${account.id}`,
    )

    return {
      id: account.id,
      digest: await establishedDigest(
        db,
        account.id,
        'the account could not be verified after recovery.',
      ),
      lines: [
        `account id ${account.id} recovered: lockout cleared, sessions and reset token revoked, new password set`,
        'password verified with Payload sign-in and checked independently; credential bound; commit confirmed',
      ],
    }
  })

export type AccountStatus = {
  id: number
  state: 'usable' | 'unbound' | 'stale' | 'no-credential' | 'invalid-lock'
  locked: boolean
}

/** What the presence check sees, per account. No credentials are read out. */
export const administratorStatus = async (
  payload: Payload,
): Promise<{ usable: number; accounts: AccountStatus[] }> => {
  const { rows } = await poolOf(payload).query(`
    SELECT u."id",
           (${HAS_CREDENTIAL_SQL}) AS "hasCredential",
           ${VALID_LOCK_STATE_SQL} AS "validLock",
           k."data"->>'digest' IS NOT NULL AS "bound",
           (k."data"->>'digest' = ${DIGEST_SQL}) AS "matches",
           ${LOCKED_SQL} AS "locked"
      FROM "users" u
      LEFT JOIN "payload_kv" k ON k."key" = '${BINDING_KEY_PREFIX}' || u."id"::text
     ORDER BY u."id"`)
  const accounts = rows.map((row) => ({
    id: Number(row.id),
    locked: row.locked === true && row.validLock === true,
    state:
      row.hasCredential !== true
        ? ('no-credential' as const)
        : row.validLock !== true
          ? ('invalid-lock' as const)
          : row.bound !== true
            ? ('unbound' as const)
            : row.matches === true
              ? ('usable' as const)
              : ('stale' as const),
  }))

  return {
    usable: accounts.filter((account) => account.state === 'usable').length,
    accounts,
  }
}
