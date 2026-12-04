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
import { setTimeout as delay } from 'node:timers/promises'
import { after, before, describe, it } from 'node:test'

import pg from 'pg'
import { createLocalReq, getPayload, type Payload } from 'payload'

import config from '@/payload.config'
import { env } from '@/lib/env'
import { openDisposableDatabase } from '@/lib/testing/disposable-database'
import { requestCancellation } from '@/lib/tips/immutability'
import { trackRecord } from '@/lib/tips/settlement'
import {
  RecordMaintenanceError,
  loadAllSettledTips,
  loadPublicArchive,
  loadRecordAudit,
  loadRecordCounts,
  loadTipBySlug,
} from '@/lib/tips/loader'
import {
  connectAs,
  holdRecordTestLock,
  loginOf,
  observe,
  siblingUrl,
} from '@/lib/tips/record-test-support'

/** The fixture settings the migration writes on a disposable database. */
const FIXTURE = { intervalS: 2, boundS: 1, marginS: 6, heartbeatS: 5, gapS: 6 }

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
let observer: pg.Client
let observerLogin: string
let lock: pg.Client
let serverVersion: number

before(async () => {
  guard = await openDisposableDatabase(env.DATABASE_URL)
  lock = await holdRecordTestLock(env.DATABASE_URL)
  payload = await getPayload({ config })
  sql = await connect()
  const observerUrl = siblingUrl('DB_TEST_OBSERVER_URL', env.DATABASE_URL)
  observerLogin = loginOf(observerUrl)
  observer = await connectAs(observerUrl)
  serverVersion = Number(
    (await one(sql, `SELECT current_setting('server_version_num') AS v`)).v,
  )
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
  await observer?.end().catch(() => undefined)
  await lock?.end().catch(() => undefined)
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

/* ========================================================================== */
/* Fixtures and helpers for the observer                                      */
/* ========================================================================== */

let counter = 0
const unique = (prefix: string) => {
  counter += 1
  return `${RUN}-${prefix}-${counter}`
}

/** A sport, a competition and one event starting `startsIn` from now. */
const makeEvent = async (startsIn: string): Promise<number> => {
  const sport = await one(
    sql,
    `INSERT INTO "sports" (code, name, active, sort_order) VALUES ($1, 'S', true, 0) RETURNING id`,
    [unique('SP').toUpperCase()],
  )
  const competition = await one(
    sql,
    `INSERT INTO "competitions" (sport_id, name) VALUES ($1, $2) RETURNING id`,
    [sport.id, unique('liga')],
  )
  const event = await one(
    sql,
    `INSERT INTO "sporting_events" (competition_id, home_name, away_name, starts_at, status)
     VALUES ($1, 'Domácí', 'Hosté', clock_timestamp() + $2::interval, 'SCHEDULED') RETURNING id`,
    [competition.id, startsIn],
  )
  return Number(event.id)
}

/** A draft tip with one leg on `eventId`. */
const makeDraft = async (eventId: number): Promise<number> => {
  const event = await one(
    sql,
    `SELECT c.sport_id FROM "sporting_events" e JOIN "competitions" c ON c.id = e.competition_id WHERE e.id = $1`,
    [eventId],
  )
  const tip = await one(
    sql,
    `INSERT INTO "tips" (slug, sport_id, title, status, stake_units, rationale)
     VALUES ($1, $2, 'Test', 'DRAFT', 2, '{"premium":"tělo analýzy"}'::jsonb) RETURNING id`,
    [unique('tip'), event.sport_id],
  )
  await sql.query(
    `INSERT INTO "tip_selections" (tip_id, sporting_event_id, market, selection,
       odds_at_publication, minimum_odds, outcome)
     VALUES ($1, $2, '1X2', 'HOME', 1900, 1800, 'PENDING')`,
    [tip.id, eventId],
  )
  return Number(tip.id)
}

const PUBLISH = `UPDATE "tips" SET status = 'PUBLISHED' WHERE id = $1`

const observationOf = (tipId: number) =>
  one(
    sql,
    `SELECT o.*, o.observed_at + make_interval(secs => $2) < o.deadline_at AS bound_before_deadline
       FROM "record_observations" o WHERE o.subject_kind = 'PUBLICATION' AND o.tip_id = $1`,
    [tipId, FIXTURE.boundS],
  )

/**
 * A runtime session that publishes and holds the transaction open past the
 * deadline: the deferred commit check is forced to fire early and every
 * timeout the session controls is lifted, as an adversarial client would.
 */
const holdPublication = async (tipId: number): Promise<pg.Client> => {
  const session = await connect()
  await session.query('SET statement_timeout = 0')
  await session.query('SET idle_in_transaction_session_timeout = 0')
  if (serverVersion >= 170000)
    await session.query('SET transaction_timeout = 0')
  await session.query('BEGIN')
  await session.query(PUBLISH, [tipId])
  await session.query('SET CONSTRAINTS ALL IMMEDIATE')
  return session
}

/** Wait until the database clock is past `at` by `plusMs`. */
const waitUntil = async (at: Date, plusMs: number) => {
  for (;;) {
    const row = await one(
      sql,
      `SELECT clock_timestamp() >= $1::timestamptz + make_interval(secs => $2 / 1000.0) AS done`,
      [at, plusMs],
    )
    if (row.done === true) return
    await delay(100)
  }
}

const slugOf = async (tipId: number) =>
  String((await one(sql, `SELECT slug FROM "tips" WHERE id = $1`, [tipId])).slug)

/** Is the tip returned by any tip surface of the projection? */
const servedAnywhere = async (tipId: number) => {
  const bySlug = await loadTipBySlug({ payload }, await slugOf(tipId))
  const archive = await loadPublicArchive({ payload })
  const record = await loadAllSettledTips({ payload })
  return (
    bySlug !== null ||
    archive.some((tip) => Number(tip.id) === tipId) ||
    record.some((tip) => Number(tip.id) === tipId)
  )
}

const deadlineOf = async (eventId: number): Promise<Date> =>
  (
    await one(sql, `SELECT starts_at FROM "sporting_events" WHERE id = $1`, [
      eventId,
    ])
  ).starts_at as Date

describe('the observer function and publication verdicts', () => {
  it('observes a committed publication once, VALID when observed a run bound before the deadline', async () => {
    const eventId = await makeEvent('1 day')
    const tipId = await makeDraft(eventId)
    await observe(observer)
    await sql.query(PUBLISH, [tipId])
    const run = await observe(observer)
    assert.ok(run, 'a run row was written')

    const o = await observationOf(tipId)
    assert.equal(o.verdict, 'VALID')
    assert.equal(o.basis, 'OBSERVER')
    assert.equal(Number(o.observed_run_id), run)
    assert.equal(o.observer_role, observerLogin)
    assert.equal(o.bound_before_deadline, true)
    assert.ok(
      o.not_before instanceof Date,
      'not_before is the previous completed run',
    )

    // Written once: a later run does not observe it again.
    await observe(observer)
    const count = await one(
      sql,
      `SELECT count(*)::int AS n FROM "record_observations" WHERE subject_kind = 'PUBLICATION' AND tip_id = $1`,
      [tipId],
    )
    assert.equal(count.n, 1)
  })

  it('leaves nothing from a run that is rolled back, and the next run ignores it (T6 b, c)', async () => {
    const eventId = await makeEvent('1 day')
    const tipId = await makeDraft(eventId)
    await observe(observer)
    await sql.query(PUBLISH, [tipId])

    if (serverVersion >= 170000)
      await observer.query('SET transaction_timeout = 0')
    await observer.query('BEGIN')
    const heldRun = await observe(observer)
    assert.ok(heldRun)
    await observer.query('ROLLBACK')
    if (serverVersion >= 170000)
      await observer.query('RESET transaction_timeout')

    const after = await observationOf(tipId)
    assert.equal(after.id, undefined, 'the rolled-back run left no observation')

    const run = await observe(observer)
    const o = await observationOf(tipId)
    assert.equal(Number(o.observed_run_id), run)
    assert.notEqual(
      Number(o.observed_run_id),
      heldRun,
      'the rolled-back run is not evidence',
    )
  })

  it('refuses to run under a statement_timeout other than B, or outside READ COMMITTED (T24 c)', async () => {
    const session = await connectAs(
      siblingUrl('DB_TEST_OBSERVER_URL', env.DATABASE_URL),
    )
    try {
      for (const setting of ['0', '2s']) {
        await session.query(`SET statement_timeout = '${setting}'`)
        await expectCode(
          observe(session),
          '55000',
          /statement_timeout .* must equal the run bound/,
        )
      }
      await session.query(`RESET statement_timeout`)
      await session.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      await expectCode(observe(session), '55000', /only at READ COMMITTED/)
      await session.query('ROLLBACK')
    } finally {
      await session.end()
    }
  })

  it('records LATE PROVEN_AFTER_DEADLINE for a publication held past the deadline and committed after it (T1)', async () => {
    const eventId = await makeEvent(`${FIXTURE.marginS + 3} seconds`)
    const tipId = await makeDraft(eventId)
    const deadline = await deadlineOf(eventId)
    const body = unique('premium-body-of-a-late-tip')
    await sql.query(`UPDATE "tips" SET rationale = jsonb_build_object('premium', $2::text) WHERE id = $1`, [tipId, body])
    await observe(observer)
    const held = await holdPublication(tipId)

    await waitUntil(deadline, 1_000)
    await observe(observer) // completes after D and does not see the record
    await held.query('COMMIT') // the commit itself succeeds: recorded as a fact
    await observe(observer)

    const o = await observationOf(tipId)
    assert.equal(o.verdict, 'LATE')
    assert.equal(o.finding, 'PROVEN_AFTER_DEADLINE')
    assert.ok((o.not_before as Date).getTime() >= deadline.getTime())

    // T6 (d), T16: never a tip; an audit entry with metadata, the claim after
    // D, and no analysis body or premium field anywhere in the projection.
    assert.equal(await servedAnywhere(tipId), false)
    const audit = (await loadRecordAudit({ payload })).find((entry) => entry.id === tipId)
    assert.ok(audit, 'present as an audit entry')
    assert.equal(audit.verdict, 'LATE')
    assert.equal(audit.finding, 'PROVEN_AFTER_DEADLINE')
    assert.deepEqual(audit.claim, [{ market: '1X2', selection: 'HOME', line: null, oddsThousandths: 1900 }])
    assert.ok(audit.events[0]!.history.length >= 1, 'with the event and its history')
    const projection = JSON.stringify([
      await loadRecordAudit({ payload }),
      await loadPublicArchive({ payload }),
      await loadAllSettledTips({ payload }),
    ])
    assert.ok(!projection.includes(body), 'no analysis body')
    assert.ok(!projection.includes(await slugOf(tipId)), 'no slug of a non-valid record')
    assert.ok((await loadRecordCounts({ payload })).late >= 1)

    // T15: a non-valid record moves no figure, even once it settles as a win.
    const figures = trackRecord(await loadAllSettledTips({ payload }))
    await sql.query(SETTLE_LEG, [tipId])
    await sql.query(SETTLE_TIP, [tipId])
    assert.deepEqual(trackRecord(await loadAllSettledTips({ payload })), figures)
  })

  it('records LATE NOT_DETERMINED when the last run before the commit started before the deadline (T2)', async () => {
    const eventId = await makeEvent(`${FIXTURE.marginS + 3} seconds`)
    const tipId = await makeDraft(eventId)
    const deadline = await deadlineOf(eventId)
    await observe(observer)
    const held = await holdPublication(tipId)

    await waitUntil(deadline, -1_500)
    await observe(observer)
    await waitUntil(deadline, 300)
    await held.query('COMMIT')
    await observe(observer)

    const o = await observationOf(tipId)
    assert.equal(o.verdict, 'LATE')
    assert.equal(o.finding, 'NOT_DETERMINED')
  })

  it('records OBSERVER_GAP, not lateness, when no completed run covers the commit (T3)', async () => {
    const eventId = await makeEvent(`${FIXTURE.marginS + 3} seconds`)
    const tipId = await makeDraft(eventId)
    const deadline = await deadlineOf(eventId)
    await observe(observer)
    const held = await holdPublication(tipId)

    await waitUntil(deadline, 1_500) // no run for longer than the gap tolerance
    await held.query('COMMIT')
    await observe(observer)

    const o = await observationOf(tipId)
    assert.equal(o.verdict, 'OBSERVER_GAP')
    assert.equal(o.finding, null, 'a gap makes no claim about lateness')
  })

  it('serves a tip only once its VALID verdict is committed (T5, T6 a)', async () => {
    const eventId = await makeEvent('1 day')
    const tipId = await makeDraft(eventId)
    await loadTipBySlug({ payload }, 'warm-up') // keep the held run short below
    await observe(observer)
    await sql.query(PUBLISH, [tipId])
    const slug = await slugOf(tipId)

    assert.equal(await loadTipBySlug({ payload }, slug), null, 'T6 (a): nothing before a run')

    // Held open: under 1 s, the observer role's own transaction_timeout on 17.
    await observer.query('BEGIN')
    try {
      await observe(observer)
      assert.equal(await loadTipBySlug({ payload }, slug), null, 'T5: nothing while the run is open')
      assert.equal(
        (await one(sql, `SELECT count(*)::int AS n FROM "record_observations" WHERE tip_id = $1`, [tipId])).n,
        0,
        'no observation visible to another session',
      )
    } finally {
      await observer.query('COMMIT')
    }

    const tip = await loadTipBySlug({ payload }, slug)
    assert.ok(tip, 'served after the commit')
    assert.equal(tip.verdict, 'VALID')
    const o = await observationOf(tipId)
    assert.equal(o.bound_before_deadline, true, 'observed_at + B < D')
    assert.equal(tip.observedAt, (o.observed_at as Date).toISOString())
    assert.equal(
      Date.parse(tip.freeDelayBase) - Date.parse(tip.observedAt),
      10_000,
      'the free delay counts from observed_at + B (production B)',
    )
    const row = await one(sql, `SELECT public_at FROM "tips" WHERE id = $1`, [tipId])
    assert.ok(Date.parse(String(tip.publicAt)) >= (row.public_at as Date).getTime(), 'never earlier')
    assert.ok(
      (await one(sql, `SELECT count(*)::int AS n FROM "record_observations" WHERE verdict IS NULL`)).n === 0,
      'no observation without its verdict',
    )
  })

  it('writes a FIXTURE observation for a back-dated fixture publication (F2)', async () => {
    const eventId = await makeEvent('2 days')
    const tipId = await makeDraft(eventId)
    const session = await connect()
    await session.query('BEGIN')
    await session.query(
      `SELECT set_config('sazejchytre.fixture_publication', 'backdate', true)`,
    )
    await session.query(
      `UPDATE "tips" SET status = 'PUBLISHED', published_at = clock_timestamp() - interval '1 hour' WHERE id = $1`,
      [tipId],
    )
    await session.query('COMMIT')

    const o = await observationOf(tipId)
    assert.equal(o.basis, 'FIXTURE')
    assert.equal(o.verdict, 'VALID')
    assert.equal(o.observed_run_id, null)
  })
})

/* ========================================================================== */
/* Cancellation requests (14.6)                                               */
/* ========================================================================== */

const REQUEST_NOTE = 'Tip byl publikován omylem, ještě před zápasem.'

const insertRequest = (client: pg.Client, tipId: number) =>
  client.query(
    `INSERT INTO "tip_audit_events" (tip_id, type, occurred_at, actor, reason, note)
     VALUES ($1, 'CANCELLATION_REQUESTED', now(), 'x', 'PUBLISHED_IN_ERROR', $2) RETURNING id`,
    [tipId, REQUEST_NOTE],
  )

const requestOf = (tipId: number) =>
  one(
    sql,
    `SELECT o.decision, o.verdict, o.observed_at, o.deadline_at, a.id AS applied
       FROM "record_observations" o
       LEFT JOIN "cancellation_applications" a ON a.observation_id = o.id
      WHERE o.subject_kind = 'CANCELLATION_REQUEST' AND o.tip_id = $1`,
    [tipId],
  )

const statusOf = async (tipId: number) =>
  (await one(sql, `SELECT status::text AS s FROM "tips" WHERE id = $1`, [tipId])).s

const SETTLE_LEG = `UPDATE "tip_selections" SET outcome = 'WON', closing_odds = 1850, settled_at = now()
                     WHERE tip_id = $1`
const SETTLE_TIP = `UPDATE "tips" SET status = 'SETTLED', settled_at = now() WHERE id = $1`

describe('a cancellation request is decided once, by the observer', () => {
  it('accepts a request observed before the deadline and applies it; the application path is idempotent (T10, T11)', async () => {
    const tipId = await makeDraft(await makeEvent('1 day'))
    await observe(observer)
    await sql.query(PUBLISH, [tipId])
    await observe(observer)

    const req = await createLocalReq({ user: administrator }, payload)
    const first = await requestCancellation({
      payload,
      req,
      tipId,
      reason: 'PUBLISHED_IN_ERROR',
      note: REQUEST_NOTE,
    })
    assert.equal(first.created, true)
    const stored = await one(
      sql,
      `SELECT author_id, actor FROM "tip_audit_events" WHERE id = $1`,
      [first.request.id],
    )
    assert.equal(Number(stored.author_id), administratorId, 'the session is the author')

    const again = await requestCancellation({
      payload,
      req,
      tipId,
      reason: 'MATERIAL_INFORMATION_CHANGED',
      note: 'Druhá žádost se nevytvoří.',
    })
    assert.equal(again.created, false)
    assert.equal(again.request.id, first.request.id, 'the existing request is returned')
    await expectCode(insertRequest(sql, tipId), '23000', /already has a cancellation request/)

    assert.equal(await statusOf(tipId), 'PUBLISHED', 'a request leaves the tip published')
    await expectCode(sql.query(SETTLE_LEG, [tipId]), '23000', /cannot be recorded before that/)

    await observe(observer)
    const decided = await requestOf(tipId)
    assert.equal(decided.decision, 'ACCEPTED')
    assert.ok(decided.applied, 'applied in the same run')
    assert.ok((decided.observed_at as Date) < (decided.deadline_at as Date))
    assert.equal(await statusOf(tipId), 'CANCELLED')

    const closure = await one(
      sql,
      `SELECT actor, reason::text AS reason, note FROM "tip_audit_events"
        WHERE tip_id = $1 AND type = 'CANCELLED'`,
      [tipId],
    )
    assert.equal(closure.actor, `db:${observerLogin}`)
    assert.equal(closure.reason, 'PUBLISHED_IN_ERROR')
    assert.equal(closure.note, REQUEST_NOTE)

    const count = await one(
      sql,
      `SELECT count(*)::int AS n FROM "tip_audit_events" WHERE tip_id = $1 AND type = 'CANCELLATION_REQUESTED'`,
      [tipId],
    )
    assert.equal(count.n, 1, 'still one request')
  })

  it('decides a request against a publication observed in the same scan', async () => {
    const tipId = await makeDraft(await makeEvent('1 day'))
    await observe(observer)
    await sql.query(PUBLISH, [tipId])
    await insertRequest(sql, tipId)
    await observe(observer)

    assert.equal((await observationOf(tipId)).verdict, 'VALID')
    assert.equal((await requestOf(tipId)).decision, 'ACCEPTED')
    assert.equal(await statusOf(tipId), 'CANCELLED')
  })

  it('rejects a request held past the deadline, discloses it, and the tip settles normally (T10, T11)', async () => {
    const eventId = await makeEvent(`${FIXTURE.marginS + 3} seconds`)
    const tipId = await makeDraft(eventId)
    const deadline = await deadlineOf(eventId)
    await observe(observer)
    await sql.query(PUBLISH, [tipId])
    await observe(observer)
    assert.equal((await observationOf(tipId)).verdict, 'VALID')

    const held = await connect()
    await held.query('SET statement_timeout = 0')
    await held.query('SET idle_in_transaction_session_timeout = 0')
    if (serverVersion >= 170000) await held.query('SET transaction_timeout = 0')
    await held.query('BEGIN')
    await insertRequest(held, tipId)
    await waitUntil(deadline, 1_000)
    await held.query('COMMIT')
    await observe(observer)

    const decided = await requestOf(tipId)
    assert.equal(decided.decision, 'REJECTED')
    assert.equal(decided.applied, null, 'nothing applied')
    assert.equal(await statusOf(tipId), 'PUBLISHED')

    await sql.query(SETTLE_LEG, [tipId])
    await sql.query(SETTLE_TIP, [tipId])
    assert.equal(await statusOf(tipId), 'SETTLED')
    await expectCode(insertRequest(sql, tipId), '23000', /cannot take a cancellation request/)
  })

  it('defers the application under contention, never the decision; settlement waits for it (T12)', async () => {
    const tipId = await makeDraft(await makeEvent('1 day'))
    await observe(observer)
    await sql.query(PUBLISH, [tipId])
    await observe(observer)
    await insertRequest(sql, tipId)

    const locker = await connect()
    await locker.query('BEGIN')
    await locker.query(`SELECT 1 FROM "tips" WHERE id = $1 FOR NO KEY UPDATE`, [tipId])

    const started = Date.now()
    await observe(observer)
    assert.ok(Date.now() - started < FIXTURE.boundS * 1_000, 'the scan never waits')

    const decided = await requestOf(tipId)
    assert.equal(decided.decision, 'ACCEPTED', 'decided regardless of the lock')
    assert.equal(decided.applied, null, 'application deferred')
    assert.equal(await statusOf(tipId), 'PUBLISHED')

    await expectCode(locker.query(SETTLE_LEG, [tipId]), '23000', /cannot be recorded before that/)
    await locker.query('ROLLBACK')

    await observe(observer)
    assert.ok((await requestOf(tipId)).applied, 'applied by the next run')
    assert.equal(await statusOf(tipId), 'CANCELLED')
  })
})

/* ========================================================================== */
/* Honest path (14.7) and the recovery freeze (14.12)                         */
/* ========================================================================== */

describe('the honest path refuses what the observer could not verify in time', () => {
  it('refuses a publication and a request within the margin of the deadline', async () => {
    const near = await makeDraft(await makeEvent(`${FIXTURE.marginS - 2} seconds`))
    await observe(observer)
    await expectCode(sql.query(PUBLISH, [near]), '23000', /povinná rezerva 6 s/)

    // A request: published with room, then the start is moved near.
    const eventId = await makeEvent('1 day')
    const tipId = await makeDraft(eventId)
    await observe(observer)
    await sql.query(PUBLISH, [tipId])
    await sql.query(
      `UPDATE "sporting_events" SET starts_at = clock_timestamp() + interval '3 seconds' WHERE id = $1`,
      [eventId],
    )
    await observe(observer)
    await expectCode(insertRequest(sql, tipId), '23000', /Žádost o zrušení tipu nelze podat: .*povinná rezerva/)
  })

  it('refuses a publication and a request while the heartbeat is stale, except a back-dated fixture (F1)', async () => {
    const published = await makeDraft(await makeEvent('1 day'))
    await observe(observer)
    await sql.query(PUBLISH, [published])
    const draft = await makeDraft(await makeEvent('1 day'))
    const fixture = await makeDraft(await makeEvent('2 days'))

    await delay((FIXTURE.heartbeatS + 1) * 1_000)
    await expectCode(sql.query(PUBLISH, [draft]), '55000', /pozorovatel databáze teď neběží/)
    await expectCode(insertRequest(sql, published), '55000', /pozorovatel databáze teď neběží/)

    const session = await connect()
    await session.query('BEGIN')
    await session.query(`SELECT set_config('sazejchytre.fixture_publication', 'backdate', true)`)
    await session.query(
      `UPDATE "tips" SET status = 'PUBLISHED', published_at = clock_timestamp() - interval '1 hour' WHERE id = $1`,
      [fixture],
    )
    await session.query('COMMIT')
    assert.equal(await statusOf(fixture), 'PUBLISHED', 'F1 is exempt')

    await observe(observer)
    await sql.query(PUBLISH, [draft])
    assert.equal(await statusOf(draft), 'PUBLISHED', 'accepted again after a completed run')
  })
})

describe('a recovery freezes the record until it is reconciled (T25)', () => {
  const AREAS = ['PUBLICATION_EVIDENCE', 'ACCOUNTS', 'SUBSCRIPTIONS', 'PAYMENTS', 'INVOICES']

  const log = (owner: pg.Client, kind: string, area: string | null = null, exit: number | null = null) =>
    owner.query(
      `INSERT INTO "restoration_log" (entry_kind, area, evidence_ref, comparison_exit, recorded_at, database_role)
       VALUES ($1, $2, $3, $4, clock_timestamp(), '')`,
      [kind, area, area ? `test:${RUN}:${area}` : null, exit],
    )
  const setFrozen = (owner: pg.Client, frozen: boolean) =>
    owner.query(`UPDATE "record_settings" SET writes_frozen = $1 WHERE id = 1`, [frozen])
  const frozen = async (owner: pg.Client) =>
    (await one(owner, `SELECT writes_frozen FROM "record_settings" WHERE id = 1`)).writes_frozen

  it('refuses record writes and observer runs while frozen, and every premature clear', async () => {
    const owner = await connectAs(siblingUrl('DB_TEST_OWNER_URL', env.DATABASE_URL))
    const tipId = await makeDraft(await makeEvent('1 day'))

    try {
      await setFrozen(owner, true)

      await expectCode(sql.query(PUBLISH, [tipId]), '55000', /Záznam je zmrazen/)
      await expectCode(
        sql.query(`UPDATE "sporting_events" SET home_name = 'X' WHERE id = (SELECT max(id) FROM "sporting_events")`),
        '55000',
        /Záznam je zmrazen/,
      )
      await expectCode(
        sql.query(`INSERT INTO "sports" (code, name, active, sort_order) VALUES ($1, 'S', true, 0)`, [
          unique('FZ').toUpperCase(),
        ]),
        '55000',
        /Záznam je zmrazen/,
      )
      await assert.rejects(loadPublicArchive({ payload }), RecordMaintenanceError)
      await assert.rejects(loadAllSettledTips({ payload }), RecordMaintenanceError)
      const runsBefore = await one(owner, `SELECT count(*)::int AS n FROM "observer_runs"`)
      assert.equal(await observe(observer), null, 'the observer writes nothing')
      assert.equal((await one(owner, `SELECT count(*)::int AS n FROM "observer_runs"`)).n, runsBefore.n)

      await expectCode(setFrozen(owner, false), '23000', /no RESTORE_STARTED entry follows/)
      await log(owner, 'RESTORE_STARTED')
      for (const area of AREAS.slice(1)) await log(owner, 'RECONCILED', area)
      await expectCode(setFrozen(owner, false), '23000', /no RECONCILED entry .* for PUBLICATION_EVIDENCE/)
      await log(owner, 'RECONCILED', 'PUBLICATION_EVIDENCE', 14)
      await expectCode(setFrozen(owner, false), '23000', /comparison that exited 14/)
      await log(owner, 'RECONCILED', 'PUBLICATION_EVIDENCE', 0)
      await expectCode(setFrozen(owner, false), '23000', /no SIGNED_OFF entry/)
      await log(owner, 'SIGNED_OFF')
      await setFrozen(owner, false)
      assert.equal(await frozen(owner), false)

      const entries = await sql.query(
        `SELECT entry_kind FROM "restoration_log" WHERE entry_kind IN ('FREEZE_SET', 'FREEZE_CLEARED')
          ORDER BY id DESC LIMIT 2`,
      )
      assert.deepEqual(
        entries.rows.map((row) => row.entry_kind),
        ['FREEZE_CLEARED', 'FREEZE_SET'],
        'both changes are logged',
      )

      await observe(observer)
      await sql.query(PUBLISH, [tipId])
      assert.equal(await statusOf(tipId), 'PUBLISHED', 'writes resume')
      await loadPublicArchive({ payload }) // and the projection serves again
    } finally {
      // Never leave the shared database frozen for the files that follow.
      if (await frozen(owner)) {
        await log(owner, 'RESTORE_STARTED')
        for (const area of AREAS) await log(owner, 'RECONCILED', area, area === 'PUBLICATION_EVIDENCE' ? 0 : null)
        await log(owner, 'SIGNED_OFF')
        await setFrozen(owner, false)
      }
      await owner.end()
    }
  })
})

/* ========================================================================== */
/* Event status rules (14.9, T14)                                             */
/* ========================================================================== */

describe('event status rules', () => {
  it('keeps FINISHED terminal while the score stays correctable', async () => {
    const eventId = await makeEvent('1 day')
    await sql.query(`UPDATE "sporting_events" SET status = 'FINISHED', final_score = '{"home":1,"away":0}' WHERE id = $1`, [eventId])

    for (const status of ['POSTPONED', 'CANCELLED', 'SCHEDULED', 'LIVE']) {
      await expectCode(
        sql.query(`UPDATE "sporting_events" SET status = $2 WHERE id = $1`, [eventId, status]),
        '23000',
        /je ukončená \(FINISHED\)/,
      )
    }
    await sql.query(`UPDATE "sporting_events" SET final_score = '{"home":2,"away":0}' WHERE id = $1`, [eventId])
  })

  it('needs a reason for POSTPONED or CANCELLED after the deadline, and discloses it with the tip', async () => {
    const eventId = await makeEvent('1 day')
    const tipId = await makeDraft(eventId)
    await observe(observer)
    await sql.query(PUBLISH, [tipId])
    await observe(observer)

    // Before the deadline no reason is needed; the start then moves into the past.
    await sql.query(`UPDATE "sporting_events" SET starts_at = clock_timestamp() - interval '1 minute' WHERE id = $1`, [eventId])

    await expectCode(
      sql.query(`UPDATE "sporting_events" SET status = 'POSTPONED' WHERE id = $1`, [eventId]),
      '23000',
      /po termínu .* potřebuje nový důvod/,
    )
    await expectCode(
      sql.query(`UPDATE "sporting_events" SET status = 'CANCELLED', status_change_reason = 'krátce' WHERE id = $1`, [eventId]),
      '23000',
      /potřebuje nový důvod/,
    )

    const reason = 'Zápas byl odložen kvůli nezpůsobilému hřišti.'
    await sql.query(
      `UPDATE "sporting_events" SET status = 'POSTPONED', status_change_reason = $2 WHERE id = $1`,
      [eventId, reason],
    )

    const tip = await loadTipBySlug({ payload }, await slugOf(tipId))
    assert.ok(tip, 'the tip is VALID and served')
    const change = tip.eventHistory.find((row) => row.newStatus === 'POSTPONED')
    assert.equal(change?.reason, reason, 'the reason is shown with the tip')
  })

  it('never turns a SETTLED tip into VOIDED', async () => {
    const tipId = await makeDraft(await makeEvent('1 day'))
    await observe(observer)
    await sql.query(PUBLISH, [tipId])
    await sql.query(SETTLE_LEG, [tipId])
    await sql.query(SETTLE_TIP, [tipId])

    await expectCode(
      sql.query(
        `INSERT INTO "tip_audit_events" (tip_id, type, occurred_at, actor, reason, note)
         VALUES ($1, 'VOIDED', now(), 'x', 'MARKET_VOIDED', 'Pokus o zrušení vypořádaného tipu.')`,
        [tipId],
      ),
      '23000',
      /is SETTLED and cannot be voided/,
    )
    await expectCode(
      sql.query(`UPDATE "tips" SET status = 'VOIDED' WHERE id = $1`, [tipId]),
      '23000',
    )
    assert.equal(await statusOf(tipId), 'SETTLED')
  })
})
