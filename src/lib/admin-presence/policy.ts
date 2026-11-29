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
 *   1. it has a well-formed email and a non-empty password salt and hash,
 *   2. its lockout state is one Payload's brute-force protection produces
 *      (`VALID_LOCK_STATE_SQL`), and
 *   3. a CREDENTIAL BINDING exists for it whose digest equals the digest of
 *      the row's current id, salt and hash.
 *
 * A binding is written (`hooks.ts`, `bindOnLogin`) only inside a
 * transaction that holds the account's row lock, and only when:
 *
 *   - the password meets the administrator password policy and has been
 *     checked, by this code (`credential.ts`) and not only by Payload,
 *     against exactly the salt and hash being bound, and
 *   - for a sign-in, the committed credential is still the one Payload
 *     authenticated. A password change, reset or recovery that commits while
 *     a sign-in is in flight makes the sign-in refuse, so a sign-in with an
 *     old password can never write the old credential back and bind it.
 *
 * The write is conditional on that same salt and hash and must affect
 * exactly one row, or the operation fails. Any later change to the salt or
 * hash — a password change outside Payload, a corrupted or partial restore,
 * a hand-edited row — changes the digest, so the old binding no longer
 * matches and the account stops counting.
 *
 * What this proves: at some point, the stored credential was verified to
 * accept a password, and it has not changed since. What it does not prove:
 * that anyone still knows that password. The binding is evidence about the
 * stored credential, not about the person.
 *
 * A temporarily locked account (too many failed sign-ins) stays usable: the
 * lock expires by itself, and treating it as absence would let anyone stop
 * the site by failing to sign in five times. Locks are reported separately.
 * A lock Payload cannot have set — ending more than one lock period from
 * now, or with a missing or negative failure count — is not temporary, and
 * such an account is not usable.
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

/**
 * The clock for every duration and deadline above: monotonic, so a
 * wall-clock change (an NTP step, a manual change, a resumed VM) can neither
 * fire the watchdog early nor hold it off. Wall-clock time is used only where
 * a calendar timestamp is stored or printed.
 */
export const monotonicNow = (): number => performance.now()

/* -------------------------------------------------------------------------- */
/* Transactions that change administrator accounts                            */
/* -------------------------------------------------------------------------- */

/**
 * Server-side limits (`SET LOCAL`) in every transaction that changes an
 * administrator account. The database cancels a statement or a lock wait
 * that runs longer, which aborts the whole transaction: nothing in it can
 * commit, and no later statement in it can write. The cancellation happens
 * in the database; nothing is abandoned in the application while it runs.
 */
export const TRANSACTION_STATEMENT_TIMEOUT_MS = 10_000
export const TRANSACTION_LOCK_TIMEOUT_MS = 5_000

/**
 * Upper bound for one run of the private command. When it passes, the
 * process exits; the database rolls back the open transaction of the closed
 * connection, so no write can follow.
 */
export const COMMAND_DEADLINE_MS = 60_000

/** Exit code of the private command when the outcome cannot be confirmed. */
export const OUTCOME_UNKNOWN_EXIT_CODE = 4

/* -------------------------------------------------------------------------- */
/* Brute-force protection                                                     */
/* -------------------------------------------------------------------------- */

/** `users.auth.maxLoginAttempts`: failures before the account is locked. */
export const ADMIN_MAX_LOGIN_ATTEMPTS = 5

/** `users.auth.lockTime`: how long a lock lasts. */
export const ADMIN_LOCK_TIME_MS = 10 * 60 * 1000

/**
 * Allowance for the application clock (which sets the end of a lock) running
 * ahead of the database clock (which reads it). Both use the host's clock in
 * this deployment, so the real difference is milliseconds.
 */
export const LOCK_CLOCK_TOLERANCE_MS = 60_000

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
 * SQL condition: the lockout state is one Payload's brute-force protection
 * produces. Payload ends a lock one lock period after the failure that set
 * it, and counts failures from 0. A lock ending later than that (an
 * "indefinite" lock), or a missing or negative count (which would stop or
 * delay locking), was not set by Payload and is not temporary.
 *
 * Deliberately NOT required: a count of at least the maximum while locked.
 * Payload can legitimately leave a lock with a lower count (a successful
 * sign-in resets the count while a parallel failure sets the lock).
 */
export const VALID_LOCK_STATE_SQL =
  `(u."login_attempts" IS NOT NULL AND u."login_attempts" >= 0 ` +
  `AND (u."lock_until" IS NULL OR u."lock_until" <= now() + interval '${ADMIN_LOCK_TIME_MS + LOCK_CLOCK_TOLERANCE_MS} milliseconds'))`

/**
 * FROM/WHERE for usable administrators: `users u` joined to its binding `k`.
 * Shared by the presence probe, the removal guard and the private command,
 * so none of them can disagree about what is counted.
 */
export const USABLE_ADMINISTRATORS_FROM_SQL =
  `"users" u JOIN "payload_kv" k ON k."key" = '${BINDING_KEY_PREFIX}' || u."id"::text ` +
  `WHERE ${HAS_CREDENTIAL_SQL} AND ${VALID_LOCK_STATE_SQL} ` +
  `AND k."data"->>'digest' = ${DIGEST_SQL}`

/**
 * SQL: an account is locked out right now. Among usable accounts, whose lock
 * state is valid, this is a legitimate, temporary lock.
 */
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

/**
 * Minimum length of an administrator password, wherever one is set (the
 * private command, the admin panel, the REST API, a password reset) and
 * wherever one is bound (`credential.ts`, `checkAdministratorPassword`).
 */
export const ADMINISTRATOR_MIN_PASSWORD_LENGTH = 16
