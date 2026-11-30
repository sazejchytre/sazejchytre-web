/**
 * The independent observer (D-025): its evidence, its runs, its verdicts and
 * what they gate.
 *
 * Runs as the restricted runtime role (`DATABASE_URL`). Observer runs are
 * executed explicitly, from a separate session as the observer role
 * (`DB_TEST_OBSERVER_URL`), which carries `statement_timeout` = the fixture
 * run bound, as the production role does.
 *
 * Run with `pnpm test:db`.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

import pg from 'pg'
import { getPayload, type Payload } from 'payload'

import config from '@/payload.config'
import { env } from '@/lib/env'
import { openDisposableDatabase } from '@/lib/testing/disposable-database'

const RUN = `obs${Date.now().toString(36)}`

let guard: Awaited<ReturnType<typeof openDisposableDatabase>> | undefined
let payload: Payload
let sql: pg.Client
const clients: pg.Client[] = []

const connect = async (url = env.DATABASE_URL): Promise<pg.Client> => {
  const client = new pg.Client({ connectionString: url, lock_timeout: 20_000 })
  client.on('error', () => undefined)
  await client.connect()
  clients.push(client)
  return client
}

type Row = Record<string, unknown>

const one = async (client: pg.Client, text: string, params: unknown[] = []) =>
  ((await client.query(text, params)).rows[0] ?? {}) as Row

const codeOf = (error: unknown): string | undefined => {
  let current: unknown = error
  for (let depth = 0; depth < 6 && current; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

const expectCode = async (
  run: Promise<unknown>,
  code: string,
  message?: RegExp,
) => {
  await assert.rejects(run, (error: unknown) => {
    assert.equal(codeOf(error), code, String(error))
    if (message) assert.match(String((error as Error).message), message)
    return true
  })
}

let administratorId: number
let administrator: never

before(async () => {
  guard = await openDisposableDatabase(env.DATABASE_URL)
  payload = await getPayload({ config })
  sql = await connect()
  const user = await payload.create({
    collection: 'users',
    data: {
      email: `observer-admin-${RUN}@example.test`,
      name: 'Správce pozorovatele',
      password: `Pw-${RUN}-${Math.random()}`,
    },
    overrideAccess: true,
    depth: 0,
  })
  administratorId = Number(user.id)
  administrator = { ...user, collection: 'users' } as never
})

after(async () => {
  for (const client of clients) await client.end().catch(() => undefined)
  await guard?.end()
})

/* ========================================================================== */

const READABLE = [
  'record_observations',
  'cancellation_applications',
  'event_history',
  'restoration_log',
] as const

describe('observer evidence is readable and unwritable for the runtime', () => {
  it('reads exactly the four permitted tables and nothing else', async () => {
    for (const table of READABLE) {
      await sql.query(`SELECT count(*) FROM "${table}"`)
    }

    for (const table of [
      'observer_runs',
      'record_settings',
      'observer_run_lock',
    ]) {
      await expectCode(sql.query(`SELECT 1 FROM "${table}"`), '42501')
    }
  })

  it('cannot insert, update, delete, truncate or lock any evidence row', async () => {
    for (const table of READABLE) {
      await expectCode(
        sql.query(`INSERT INTO "${table}" DEFAULT VALUES`),
        '42501',
      )
      await expectCode(sql.query(`UPDATE "${table}" SET id = id`), '42501')
      await expectCode(sql.query(`DELETE FROM "${table}"`), '42501')
      await expectCode(sql.query(`TRUNCATE "${table}"`), '42501')
      await expectCode(
        sql.query(`SELECT 1 FROM "${table}" FOR UPDATE`),
        '42501',
      )
    }
  })
})

describe('every event change is in an append-only history', () => {
  it('records an insert and each change of start or status, attributed', async () => {
    const sport = await one(
      sql,
      `INSERT INTO "sports" (code, name, active, sort_order) VALUES ($1, 'S', true, 0) RETURNING id`,
      [`${RUN}_S`.toUpperCase()],
    )
    const competition = await one(
      sql,
      `INSERT INTO "competitions" (sport_id, name) VALUES ($1, $2) RETURNING id`,
      [sport.id, `${RUN}-liga`],
    )

    const created = await payload.create({
      collection: 'sporting-events',
      data: {
        competition: Number(competition.id),
        homeName: 'Domácí',
        awayName: 'Hosté',
        startsAt: new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString(),
        status: 'SCHEDULED',
        // Ignored: the session decides who changed it.
        changedBy: 999999,
      } as never,
      user: administrator,
      overrideAccess: true,
      depth: 0,
    })
    const eventId = Number(created.id)

    await payload.update({
      collection: 'sporting-events',
      id: String(eventId),
      data: {
        startsAt: new Date(Date.now() + 4 * 24 * 3600 * 1000).toISOString(),
        statusChangeReason: 'Přeloženo kvůli televiznímu přenosu.',
      },
      user: administrator,
      overrideAccess: true,
      depth: 0,
    })
    await sql.query(
      `UPDATE "sporting_events" SET status = 'POSTPONED' WHERE id = $1`,
      [eventId],
    )
    // A score write changes neither start nor status: no history row.
    await sql.query(
      `UPDATE "sporting_events" SET home_name = 'Domácí FC' WHERE id = $1`,
      [eventId],
    )

    const history = await sql.query(
      `SELECT change_kind, old_starts_at IS NOT NULL AS had_old, new_status, reason,
              administrator_id, database_role, origin, recorded_at
         FROM "event_history" WHERE event_id = $1 ORDER BY id`,
      [eventId],
    )
    assert.deepEqual(
      history.rows.map((row) => [
        row.change_kind,
        row.had_old,
        row.new_status,
        row.administrator_id,
      ]),
      [
        ['INSERT', false, 'SCHEDULED', administratorId],
        ['START', true, 'SCHEDULED', administratorId],
        // Old values are kept with every change; a direct SQL write carries
        // no administrator, even though an earlier write did.
        ['STATUS', true, 'POSTPONED', null],
      ],
    )
    assert.match(String(history.rows[1].reason), /televiznímu/)
    for (const row of history.rows) {
      assert.equal(row.database_role, 'sc_fixture_app')
      assert.equal(row.origin, 'TRIGGER')
      assert.ok(row.recorded_at instanceof Date)
    }

    // An event with history cannot be deleted.
    await expectCode(
      sql.query(`DELETE FROM "sporting_events" WHERE id = $1`, [eventId]),
      '23503',
      /event_history_event_id_fkey/,
    )
  })
})
