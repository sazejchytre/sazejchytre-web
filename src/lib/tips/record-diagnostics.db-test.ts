/**
 * The read-only record diagnostics (D-020): what they report, that they
 * cannot write, and that the event count is narrowed to identity changes.
 *
 * Cases the current triggers make impossible to create (a voided tip with a
 * decided leg, a publication after kick-off, ...) are exercised against a
 * database at the pre-SC-023 schema in the runtime scenarios, not here.
 *
 * Run with `pnpm test:db`.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

import pg from 'pg'

import { env } from '@/lib/env'
import { openDisposableDatabase } from '@/lib/testing/disposable-database'
import {
  connectAs,
  holdRecordTestLock,
  observe,
  siblingUrl,
} from '@/lib/tips/record-test-support'
import {
  collectRecordDiagnostics,
  withReadOnlyTransaction,
} from '@/scripts/record-diagnostics'

const RUN = `diag${Date.now().toString(36)}`

let guard: Awaited<ReturnType<typeof openDisposableDatabase>> | undefined
let sql: pg.Client
let lock: pg.Client | undefined
let observer: pg.Client | undefined

const one = async (text: string, params: unknown[] = []) =>
  ((await sql.query(text, params)).rows[0] ?? {}) as Record<string, unknown>

const diagnostics = () =>
  withReadOnlyTransaction(sql, () => collectRecordDiagnostics(sql))

before(async () => {
  guard = await openDisposableDatabase(env.DATABASE_URL)
  lock = await holdRecordTestLock(env.DATABASE_URL)
  observer = await connectAs(siblingUrl('DB_TEST_OBSERVER_URL', env.DATABASE_URL))
  sql = new pg.Client({ connectionString: env.DATABASE_URL })
  await sql.connect()
})

after(async () => {
  await sql?.end().catch(() => undefined)
  await observer?.end().catch(() => undefined)
  await lock?.end().catch(() => undefined)
  await guard?.end()
})

describe('the record diagnostics', () => {
  it('report every count with the time and the database they read', async () => {
    const report = await diagnostics()

    assert.match(report.readAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(
      report.database.name,
      String((await one('SELECT current_database() AS d')).d),
    )
    assert.equal(report.database.markedDisposable, true)
    assert.ok(report.database.version.startsWith('PostgreSQL'))
    assert.deepEqual(report.schema, {
      snapshots: true,
      startObservation: true,
      corrections: true,
    })

    for (const name of [
      'publishedWithoutSelections',
      'settledWithPendingSelections',
      'voidedWithDecidedLegs',
      'publishedAtOrAfterEarliestStart',
      'publishedWithLegDecidedBeforePublication',
      'implausiblePublicationTiming',
      'eventIdentityChangedSincePublication',
      'competitionOrSportRenamedSincePublication',
      'reconstructedSnapshots',
      'eventsObservedStarted',
      'corrections',
      'fixtureMarkedPublished',
    ]) {
      const count = report.counts[name]
      assert.ok(count, `missing count ${name}`)
      assert.equal(typeof count.value, 'number', `${name} has a value`)
      assert.ok(count.counts.length > 0, `${name} says what it counts`)
    }
  })

  it('runs in a transaction that refuses every write', async () => {
    await assert.rejects(
      withReadOnlyTransaction(sql, () =>
        sql.query(
          `INSERT INTO "sports" (code, name, active, sort_order) VALUES ('X', 'X', true, 0)`,
        ),
      ),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, '25006')
        return true
      },
    )

    // And the connection is usable again afterwards: the transaction ended.
    assert.equal((await one(`SELECT 1 AS ok`)).ok, 1)
  })

  it('counts an identity change after publication and not a score write', async () => {
    const sport = await one(
      `INSERT INTO "sports" (code, name, active, sort_order) VALUES ($1, 'Sport', true, 0) RETURNING id`,
      [`${RUN}_S`.toUpperCase()],
    )
    const competition = await one(
      `INSERT INTO "competitions" (sport_id, name) VALUES ($1, $2) RETURNING id`,
      [sport.id, `${RUN}-liga`],
    )
    const event = await one(
      `INSERT INTO "sporting_events" (competition_id, home_name, away_name, starts_at, status)
       VALUES ($1, 'A', 'B', now() + interval '2 days', 'SCHEDULED') RETURNING id`,
      [competition.id],
    )
    const tip = await one(
      `INSERT INTO "tips" (slug, sport_id, title, status) VALUES ($1, $2, 'T', 'DRAFT') RETURNING id`,
      [`${RUN}-tip`, sport.id],
    )
    await sql.query(
      `INSERT INTO "tip_selections" (tip_id, sporting_event_id, market, selection,
                                     odds_at_publication, minimum_odds, outcome)
       VALUES ($1, $2, '1X2', 'HOME', 1900, 1800, 'PENDING')`,
      [tip.id, event.id],
    )
    // Publication needs a fresh observer run (D-025).
    await observe(observer!)
    await sql.query(`UPDATE "tips" SET status = 'PUBLISHED' WHERE id = $1`, [
      tip.id,
    ])

    const base = (await diagnostics()).counts
      .eventIdentityChangedSincePublication!.value!

    await sql.query(
      `UPDATE "sporting_events" SET status = 'FINISHED', final_score = '{"home":1,"away":0}' WHERE id = $1`,
      [event.id],
    )
    assert.equal(
      (await diagnostics()).counts.eventIdentityChangedSincePublication!.value,
      base,
      'a status and score write is not an identity change',
    )

    await sql.query(
      `UPDATE "sporting_events" SET home_name = 'A opraveno' WHERE id = $1`,
      [event.id],
    )
    assert.equal(
      (await diagnostics()).counts.eventIdentityChangedSincePublication!.value,
      base + 1,
      'a team-name change is',
    )
  })
})
