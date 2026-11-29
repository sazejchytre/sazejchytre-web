/**
 * Payload hooks on `users` that keep the administrator rules true from inside
 * the application.
 *
 *   beforeOperation  create: who may create an account (`decideCreation`)
 *                    create/update/resetPassword: the administrator password
 *                      policy for a new password
 *                    update/refresh/resetPassword: lock the account row before
 *                      Payload reads it (see CONSISTENCY)
 *                    login/resetPassword: remember the password for the
 *                      binding check, for this request only
 *   afterChange      a new password is verified with Payload's own sign-in, in
 *                    the same transaction, before the change can commit
 *   beforeLogin      bind the stored credential, after checking it
 *                    independently (`bindOnLogin`, `policy.ts` "usable")
 *   afterLogout      lock the account row before Payload reads it
 *   beforeDelete     the last usable administrator cannot be removed
 *   afterDelete      the removed account's binding goes with it
 *
 * Hooks rather than access rules: collection hooks run for every operation,
 * including calls made with `overrideAccess: true`, so one rule covers the
 * REST API, the admin panel and server code alike.
 *
 * CONSISTENCY UNDER CONCURRENT CHANGES. Payload's account operations
 * (update, refresh, logout, password reset, sign-in) read the `users` row and
 * then rewrite it. For every operation that reads inside its transaction, the
 * row is locked here first, so the read sees the latest commit and nothing
 * else can change the row before the operation ends. A sign-in reads before
 * its transaction begins, so it cannot be locked early; instead `bindOnLogin`
 * compares the committed credential with the one Payload authenticated and
 * refuses (rolling the whole sign-in back) when they differ.
 *
 * LOCK ORDER. Everything that takes the administrator advisory lock takes it
 * before any `users` row lock, and a row lock before the account's binding.
 * Sign-ins take no advisory lock. So none of these operations can wait for
 * each other in a cycle.
 *
 * LIMITS. Every transaction these hooks touch gets server-side statement and
 * lock-wait limits (`policy.ts`); a breach aborts the transaction in the
 * database.
 */
import { sql } from '@payloadcms/db-postgres/drizzle'
import {
  APIError,
  createLocalReq,
  Forbidden,
  ValidationError,
  type CollectionAfterChangeHook,
  type CollectionAfterDeleteHook,
  type CollectionAfterLogoutHook,
  type CollectionBeforeDeleteHook,
  type CollectionBeforeLoginHook,
  type CollectionBeforeOperationHook,
  type PayloadRequest,
} from 'payload'

import { USERS_SLUG } from '../access.ts'

import { isBootstrapContext } from './bootstrap.ts'
import { readCommittedCredential } from './committed.ts'
import {
  checkAdministratorPassword,
  verifyStoredPassword,
} from './credential.ts'
import {
  ADMINISTRATOR_LOCK_KEY,
  BINDING_KEY_PREFIX,
  DIGEST_SQL,
  HAS_CREDENTIAL_SQL,
  TRANSACTION_LOCK_TIMEOUT_MS,
  TRANSACTION_STATEMENT_TIMEOUT_MS,
  USABLE_ADMINISTRATORS_FROM_SQL,
  bindingKey,
  decideCreation,
  decideRemoval,
  isExplicitDevelopment,
} from './policy.ts'

type Executor = { execute: (query: unknown) => Promise<unknown> }

export const rowsOf = (result: unknown): Record<string, unknown>[] => {
  if (Array.isArray(result)) return result as Record<string, unknown>[]
  const rows = (result as { rows?: unknown[] } | undefined)?.rows

  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []
}

/**
 * A client error whose message reaches the caller. The name is set
 * explicitly: Payload only includes a message when the error has a name, and
 * the production bundle minifies class names to an empty string.
 */
export const conflict = (message: string) => {
  const error = new APIError(message, 409, null, true)
  error.name = 'AdministratorConflict'

  return error
}

const isConflict = (error: unknown): boolean =>
  (error as { name?: unknown }).name === 'AdministratorConflict'

/** A rejected password, reported on the password field (HTTP 400). */
const passwordRejected = (req: PayloadRequest, message: string) => {
  const error = new ValidationError({
    collection: USERS_SLUG,
    errors: [{ message, path: 'password' }],
    req,
  })
  error.name = 'ValidationError'

  return error
}

/**
 * The request's own transaction. Without one the locks would be released at
 * the end of their own statement and protect nothing, so the change is
 * refused instead of being made unprotected. Also refused when the
 * transaction has already ended: Payload then falls back to the pool, and a
 * write would land outside any transaction.
 */
export const transactionOf = async (req: PayloadRequest): Promise<Executor> => {
  const adapter = req.payload.db as unknown as {
    sessions?: Record<string, { db?: Executor } | undefined>
  }
  const transactionID =
    req.transactionID === undefined ? undefined : await req.transactionID
  const session =
    transactionID === undefined || transactionID === null
      ? undefined
      : adapter.sessions?.[String(transactionID)]

  if (!session?.db) {
    throw new APIError(
      'Administrator accounts can only be changed inside a transaction.',
      500,
    )
  }

  return session.db
}

export type TransactionLimits = {
  statementTimeoutMs: number
  lockTimeoutMs: number
}

export const DEFAULT_LIMITS: TransactionLimits = {
  statementTimeoutMs: TRANSACTION_STATEMENT_TIMEOUT_MS,
  lockTimeoutMs: TRANSACTION_LOCK_TIMEOUT_MS,
}

/**
 * `SET LOCAL statement_timeout` and `lock_timeout` for this transaction.
 * The first call in a transaction wins (marked with a transaction-local
 * setting), so limits chosen by the private command are not replaced by the
 * defaults when its own hooks run.
 */
export const applyTransactionLimits = (
  db: Executor,
  { statementTimeoutMs, lockTimeoutMs }: TransactionLimits = DEFAULT_LIMITS,
) =>
  db.execute(
    sql`SELECT CASE WHEN coalesce(current_setting('sazejchytre.admin_limits', true), '') = ''
               THEN set_config('statement_timeout', ${`${Math.trunc(statementTimeoutMs)}ms`}, true)
                    || set_config('lock_timeout', ${`${Math.trunc(lockTimeoutMs)}ms`}, true)
                    || set_config('sazejchytre.admin_limits', 'on', true)
               END`,
  )

export const lockAdministrators = (db: Executor) =>
  db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${ADMINISTRATOR_LOCK_KEY}))`,
  )

export type AccountCredential = {
  id: number
  email: string
  salt: string | null
  hash: string | null
}

/** Lock one account row for this transaction and read its credential. */
export const lockAccount = async (
  db: Executor,
  id: number,
): Promise<AccountCredential | undefined> => {
  const [row] = rowsOf(
    await db.execute(sql`
      SELECT u."id", u."email", u."salt", u."hash"
        FROM "users" u WHERE u."id" = ${id} FOR UPDATE`),
  )
  if (!row) return undefined

  return {
    id: Number(row.id),
    email: String(row.email ?? ''),
    salt: typeof row.salt === 'string' ? row.salt : null,
    hash: typeof row.hash === 'string' ? row.hash : null,
  }
}

/** Lock every account row, in id order (a bulk update). */
const lockAllAccounts = (db: Executor) =>
  db.execute(sql`SELECT "id" FROM "users" ORDER BY "id" FOR UPDATE`)

const usableFrom = sql.raw(USABLE_ADMINISTRATORS_FROM_SQL)

/** Usable administrators visible to this transaction, excluding some ids. */
export const countUsable = async (
  db: Executor,
  excluding: readonly number[] = [],
): Promise<number> => {
  const exclusion =
    excluding.length > 0
      ? sql` AND u."id" NOT IN (${sql.join(
          excluding.map((id) => sql`${id}`),
          sql`, `,
        )})`
      : sql``
  const [row] = rowsOf(
    await db.execute(
      sql`SELECT count(*)::int AS "count" FROM ${usableFrom}${exclusion}`,
    ),
  )

  return Number(row?.count ?? 0)
}

/**
 * The binding digest of one account if it is usable, as seen by this
 * transaction; otherwise undefined.
 */
export const usableDigest = async (
  db: Executor,
  id: number,
): Promise<string | undefined> => {
  const [row] = rowsOf(
    await db.execute(
      sql`SELECT k."data"->>'digest' AS "digest" FROM ${usableFrom} AND u."id" = ${id}`,
    ),
  )

  return typeof row?.digest === 'string' ? row.digest : undefined
}

/** Is this one account usable, as seen by this transaction? */
export const isUsable = async (db: Executor, id: number): Promise<boolean> =>
  (await usableDigest(db, id)) !== undefined

/**
 * Bind exactly this salt and hash of this account, in this transaction.
 *
 * Written only while the row still holds exactly these values, and it must
 * write exactly one binding: anything else returns false, and the caller
 * fails the operation. The digest is computed in the database.
 */
export const bindCredential = async (
  db: Executor,
  {
    id,
    salt,
    hash,
    via,
  }: { id: number; salt: string; hash: string; via: string },
): Promise<boolean> => {
  const rows = rowsOf(
    await db.execute(sql`
      INSERT INTO "payload_kv" ("key", "data")
      SELECT ${BINDING_KEY_PREFIX} || u."id"::text,
             jsonb_build_object(
               'digest', ${sql.raw(DIGEST_SQL)},
               'verifiedAt', now(),
               'via', ${via}::text)
        FROM "users" u
       WHERE u."id" = ${id}
         AND ${sql.raw(HAS_CREDENTIAL_SQL)}
         AND u."salt" = ${salt}::text
         AND u."hash" = ${hash}::text
      ON CONFLICT ("key") DO UPDATE SET "data" = EXCLUDED."data"
      RETURNING "key"`),
  )

  return rows.length === 1 && rows[0]?.key === bindingKey(id)
}

export const removeBinding = (db: Executor, id: number) =>
  db.execute(sql`DELETE FROM "payload_kv" WHERE "key" = ${bindingKey(id)}`)

const isAdministratorRequest = (req: PayloadRequest): boolean =>
  req.user?.collection === USERS_SLUG

/* -------------------------------------------------------------------------- */
/* Per-request state                                                          */
/* -------------------------------------------------------------------------- */
// Keyed by the request object and never put in `req.context`, so no password
// can end up in a log, a hook result or another request.

/** A new password, between `beforeOperation` and `afterChange`. */
const pendingPasswords = new WeakMap<PayloadRequest, string>()

/** Creations allowed for an administrator or the private command. */
const verifiedCreations = new WeakSet<PayloadRequest>()

/** Accounts this request created (Payload's setup flow then signs in). */
const createdAccounts = new WeakMap<PayloadRequest, Set<number>>()

/** The password a sign-in was given. */
const signInPasswords = new WeakMap<PayloadRequest, string>()

/** The new password of a password reset. */
const resetPasswords = new WeakMap<PayloadRequest, string>()

/**
 * Sign-ins started by `verifyPasswordInTransaction`: which account they must
 * return, and whether this transaction set the password ('set') or it was
 * already stored ('existing').
 */
type Verification = {
  expectedId: number
  mode: 'set' | 'existing'
  password: string
}
const verifications = new WeakMap<PayloadRequest, Verification>()

/**
 * Work for one request runs one item at a time. Bulk operations run their
 * per-document hooks concurrently inside ONE transaction; the advisory lock
 * is re-entrant within it and cannot order them, so they are queued here.
 */
type RequestState = { queue: Promise<unknown>; approvedRemovals: Set<number> }
const requestStates = new WeakMap<PayloadRequest, RequestState>()

const stateOf = (req: PayloadRequest): RequestState => {
  let state = requestStates.get(req)
  if (!state) {
    state = { queue: Promise.resolve(), approvedRemovals: new Set() }
    requestStates.set(req, state)
  }

  return state
}

const serialised = <T>(req: PayloadRequest, work: () => Promise<T>) => {
  const state = stateOf(req)
  const result = state.queue.then(work)
  state.queue = result.catch(() => undefined)

  return result
}

/* -------------------------------------------------------------------------- */
/* beforeOperation                                                            */
/* -------------------------------------------------------------------------- */

const checkNewPassword = (req: PayloadRequest, password: unknown) => {
  const verdict = checkAdministratorPassword(password)
  if (!verdict.ok) throw passwordRejected(req, verdict.error)
}

export const guardAdministratorChanges: CollectionBeforeOperationHook = async ({
  args,
  context,
  operation,
  req,
}) => {
  const data = (args as { data?: Record<string, unknown> }).data

  if (operation === 'login') {
    // Before Payload reads the account, outside any transaction. Kept only
    // for this request's `beforeLogin`.
    if (typeof data?.password === 'string') {
      signInPasswords.set(req, data.password)
    } else {
      signInPasswords.delete(req)
    }

    return args
  }

  if (operation === 'resetPassword') {
    checkNewPassword(req, data?.password)
    const db = await transactionOf(req)
    await applyTransactionLimits(db)
    // Lock the account the token belongs to before Payload looks the token
    // up. A recovery that cleared the token and committed first is then
    // seen, and the reset is refused as "token invalid".
    await db.execute(sql`
      SELECT "id" FROM "users"
       WHERE "reset_password_token" = ${String(data?.token ?? '')}
       ORDER BY "id" FOR UPDATE`)
    resetPasswords.set(req, String(data?.password))

    return args
  }

  if (operation === 'refresh') {
    const id = Number(req.user?.id)
    if (req.user?.collection === USERS_SLUG && Number.isInteger(id)) {
      const db = await transactionOf(req)
      await applyTransactionLimits(db)
      await lockAccount(db, id)
    }

    return args
  }

  if (operation !== 'create' && operation !== 'update') return args

  // Set or cleared at the start of every operation, so a password from an
  // earlier operation on the same request can never be re-used.
  const password = data?.password
  if (password !== undefined && password !== null && password !== '') {
    checkNewPassword(req, password)
    pendingPasswords.set(req, String(password))
  } else {
    pendingPasswords.delete(req)
  }
  verifiedCreations.delete(req)

  if (operation === 'update') {
    const db = await transactionOf(req)
    await applyTransactionLimits(db)
    const id = (args as { id?: unknown }).id
    if (id !== undefined && id !== null) await lockAccount(db, Number(id))
    else await lockAllAccounts(db)

    return args
  }

  const verdict = decideCreation({
    development: isExplicitDevelopment(),
    actorIsAdministrator: isAdministratorRequest(req),
    bootstrap: isBootstrapContext(context),
  })

  if (verdict.action === 'refuse') throw new Forbidden(req.t)

  if (verdict.action === 'allow-if-none-usable') {
    const db = await transactionOf(req)
    await applyTransactionLimits(db)
    await lockAdministrators(db)
    if ((await countUsable(db)) !== 0) {
      throw conflict(
        'A usable administrator already exists. Further administrators are created by a signed-in administrator.',
      )
    }
  }

  if (isAdministratorRequest(req) || isBootstrapContext(context)) {
    verifiedCreations.add(req)
  }

  return args
}

/* -------------------------------------------------------------------------- */
/* Re-verification of a password inside a transaction                         */
/* -------------------------------------------------------------------------- */

/** Context marker for the sign-in that re-verifies a password. */
export const REVERIFY_CONTEXT = 'sazejchytre.admin-reverify'

const sessionIds = async (db: Executor, id: number): Promise<string[]> =>
  rowsOf(
    await db.execute(
      sql`SELECT "id" FROM "users_sessions" WHERE "_parent_id" = ${id}`,
    ),
  ).map((row) => String(row.id))

/**
 * Prove a password against the stored credential with Payload's own sign-in,
 * inside the caller's transaction, check that the sign-in returned this
 * account, then discard the session it created. The binding itself is
 * written by `bindOnLogin`. Throws a 409 when the password is not accepted,
 * the account is locked out or anything about the binding fails; the
 * caller's transaction then rolls back.
 *
 * mode 'set': this transaction has just set the password and holds the row
 *   lock. The password is checked here first, so Payload's sign-in cannot
 *   fail on it: a failed sign-in records the failure from another
 *   connection, which would wait for this row lock while this transaction
 *   waits for the sign-in.
 * mode 'existing': the password is already stored (`verify`). The row is
 *   not locked before the sign-in, so a failure is recorded like any other.
 *
 * No timeout race: the sign-in is always awaited to the end, so nothing it
 * does can run after the caller's transaction has ended. Its statements are
 * bounded by the transaction's server-side limits.
 */
export const verifyPasswordInTransaction = async (
  req: PayloadRequest,
  {
    id,
    email,
    password,
    mode,
  }: { id: number; email: string; password: string; mode: 'set' | 'existing' },
): Promise<void> => {
  const db = await transactionOf(req)
  await applyTransactionLimits(db)

  if (mode === 'set') {
    const row = await lockAccount(db, id)
    if (!row || !(await verifyStoredPassword(password, row.salt, row.hash))) {
      throw conflict(
        'The new password could not be verified against the stored credential.',
      )
    }
  }

  const before = new Set(await sessionIds(db, id))

  const verifyReq = await createLocalReq(
    { context: { [REVERIFY_CONTEXT]: true } },
    req.payload,
  )
  // The sign-in joins the caller's transaction instead of opening its own.
  if (req.transactionID !== undefined) {
    verifyReq.transactionID = req.transactionID
  }
  verifications.set(verifyReq, { expectedId: id, mode, password })

  let result: { user?: { id?: unknown } }
  try {
    result = await req.payload.login({
      collection: USERS_SLUG,
      data: { email, password },
      depth: 0,
      req: verifyReq,
    })
  } catch (error) {
    if (isConflict(error)) throw error
    const { name, code } = error as { name?: unknown; code?: unknown }
    if (name === 'LockedAuth') {
      throw conflict(
        'The account is temporarily locked after failed sign-ins, so the password could not be verified. Wait for the lock to expire, or use the server-side recovery.',
      )
    }
    if (name === 'AuthenticationError' || name === 'ValidationError') {
      throw conflict(
        'The password could not be verified against the stored credential.',
      )
    }
    // A database error: a cancelled statement or lock wait, a lost
    // connection. Reported by class and SQLSTATE only.
    const detail = `${typeof name === 'string' ? name : 'Error'}${typeof code === 'string' ? ` ${code}` : ''}`
    throw conflict(`The verification did not complete (${detail}).`)
  }

  if (Number(result.user?.id) !== id) {
    throw conflict('The verifying sign-in returned a different account.')
  }

  // Still the caller's transaction (throws if it has ended).
  if ((await transactionOf(req)) !== db) {
    throw conflict('The transaction changed during verification.')
  }

  for (const sid of await sessionIds(db, id)) {
    if (!before.has(sid)) {
      await db.execute(sql`DELETE FROM "users_sessions" WHERE "id" = ${sid}`)
    }
  }
}

export const reverifyNewPassword: CollectionAfterChangeHook = async ({
  doc,
  operation,
  req,
}) => {
  const id = Number(doc.id)
  if (operation === 'create') {
    const created = createdAccounts.get(req) ?? new Set<number>()
    created.add(id)
    createdAccounts.set(req, created)
  }

  const password = pendingPasswords.get(req)
  if (password === undefined) return doc
  // A create by Payload's development setup flow is bound when it signs in.
  if (operation === 'create' && !verifiedCreations.has(req)) return doc

  await serialised(req, () =>
    verifyPasswordInTransaction(req, {
      id,
      email: String(doc.email),
      password,
      mode: 'set',
    }),
  )

  return doc
}

/* -------------------------------------------------------------------------- */
/* Binding on a successful sign-in                                             */
/* -------------------------------------------------------------------------- */

/**
 * Bind the credential Payload has just accepted, after checking it again.
 *
 * Runs inside the sign-in's (or reset's) transaction, after Payload recorded
 * the session. Every failure throws, and the whole sign-in rolls back.
 *
 *   1. The password must be known for this request and meet the
 *      administrator policy. (Under explicit development a sign-in with a
 *      password below the policy proceeds without a binding: nothing is
 *      enforced there.)
 *   2. The row is locked; nothing can commit a change to it until the end.
 *   3. The password is checked against exactly the locked salt and hash.
 *   4. For a sign-in to an existing account: the committed credential must
 *      be the one Payload authenticated (see CONSISTENCY above).
 *   5. Exactly that salt and hash are bound; exactly one row must be written.
 */
export const bindOnLogin: CollectionBeforeLoginHook = async ({ req, user }) => {
  const db = await transactionOf(req)
  await applyTransactionLimits(db)
  const record = user as { id?: unknown; salt?: unknown; hash?: unknown }
  const id = Number(record.id)

  const verification = verifications.get(req)
  const createdHere = createdAccounts.get(req)?.has(id) === true
  const mode: 'set' | 'existing' | 'reset' | 'sign-in' = verification
    ? verification.mode
    : resetPasswords.has(req)
      ? 'reset'
      : createdHere
        ? 'set'
        : 'sign-in'
  const password =
    verification?.password ??
    resetPasswords.get(req) ??
    signInPasswords.get(req)

  if (verification && verification.expectedId !== id) {
    throw conflict('The verifying sign-in returned a different account.')
  }
  if (!Number.isInteger(id) || password === undefined) {
    throw conflict('The sign-in could not be verified for this account.')
  }

  if (!checkAdministratorPassword(password).ok) {
    if (mode === 'sign-in' && isExplicitDevelopment()) return user
    throw conflict(
      'This password does not meet the administrator password policy. Set a new one with the server-side recovery.',
    )
  }

  const current = await lockAccount(db, id)
  if (
    !current ||
    current.salt === null ||
    current.hash === null ||
    !(await verifyStoredPassword(password, current.salt, current.hash))
  ) {
    throw conflict('The password does not match the stored credential.')
  }

  if (mode === 'sign-in' || mode === 'existing') {
    const committed = await readCommittedCredential(req.payload.db, id)
    if (committed === 'unknown' || committed === 'absent') {
      throw conflict(
        'The stored credential could not be confirmed. Try signing in again.',
      )
    }
    if (committed.salt !== record.salt || committed.hash !== record.hash) {
      throw conflict(
        'The password of this account was changed while the sign-in was in progress. Sign in again.',
      )
    }
  }

  const bound = await bindCredential(db, {
    id,
    salt: current.salt,
    hash: current.hash,
    via:
      mode === 'set'
        ? 'password-set'
        : mode === 'existing'
          ? 'verify'
          : mode === 'reset'
            ? 'password-reset'
            : 'sign-in',
  })
  if (!bound) {
    throw conflict('The credential could not be bound.')
  }

  return user
}

/* -------------------------------------------------------------------------- */
/* Logout                                                                     */
/* -------------------------------------------------------------------------- */

/** Lock the row before Payload's logout reads and rewrites it. */
export const lockOnLogout: CollectionAfterLogoutHook = async ({ req }) => {
  const id = Number(req.user?.id)
  if (req.user?.collection !== USERS_SLUG || !Number.isInteger(id)) return
  const db = await transactionOf(req)
  await applyTransactionLimits(db)
  await lockAccount(db, id)
}

/* -------------------------------------------------------------------------- */
/* Removal                                                                    */
/* -------------------------------------------------------------------------- */

const checkRemoval = async (
  req: PayloadRequest,
  id: number,
  approved: ReadonlySet<number>,
): Promise<'allow' | 'refuse'> => {
  const db = await transactionOf(req)
  await applyTransactionLimits(db)
  await lockAdministrators(db)
  const excluded = [...approved]

  return decideRemoval({
    targetIsUsable: !approved.has(id) && (await isUsable(db, id)),
    otherUsable: await countUsable(db, [...excluded, id]),
  })
}

export const refuseLastAdministratorRemoval: CollectionBeforeDeleteHook =
  async ({ id, req }) => {
    const state = stateOf(req)
    const numericId = Number(id)

    const verdict = await serialised(req, async () => {
      const result = await checkRemoval(req, numericId, state.approvedRemovals)
      // Recorded before the next queued check starts. If this removal later
      // fails for another reason, later checks under-count: they refuse more,
      // never less.
      if (result === 'allow') state.approvedRemovals.add(numericId)

      return result
    })

    if (verdict === 'refuse') {
      throw conflict('The last usable administrator account cannot be removed.')
    }
  }

export const removeBindingAfterDelete: CollectionAfterDeleteHook = async ({
  id,
  req,
}) => {
  await removeBinding(await transactionOf(req), Number(id))
}
