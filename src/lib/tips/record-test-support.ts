/**
 * Test support for the observer (D-025). Used by the database tests only.
 *
 * The observer is a separate role. Tests reach it through
 * `DB_TEST_OBSERVER_URL`, which must point at the same disposable database
 * as `DATABASE_URL`, under a different login, and is checked here with the
 * same SC-022 target rules before anything connects.
 *
 * Every test file that publishes tips or runs the observer takes one
 * session-level advisory lock for its whole lifetime, so those files run one
 * after another. The observer is global: a heartbeat run by one file would
 * otherwise observe, and time, another file's records.
 */
import { setTimeout as delay } from 'node:timers/promises'

import pg from 'pg'

import { disposableTarget } from '../testing/disposable-database.ts'

/** The advisory lock key the tips test files share. */
export const RECORD_TEST_LOCK = 230_250

const sameDatabase = (a: URL, b: URL): boolean =>
  a.hostname === b.hostname && a.port === b.port && a.pathname === b.pathname

/** A second login on the same verified disposable database. */
export const siblingUrl = (variable: string, runtimeUrl: string): string => {
  const raw = process.env[variable]

  if (!raw) {
    throw new Error(
      `${variable} is required for the observer tests (docs/DATABASE.md).`,
    )
  }

  const sibling = disposableTarget(raw)
  const runtime = disposableTarget(runtimeUrl)

  if (!sameDatabase(sibling, runtime)) {
    throw new Error(
      `${variable} must point at the same disposable database as DATABASE_URL.`,
    )
  }

  if (
    decodeURIComponent(sibling.username) ===
    decodeURIComponent(runtime.username)
  ) {
    throw new Error(`${variable} must use a different login from DATABASE_URL.`)
  }

  return sibling.href
}

/**
 * The database login a sibling URL connects as. A test that checks a role the
 * database recorded compares it with this, never with a name of its own:
 * the logins of a disposable database are chosen by whoever creates it.
 */
export const loginOf = (url: string): string =>
  decodeURIComponent(new URL(url).username)

/** A role name as a quoted SQL identifier. */
export const quoteRole = (role: string): string =>
  `"${role.replaceAll('"', '""')}"`

export const connectAs = async (url: string): Promise<pg.Client> => {
  const client = new pg.Client({ connectionString: url })
  client.on('error', () => undefined)
  await client.connect()
  return client
}

/**
 * Take the shared lock; the returned client holds it until it ends. The
 * wait can be as long as another file's whole run, so this one session
 * lifts the runtime role's statement timeout before it waits.
 */
export const holdRecordTestLock = async (
  runtimeUrl: string,
): Promise<pg.Client> => {
  const client = await connectAs(runtimeUrl)
  await client.query('SET statement_timeout = 0')
  await client.query('SELECT pg_advisory_lock($1)', [RECORD_TEST_LOCK])
  return client
}

/** One observer run, as the job does it: a single statement. */
export const observe = async (observer: pg.Client): Promise<number | null> => {
  const { rows } = await observer.query('SELECT observe_records() AS run')
  const run = rows[0]?.run
  return run === null || run === undefined ? null : Number(run)
}

/**
 * A background observer, like the scheduled job, on its own connection.
 * `pause` waits for a run in progress to finish.
 */
export const startHeartbeat = (observer: pg.Client, everyMs = 1_000) => {
  let paused = false
  let stopped = false
  let running: Promise<unknown> = Promise.resolve()

  const loop = (async () => {
    while (!stopped) {
      if (!paused) {
        running = observe(observer).catch(() => undefined)
        await running
      }
      await delay(everyMs)
    }
  })()

  return {
    pause: async () => {
      paused = true
      await running
    },
    resume: () => {
      paused = false
    },
    stop: async () => {
      stopped = true
      await running
      await loop
    },
  }
}
