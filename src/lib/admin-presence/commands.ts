/**
 * The private administrator commands, as functions over a Payload instance.
 * `src/scripts/admin-access.ts` is the shell entry point; tests call these
 * directly.
 *
 *   init     create the first administrator, while no usable one exists
 *   verify   prove an existing account's current password and bind it
 *   recover  set a new password on an existing account in any state
 *            (incomplete, corrupted, locked out), revoke its sessions,
 *            verify and bind it
 *   status   report, without credentials, what the presence check sees
 *
 * ATOMIC. Each command is ONE database transaction: the advisory lock, the
 * checks, every write and the verification commit together or not at all.
 * An interruption at any step — an error, Ctrl-C, a killed process, a lost
 * connection — rolls everything back, and the command can simply be run
 * again. There is no intermediate state to clean up.
 *
 * LOCKED IN EVERY ENVIRONMENT. The lock and the checks do not depend on
 * NODE_ENV.
 *
 * NO SECRETS IN OUTPUT. Passwords come from the caller (a hidden prompt or
 * standard input, never an argument). Nothing returned or thrown by these
 * functions contains a password, salt, hash or session token: database
 * errors are reduced to their class and SQLSTATE, because driver messages
 * can carry query parameters.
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
  countUsable,
  isUsable,
  lockAdministrators,
  rowsOf,
  transactionOf,
  verifyPasswordInTransaction,
} from './hooks.ts'
import {
  BINDING_KEY_PREFIX,
  DIGEST_SQL,
  HAS_CREDENTIAL_SQL,
  LOCKED_SQL,
} from './policy.ts'

export class CommandRefusal extends Error {
  readonly exitCode: number
  constructor(message: string, exitCode = 2) {
    super(message)
    this.name = 'CommandRefusal'
    this.exitCode = exitCode
  }
}

/** Test hook: called at each step, inside the transaction. Throwing interrupts. */
export type Checkpoint = (step: string) => Promise<void> | void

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
  const name = typeof named.name === 'string' ? named.name : 'Error'
  const code = typeof named.code === 'string' ? ` ${named.code}` : ''

  return `${name}${code}`
}

type Transaction = {
  req: PayloadRequest
  db: Awaited<ReturnType<typeof transactionOf>>
}

const inTransaction = async <T>(
  payload: Payload,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> => {
  const req = await createLocalReq({ context: bootstrapContext() }, payload)
  await initTransaction(req)
  try {
    const db = await transactionOf(req)
    await lockAdministrators(db)
    const result = await work({ req, db })
    await commitTransaction(req)

    return result
  } catch (error) {
    await killTransaction(req)
    throw error
  }
}

type AccountRow = {
  id: number
  email: string
  hasCredential: boolean
  locked: boolean
}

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
             ${sql.raw(LOCKED_SQL)} AS "locked"
        FROM "users" u WHERE ${where}${forUpdate ? sql` FOR UPDATE` : sql``}`),
  )
  if (!row) return undefined

  return {
    id: Number(row.id),
    email: String(row.email ?? ''),
    hasCredential: row.hasCredential === true,
    locked: row.locked === true,
  }
}

/* -------------------------------------------------------------------------- */

export const initAdministrator = (
  payload: Payload,
  {
    email,
    name,
    password,
    checkpoint,
  }: { email: string; name: string; password: string; checkpoint?: Checkpoint },
): Promise<CommandResult> =>
  inTransaction(payload, async ({ req, db }) => {
    await checkpoint?.('locked')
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
    await checkpoint?.('created')

    if (!(await isUsable(db, id))) {
      throw new CommandRefusal('the new account could not be verified.', 1)
    }
    const total = await countUsable(db)
    await checkpoint?.('before-commit')

    return {
      id,
      usableAdministrators: total,
      lines: [
        `administrator created (id ${id})`,
        'password verified with Payload sign-in; credential bound',
      ],
    }
  })

export const verifyAdministrator = (
  payload: Payload,
  {
    email,
    password,
    checkpoint,
  }: { email: string; password: string; checkpoint?: Checkpoint },
): Promise<CommandResult> =>
  inTransaction(payload, async ({ req, db }) => {
    await checkpoint?.('locked')
    const account = await findAccount(db, { email })
    if (!account)
      throw new CommandRefusal('refused: no account with this email.')
    if (!account.hasCredential) {
      throw new CommandRefusal(
        'refused: the account has no usable stored credential. Use "recover" to set a new password.',
      )
    }
    if (account.locked) {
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
      })
    } catch {
      throw new CommandRefusal(
        'refused: the password does not match the stored credential. Nothing else was changed; like any failed sign-in, the attempt counts towards the lockout.',
      )
    }
    await checkpoint?.('verified')

    if (!(await isUsable(db, account.id))) {
      throw new CommandRefusal('the credential could not be bound.', 1)
    }

    return {
      id: account.id,
      usableAdministrators: await countUsable(db),
      lines: [
        `password verified for account id ${account.id}; credential bound`,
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
    checkpoint,
  }: {
    email?: string | undefined
    id?: number | undefined
    name?: string | undefined
    password: string
    checkpoint?: Checkpoint
  },
): Promise<CommandResult> =>
  inTransaction(payload, async ({ req, db }) => {
    await checkpoint?.('locked')
    // Locked: this command rewrites the row before it signs in, and the new
    // password cannot fail Payload's check, so no failure write can be
    // waiting behind this lock.
    const account = await findAccount(db, { email, id }, { forUpdate: true })
    if (!account) throw new CommandRefusal('refused: no such account.')
    const emailIsValid = /^[^@\s]+@[^@\s]+$/.test(account.email)
    if (!emailIsValid && email === undefined) {
      throw new CommandRefusal(
        'refused: the account has no valid email. Select it with --id and give the new address with --email.',
      )
    }

    // Clear the lockout and any pending reset token, and revoke every
    // session: whoever holds one authenticated with the old credential.
    await db.execute(sql`
      UPDATE "users"
         SET "lock_until" = NULL, "login_attempts" = 0,
             "reset_password_token" = NULL, "reset_password_expiration" = NULL
       WHERE "id" = ${account.id}`)
    await db.execute(
      sql`DELETE FROM "users_sessions" WHERE "_parent_id" = ${account.id}`,
    )
    await checkpoint?.('cleared')

    // Through Payload, so the new hash is Payload's own; the update hooks
    // re-verify it with Payload's sign-in in this transaction and bind it.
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
    await checkpoint?.('password-set')

    // The verification sign-in created no lasting session; make sure.
    await db.execute(
      sql`DELETE FROM "users_sessions" WHERE "_parent_id" = ${account.id}`,
    )
    if (!(await isUsable(db, account.id))) {
      throw new CommandRefusal(
        'the account could not be verified after recovery.',
        1,
      )
    }
    const total = await countUsable(db)
    await checkpoint?.('before-commit')

    return {
      id: account.id,
      usableAdministrators: total,
      lines: [
        `account id ${account.id} recovered: lockout cleared, sessions revoked, new password set`,
        'password verified with Payload sign-in; credential bound',
      ],
    }
  })

export type AccountStatus = {
  id: number
  state: 'usable' | 'unbound' | 'stale' | 'no-credential'
  locked: boolean
}

/** What the presence check sees, per account. No credentials are read out. */
export const administratorStatus = async (
  payload: Payload,
): Promise<{ usable: number; accounts: AccountStatus[] }> => {
  const pool = (
    payload.db as unknown as {
      pool: {
        query: (text: string) => Promise<{ rows: Record<string, unknown>[] }>
      }
    }
  ).pool
  const { rows } = await pool.query(`
    SELECT u."id",
           (${HAS_CREDENTIAL_SQL}) AS "hasCredential",
           k."data"->>'digest' IS NOT NULL AS "bound",
           (k."data"->>'digest' = ${DIGEST_SQL}) AS "matches",
           ${LOCKED_SQL} AS "locked"
      FROM "users" u
      LEFT JOIN "payload_kv" k ON k."key" = '${BINDING_KEY_PREFIX}' || u."id"::text
     ORDER BY u."id"`)
  const accounts = rows.map((row) => ({
    id: Number(row.id),
    locked: row.locked === true,
    state:
      row.hasCredential !== true
        ? ('no-credential' as const)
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
