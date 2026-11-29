/**
 * Payload hooks on `users` that keep the administrator rules true from inside
 * the application.
 *
 *   beforeOperation  create: who may create an account (`decideCreation`);
 *                    create/update: remember a new password for re-verification
 *   afterChange      a new password is verified with Payload's own sign-in, in
 *                    the same transaction, before the change can commit
 *   beforeLogin      a password Payload has just accepted binds the stored
 *                    credential (`policy.ts`, "usable")
 *   beforeDelete     the last usable administrator cannot be removed
 *   afterDelete      the removed account's binding goes with it
 *
 * Hooks rather than access rules: collection hooks run for every operation,
 * including calls made with `overrideAccess: true`, so one rule covers the
 * REST API, the admin panel and server code alike.
 *
 * Every check that counts administrators first takes the same
 * transaction-scoped advisory lock, so concurrent creations, removals and
 * private-command runs are serialised. The lock is released when the
 * transaction ends.
 */
import { sql } from '@payloadcms/db-postgres/drizzle'
import {
  APIError,
  createLocalReq,
  Forbidden,
  type CollectionAfterChangeHook,
  type CollectionAfterDeleteHook,
  type CollectionBeforeDeleteHook,
  type CollectionBeforeLoginHook,
  type CollectionBeforeOperationHook,
  type PayloadRequest,
} from 'payload'

import { USERS_SLUG } from '../access.ts'

import { isBootstrapContext } from './bootstrap.ts'
import {
  ADMINISTRATOR_LOCK_KEY,
  BINDING_KEY_PREFIX,
  DIGEST_SQL,
  HAS_CREDENTIAL_SQL,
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

/**
 * The request's own transaction. Without one the advisory lock would be
 * released at the end of its own statement and protect nothing, so the
 * change is refused instead of being made unprotected.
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

export const lockAdministrators = (db: Executor) =>
  db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${ADMINISTRATOR_LOCK_KEY}))`,
  )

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

/** Is this one account usable, as seen by this transaction? */
export const isUsable = async (db: Executor, id: number): Promise<boolean> => {
  const [row] = rowsOf(
    await db.execute(
      sql`SELECT count(*)::int AS "count" FROM ${usableFrom} AND u."id" = ${id}`,
    ),
  )

  return Number(row?.count ?? 0) === 1
}

/**
 * Bind the account's stored credential, in this transaction.
 *
 * Written only when the stored salt and hash are the ones Payload just
 * accepted the password for, or were written by this same transaction
 * (Payload re-hashes or resets inside its own sign-in transaction). The
 * digest is computed in the database; salts and hashes are compared there
 * and never logged. Returns whether a binding was written.
 */
export const bindCredential = async (
  db: Executor,
  {
    id,
    verifiedSalt,
    verifiedHash,
    via,
  }: {
    id: number
    verifiedSalt: string | null
    verifiedHash: string | null
    via: string
  },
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
         AND ((u."salt" = ${verifiedSalt}::text AND u."hash" = ${verifiedHash}::text)
              OR u.xmin::text = (txid_current() % 4294967296)::text)
      ON CONFLICT ("key") DO UPDATE SET "data" = EXCLUDED."data"
      RETURNING "key"`),
  )

  return rows.length === 1
}

export const removeBinding = (db: Executor, id: number) =>
  db.execute(sql`DELETE FROM "payload_kv" WHERE "key" = ${bindingKey(id)}`)

const isAdministratorRequest = (req: PayloadRequest): boolean =>
  req.user?.collection === USERS_SLUG

/* -------------------------------------------------------------------------- */
/* Per-request state                                                          */
/* -------------------------------------------------------------------------- */

/**
 * A new password, held only between `beforeOperation` and `afterChange` of
 * the same request so it can be re-verified. Keyed by the request object,
 * never put in `req.context`, so it cannot end up in a log or a hook result.
 */
const pendingPasswords = new WeakMap<PayloadRequest, string>()

/** Creations allowed for an administrator or the private command. */
const verifiedCreations = new WeakSet<PayloadRequest>()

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
/* Creation                                                                   */
/* -------------------------------------------------------------------------- */

export const guardAdministratorChanges: CollectionBeforeOperationHook = async ({
  args,
  context,
  operation,
  req,
}) => {
  if (operation !== 'create' && operation !== 'update') return args

  // Set or cleared at the start of every operation, so a password from an
  // earlier operation on the same request can never be re-used.
  const password = (args as { data?: { password?: unknown } }).data?.password
  if (typeof password === 'string' && password.length > 0) {
    pendingPasswords.set(req, password)
  } else {
    pendingPasswords.delete(req)
  }
  verifiedCreations.delete(req)

  if (operation === 'update') return args

  const verdict = decideCreation({
    development: isExplicitDevelopment(),
    actorIsAdministrator: isAdministratorRequest(req),
    bootstrap: isBootstrapContext(context),
  })

  if (verdict.action === 'refuse') throw new Forbidden(req.t)

  if (verdict.action === 'allow-if-none-usable') {
    const db = await transactionOf(req)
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
/* Re-verification of a new password                                           */
/* -------------------------------------------------------------------------- */

/** Upper bound for one verification sign-in inside a transaction. */
const VERIFY_TIMEOUT_MS = 30_000

/** Context marker for the sign-in that re-verifies a new password. */
export const REVERIFY_CONTEXT = 'sazejchytre.admin-reverify'

const sessionIds = async (db: Executor, id: number): Promise<string[]> =>
  rowsOf(
    await db.execute(
      sql`SELECT "id" FROM "users_sessions" WHERE "_parent_id" = ${id}`,
    ),
  ).map((row) => String(row.id))

/**
 * Prove a password against the stored credential with Payload's own sign-in,
 * inside the caller's transaction, then discard the session that sign-in
 * created. The binding itself is written by `bindOnLogin`. Throws a 409 when
 * the password is not accepted or the account is locked out; the caller's
 * transaction then rolls back.
 */
export const verifyPasswordInTransaction = async (
  req: PayloadRequest,
  { id, email, password }: { id: number; email: string; password: string },
): Promise<void> => {
  const db = await transactionOf(req)
  const before = new Set(await sessionIds(db, id))

  const verifyReq = await createLocalReq(
    { context: { [REVERIFY_CONTEXT]: true } },
    req.payload,
  )
  // The sign-in joins the caller's transaction instead of opening its own.
  if (req.transactionID !== undefined) {
    verifyReq.transactionID = req.transactionID
  }

  try {
    // Bounded, so that nothing can hold the caller's transaction (and the
    // row locks in it) open indefinitely; on timeout the caller rolls back.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        req.payload.login({
          collection: USERS_SLUG,
          data: { email, password },
          depth: 0,
          req: verifyReq,
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('verification timed out')),
            VERIFY_TIMEOUT_MS,
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    const locked = (error as { name?: string }).name === 'LockedAuth'
    throw conflict(
      locked
        ? 'The account is temporarily locked after failed sign-ins, so the new password could not be verified. Wait for the lock to expire, or use the server-side recovery.'
        : 'The new password could not be verified against the stored credential.',
    )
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
  const password = pendingPasswords.get(req)
  if (password === undefined) return doc
  // A create by Payload's development setup flow is bound when it signs in.
  if (operation === 'create' && !verifiedCreations.has(req)) return doc

  await serialised(req, () =>
    verifyPasswordInTransaction(req, {
      id: Number(doc.id),
      email: String(doc.email),
      password,
    }),
  )

  return doc
}

/* -------------------------------------------------------------------------- */
/* Binding on a successful sign-in                                             */
/* -------------------------------------------------------------------------- */

export const bindOnLogin: CollectionBeforeLoginHook = async ({ req, user }) => {
  const db = await transactionOf(req)
  const record = user as { id?: unknown; salt?: unknown; hash?: unknown }
  await bindCredential(db, {
    id: Number(record.id),
    verifiedSalt: typeof record.salt === 'string' ? record.salt : null,
    verifiedHash: typeof record.hash === 'string' ? record.hash : null,
    via:
      req.context?.[REVERIFY_CONTEXT] === true ? 'password-change' : 'sign-in',
  })

  return user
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
