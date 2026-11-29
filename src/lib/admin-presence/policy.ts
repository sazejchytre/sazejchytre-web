/**
 * Administrator presence: the policy, as pure values and functions.
 *
 * A production server serves traffic only while at least one USABLE
 * administrator exists. Administrator accounts come into existence only
 * through a signed-in administrator or the private command
 * (`src/scripts/admin-access.ts`). This file holds every decision behind those
 * rules; the modules next to it connect them to Payload, to the database and
 * to the server process.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHAT "USABLE" MEANS, AND WHAT IT DOES NOT PROVE
 *
 * A row in `users` (the only auth-enabled collection; every user in it is a
 * full administrator) is usable when all of these hold:
 *
 *   1. it has a well-formed email and a non-empty password salt and hash, and
 *   2. a CREDENTIAL BINDING exists for it whose digest equals the digest of
 *      the row's current id, salt and hash.
 *
 * A binding is written only inside a transaction in which Payload's own
 * password check has just accepted a password for exactly that salt and hash:
 * a successful sign-in, a password reset, a password change through Payload
 * (re-verified in the same transaction), or the private command. Any later
 * change to the salt or hash — a password change outside Payload, a corrupted
 * or partial restore, a hand-edited row — changes the digest, so the old
 * binding no longer matches and the account stops counting.
 *
 * What this proves: at some point, the stored credential was verified to
 * accept a password, and it has not changed since. What it does not prove:
 * that anyone still knows that password. The binding is evidence about the
 * stored credential, not about the person.
 *
 * A temporarily locked account (too many failed sign-ins) stays usable: the
 * lock expires by itself, and treating it as absence would let anyone stop
 * the site by failing to sign in five times. Locks are reported separately.
 *
 * Bindings live in Payload's internal key-value table (`payload_kv`), which
 * has no API access, so no schema change is needed.
 *
 * Dependency-free apart from Node built-ins: unit tests run it under Node's
 * type stripping.
 */

/* -------------------------------------------------------------------------- */
/* Timing                                                                      */
/* -------------------------------------------------------------------------- */

/** Probes START this far apart (start to start, not end to start). */
export const PROBE_CADENCE_MS = 5_000

/**
 * Hard deadline for one probe, connection included. When it passes, the
 * probe is abandoned and its connection destroyed.
 */
export const PROBE_DEADLINE_MS = 3_000

/**
 * Server-side limits sent with the query. Below the deadline, so the server
 * gives up on a lock wait or a slow statement before the client does.
 */
export const SERVER_STATEMENT_TIMEOUT_MS = 2_500

/**
 * Upper bound from a committed removal (or any change that leaves no usable
 * administrator) to the refusal, while the database answers.
 *
 * Probe k starts at a_k and its snapshot is taken no earlier than a_k. A
 * change committed at t ≥ a_k is seen by probe k+1, which starts at
 * a_k + CADENCE and settles by a_k + CADENCE + DEADLINE ≤ t + 8 s.
 */
export const ABSENCE_WINDOW_MS = PROBE_CADENCE_MS + PROBE_DEADLINE_MS

/**
 * Upper bound from the START of the last probe that confirmed a usable
 * administrator to the refusal, whatever the database does in between:
 * unreachable, locked, hung, or slow. Enforced by a separate watchdog timer,
 * not by the probe loop, so a probe that never settles cannot hold it off.
 */
export const STALE_LIMIT_MS = 15_000

/** How often the watchdog looks. The exit fires by STALE_LIMIT_MS at the latest. */
export const WATCHDOG_TICK_MS = 250

/**
 * Exit code when the server stops for lack of a usable administrator.
 * Distinct from a crash (1), so `docker ps -a` tells them apart.
 */
export const NO_ADMINISTRATOR_EXIT_CODE = 78

/* -------------------------------------------------------------------------- */
/* Environment                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Is this explicitly the development environment?
 *
 * Read from the raw variable, NOT from `src/lib/env.ts`: that schema defaults
 * a missing NODE_ENV to "development", which would make a missing value the
 * lenient one. Here only the exact string "development" is lenient; missing,
 * empty, "test", "production" and anything else get the production rules.
 * `next dev` sets it explicitly, so local development is unaffected.
 */
export const isExplicitDevelopment = (
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean => nodeEnv === 'development'

export type EnforcementContext = {
  nodeEnv: string | undefined
  /** `process.env.NEXT_PHASE`, set by Next while it builds. */
  nextPhase?: string | undefined
  /** `process.env.NEXT_RUNTIME`: 'nodejs' or 'edge'. */
  runtime?: string | undefined
}

/** Does this server process have to prove a usable administrator exists? */
export const isPresenceEnforced = ({
  nodeEnv,
  nextPhase,
  runtime,
}: EnforcementContext): boolean => {
  if (isExplicitDevelopment(nodeEnv)) return false
  // `next build` evaluates route modules to prerender them; nothing is
  // served from the build process and there may be no database.
  if (nextPhase === 'phase-production-build') return false
  // The check needs the database driver, which only the Node.js runtime has.
  if (runtime !== undefined && runtime !== 'nodejs') return false

  return true
}

/* -------------------------------------------------------------------------- */
/* Credential binding                                                         */
/* -------------------------------------------------------------------------- */

export const BINDING_KEY_PREFIX = 'sazejchytre:admin-credential:v1:'
const DIGEST_PREFIX = 'sazejchytre:admin-credential:v1|'

/** Key of the binding row for one user id. */
export const bindingKey = (userId: number | string): string =>
  `${BINDING_KEY_PREFIX}${String(userId)}`

/**
 * SQL for the digest of a `users` row aliased `u`. Computed in the database,
 * so salts and hashes never travel to the application to be compared.
 */
export const DIGEST_SQL = `encode(sha256(convert_to('${DIGEST_PREFIX}' || u."id"::text || '|' || u."salt" || '|' || u."hash", 'UTF8')), 'hex')`

/** SQL condition: the row has a well-formed email and a stored credential. */
export const HAS_CREDENTIAL_SQL =
  `u."email" ~ '^[^@[:space:]]+@[^@[:space:]]+$' ` +
  `AND coalesce(u."salt", '') <> '' AND coalesce(u."hash", '') <> ''`

/**
 * FROM/WHERE for usable administrators: `users u` joined to its binding `k`.
 * Shared by the presence probe, the removal guard and the private command,
 * so none of them can disagree about what is counted.
 */
export const USABLE_ADMINISTRATORS_FROM_SQL =
  `"users" u JOIN "payload_kv" k ON k."key" = '${BINDING_KEY_PREFIX}' || u."id"::text ` +
  `WHERE ${HAS_CREDENTIAL_SQL} AND k."data"->>'digest' = ${DIGEST_SQL}`

/** SQL: an account is locked out right now. */
export const LOCKED_SQL = `(u."lock_until" IS NOT NULL AND u."lock_until" > now())`

/** The presence probe's query: one row, `usable` and `locked` as integers. */
export const PRESENCE_SQL =
  `SELECT count(*)::int AS "usable", ` +
  `count(*) FILTER (WHERE ${LOCKED_SQL})::int AS "locked" ` +
  `FROM ${USABLE_ADMINISTRATORS_FROM_SQL}`

/* -------------------------------------------------------------------------- */
/* The presence check                                                         */
/* -------------------------------------------------------------------------- */

export type PresenceProbe =
  /** At least one usable administrator; `locked` of them are locked out now. */
  | { kind: 'present'; usable: number; locked: number }
  /** The query ran and found no usable administrator. */
  | { kind: 'absent' }
  /** The database answered, but has no administrator tables: an empty restore. */
  | { kind: 'schema-missing' }
  /** No answer in time: connection refused or hung, lock wait, timeout, outage. */
  | { kind: 'unavailable'; detail: string }

/** Build a probe result from the row the query returned. */
export const probeFromRow = (row: unknown): PresenceProbe => {
  const read = (key: string): number | undefined => {
    const raw =
      typeof row === 'object' && row !== null
        ? (row as Record<string, unknown>)[key]
        : undefined
    const value = typeof raw === 'string' ? Number(raw) : raw

    return typeof value === 'number' && Number.isInteger(value) && value >= 0
      ? value
      : undefined
  }
  const usable = read('usable')
  const locked = read('locked')

  // A result we cannot read is not evidence of an administrator.
  if (usable === undefined || locked === undefined || usable === 0) {
    return { kind: 'absent' }
  }

  return { kind: 'present', usable, locked: Math.min(locked, usable) }
}

/**
 * SQLSTATE codes that mean "this database has no administrator tables", as
 * opposed to "the database did not answer". A database that answers with
 * these has been replaced or emptied underneath the running server.
 */
const SCHEMA_MISSING_CODES = new Set([
  '42P01', // undefined_table
  '3F000', // invalid_schema_name
  '3D000', // invalid_catalog_name: the database itself is gone
])

/** Classify an error thrown by the presence query. */
export const probeFromError = (error: unknown): PresenceProbe => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : undefined

  if (code !== undefined && SCHEMA_MISSING_CODES.has(code)) {
    return { kind: 'schema-missing' }
  }

  // Only the class and code, never the driver's message: messages can carry
  // host names, user names and query text.
  const name = error instanceof Error ? error.name : typeof error

  return { kind: 'unavailable', detail: code ? `${name} ${code}` : name }
}

export type RefusalReason =
  'absent' | 'schema-missing' | 'unavailable' | 'stale'

export type PresenceVerdict =
  { action: 'serve' } | { action: 'refuse'; reason: RefusalReason }

/** At boot, anything short of a confirmed usable administrator refuses. */
export const verdictAtBoot = (probe: PresenceProbe): PresenceVerdict =>
  probe.kind === 'present'
    ? { action: 'serve' }
    : { action: 'refuse', reason: probe.kind }

/**
 * While running, confirmed absence refuses at once. An unavailable answer
 * changes nothing here: the watchdog refuses once the last confirmation is
 * older than STALE_LIMIT_MS (`watchdogVerdict`).
 */
export const verdictWhileRunning = (probe: PresenceProbe): PresenceVerdict =>
  probe.kind === 'absent' || probe.kind === 'schema-missing'
    ? { action: 'refuse', reason: probe.kind }
    : { action: 'serve' }

/**
 * The watchdog's verdict. It refuses from STALE_LIMIT_MS − 2 ticks on: one
 * tick for the interval itself, one as a margin for a timer that fires late
 * on a busy event loop. With a 250 ms tick the refusal lands between 14.5 s
 * and 15 s after the last confirmation, even with up to 250 ms of timer lag.
 */
export const watchdogVerdict = ({
  now,
  lastConfirmedAt,
  staleLimitMs = STALE_LIMIT_MS,
  tickMs = WATCHDOG_TICK_MS,
}: {
  now: number
  lastConfirmedAt: number
  staleLimitMs?: number
  tickMs?: number
}): PresenceVerdict =>
  now - lastConfirmedAt >= staleLimitMs - 2 * tickMs
    ? { action: 'refuse', reason: 'stale' }
    : { action: 'serve' }

/* -------------------------------------------------------------------------- */
/* Creating and removing administrators                                       */
/* -------------------------------------------------------------------------- */

export type CreationRequest = {
  /** `isExplicitDevelopment()`. */
  development: boolean
  /** The request is authenticated as an administrator. */
  actorIsAdministrator: boolean
  /** The private command is the caller. */
  bootstrap: boolean
}

export type CreationVerdict =
  | { action: 'allow' }
  /** Allowed only if no usable administrator exists, checked under the lock. */
  | { action: 'allow-if-none-usable' }
  | { action: 'refuse' }

/**
 * May this request create an administrator account?
 *
 * The private command always goes through the locked check, in every
 * environment. Otherwise: a signed-in administrator may; under explicit
 * development, Payload's own setup flow may; nobody else.
 */
export const decideCreation = ({
  development,
  actorIsAdministrator,
  bootstrap,
}: CreationRequest): CreationVerdict => {
  if (bootstrap) return { action: 'allow-if-none-usable' }
  if (actorIsAdministrator) return { action: 'allow' }
  if (development) return { action: 'allow' }

  return { action: 'refuse' }
}

/**
 * May this record be removed? Refused when it is usable and no other usable
 * administrator would remain. The same rule in every environment.
 */
export const decideRemoval = ({
  targetIsUsable,
  otherUsable,
}: {
  targetIsUsable: boolean
  otherUsable: number
}): 'allow' | 'refuse' =>
  targetIsUsable && otherUsable < 1 ? 'refuse' : 'allow'

/* -------------------------------------------------------------------------- */
/* Private command                                                            */
/* -------------------------------------------------------------------------- */

/** Key for the advisory lock that serialises every change to the count. */
export const ADMINISTRATOR_LOCK_KEY = 'sazejchytre:administrator-presence'

/** Minimum length for a password set by the private command. */
export const ADMINISTRATOR_MIN_PASSWORD_LENGTH = 16
