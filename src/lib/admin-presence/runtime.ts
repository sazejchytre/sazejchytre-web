/**
 * Administrator presence, enforced on the running server.
 *
 * Called once from `src/instrumentation.ts`, which Next runs before the
 * server accepts its first request. Outside explicit development:
 *
 *   - at boot, the server does not start unless a usable administrator
 *     exists (`policy.ts` defines "usable");
 *   - while running, a probe starts every 5 s, and the server stops when one
 *     confirms there is none (within ABSENCE_WINDOW_MS of the change), or
 *     when no probe has confirmed one for STALE_LIMIT_MS (database
 *     unreachable, locked or hung).
 *
 * "Stops" means the process exits with NO_ADMINISTRATOR_EXIT_CODE. That one
 * refusal covers every route at once — pages, the admin panel, the REST API,
 * Server Functions, route handlers and anything added later — without a list
 * of paths that could fall out of date. The container's restart policy runs
 * the boot check again, which keeps refusing until an administrator is
 * usable again (`docs/DEPLOYMENT.md`, "First administrator").
 *
 * CONNECTION. The probe keeps ONE connection of its own (not Payload's pool,
 * so it cannot be starved by a busy application and does not depend on
 * Payload having initialised), reused across probes. Same `DATABASE_URL`, so
 * it sees the same database. Each probe sends one round trip:
 *
 *   BEGIN; SET LOCAL statement_timeout …; SET LOCAL lock_timeout …;
 *   SELECT …; COMMIT
 *
 * `SET LOCAL` keeps the limits inside that transaction, which is safe behind
 * a transaction-mode connection pooler. When a probe misses its deadline, or
 * fails in any way, the connection is destroyed and the next probe opens a
 * new one, so an abandoned query can never block the next probe or pile up.
 */
import pg from 'pg'

import { env } from '../env.ts'

import {
  ABSENCE_WINDOW_MS,
  NO_ADMINISTRATOR_EXIT_CODE,
  PRESENCE_SQL,
  PROBE_CADENCE_MS,
  PROBE_DEADLINE_MS,
  SERVER_STATEMENT_TIMEOUT_MS,
  STALE_LIMIT_MS,
  monotonicNow,
  isPresenceEnforced,
  probeFromError,
  probeFromRow,
  type PresenceProbe,
} from './policy.ts'
import { createAdministratorWatch, type RefusalEvent } from './watch.ts'

const LOG_PREFIX = '[admin-presence]'

const PROBE_QUERY =
  `BEGIN; ` +
  `SET LOCAL statement_timeout = ${SERVER_STATEMENT_TIMEOUT_MS}; ` +
  `SET LOCAL lock_timeout = ${SERVER_STATEMENT_TIMEOUT_MS}; ` +
  `${PRESENCE_SQL}; ` +
  `COMMIT`

const describeRefusal = ({ phase, reason, probe }: RefusalEvent): string => {
  const detail = probe?.kind === 'unavailable' ? ` (${probe.detail})` : ''
  const what =
    reason === 'absent'
      ? 'no usable administrator exists'
      : reason === 'schema-missing'
        ? 'the database has no administrator tables'
        : reason === 'stale'
          ? `no usable administrator confirmed for ${STALE_LIMIT_MS / 1000} s (database unreachable, locked or too slow)`
          : 'the database did not answer the administrator check'
  const when = phase === 'boot' ? 'Refusing to start' : 'Stopping the server'
  const next =
    reason === 'unavailable' || reason === 'stale'
      ? 'Check the database, then start the server again.'
      : 'Restore a usable administrator with the private command in docs/DEPLOYMENT.md ("First administrator"), then start the server again.'

  return `${LOG_PREFIX} ${when}: ${what}${detail}. ${next}`
}

type ProbeClient = {
  client: pg.Client
  ready: Promise<unknown>
}

/**
 * The probe: one reused connection, destroyed on any failure or abort.
 * `close()` releases it (tests; the server never closes it).
 */
export const createDatabaseProbe = (
  connectionString: string,
): {
  probe: (signal: AbortSignal) => Promise<PresenceProbe>
  close: () => Promise<void>
  /** Connections opened so far (tests use it to check reuse). */
  opened: () => number
} => {
  let current: ProbeClient | undefined
  let opened = 0

  const destroy = (target: ProbeClient | undefined) => {
    if (!target) return
    if (current === target) current = undefined
    // end() asks politely; destroying the socket guarantees the descriptor is
    // released even when the server never answers.
    const connection = (
      target.client as unknown as {
        connection?: { stream?: { destroy?: () => void } }
      }
    ).connection
    target.client.end().catch(() => undefined)
    connection?.stream?.destroy?.()
  }

  const open = (): ProbeClient => {
    const client = new pg.Client({
      connectionString,
      connectionTimeoutMillis: PROBE_DEADLINE_MS,
      query_timeout: PROBE_DEADLINE_MS,
      keepAlive: true,
      application_name: 'sazejchytre-admin-presence',
    })
    opened += 1
    const entry: ProbeClient = { client, ready: client.connect() }
    // A connection that fails while idle emits here. Unhandled, that would
    // crash the process; handled, the next probe reconnects.
    client.on('error', () => {
      destroy(entry)
    })
    entry.ready.catch(() => destroy(entry))

    return entry
  }

  return {
    probe: async (signal) => {
      const entry = current ?? (current = open())
      // The driver does not always settle a connect or a query whose socket
      // was destroyed, so every wait below also ends on abort. Without this,
      // an abandoned probe would stay pending for ever.
      let onAbort: () => void = () => undefined
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => {
          destroy(entry)
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
      })
      aborted.catch(() => undefined)
      if (signal.aborted) onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        await Promise.race([entry.ready, aborted])
        const query = entry.client.query(PROBE_QUERY)
        // A late rejection after an abort is expected and handled.
        Promise.resolve(query).catch(() => undefined)
        const results = (await Promise.race([
          query,
          aborted,
        ])) as unknown as pg.QueryResult[]
        const select = Array.isArray(results)
          ? results.find((result) => result.command === 'SELECT')
          : undefined

        return probeFromRow(select?.rows[0])
      } catch (error) {
        destroy(entry)

        return probeFromError(error)
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    },
    close: async () => {
      const entry = current
      current = undefined
      if (entry) await entry.client.end().catch(() => undefined)
    },
    opened: () => opened,
  }
}

let started: Promise<void> | undefined

/**
 * Enforce administrator presence for this server process. Idempotent: Next
 * may evaluate the instrumentation module more than once.
 */
export const enforceAdministratorPresence = (): Promise<void> => {
  started ??= run()

  return started
}

const run = async (): Promise<void> => {
  const enforced = isPresenceEnforced({
    nodeEnv: process.env.NODE_ENV,
    nextPhase: process.env.NEXT_PHASE,
    runtime: process.env.NEXT_RUNTIME,
  })

  if (!enforced) {
    if (process.env.NODE_ENV === 'development') {
      console.warn(
        `${LOG_PREFIX} not enforced under the development server. ` +
          'A production server refuses to run without a usable administrator.',
      )
    }

    return
  }

  const { probe } = createDatabaseProbe(env.DATABASE_URL)
  let lastDegradedLog: number | undefined

  const watch = createAdministratorWatch({
    probe,
    refuse: (event) => {
      console.error(describeRefusal(event))
      process.exit(NO_ADMINISTRATOR_EXIT_CODE)
    },
    onDegraded: (result) => {
      // At most one line per 5 s, never the driver's message.
      const now = monotonicNow()
      if (
        result.kind === 'unavailable' &&
        (lastDegradedLog === undefined || now - lastDegradedLog >= 5_000)
      ) {
        lastDegradedLog = now
        console.warn(
          `${LOG_PREFIX} check failed (${result.detail}); the server stops if ` +
            `none succeeds within ${STALE_LIMIT_MS / 1000} s of the last good one.`,
        )
      }
    },
    onLockedChange: (locked, usable) => {
      console.warn(
        locked === 0
          ? `${LOG_PREFIX} no administrator account is locked out.`
          : `${LOG_PREFIX} ${locked} of ${usable} usable administrator account(s) temporarily locked out after failed sign-ins. The lock expires by itself; it does not stop the server.`,
      )
    },
  })

  if (await watch.start()) {
    console.warn(
      `${LOG_PREFIX} usable administrator present; checking every ` +
        `${PROBE_CADENCE_MS / 1000} s (absence acted on within ` +
        `${ABSENCE_WINDOW_MS / 1000} s, an unanswered check within ` +
        `${STALE_LIMIT_MS / 1000} s).`,
    )
  }
}
