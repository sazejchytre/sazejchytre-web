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
import { setTimeout as delay } from 'node:timers/promises'
import { after, before, describe, it } from 'node:test'

import pg from 'pg'

import { env } from '@/lib/env'
import { openDisposableDatabase } from '@/lib/testing/disposable-database'
import {
  connectAs,
  holdRecordTestLock,
  observe,
  siblingUrl,
  startHeartbeat,
} from '@/lib/tips/record-test-support'
import {
  collectObserverHealth,
  collectRecordDiagnostics,
  collectRecoveryStatus,
  compareRestore,
  withReadOnlyTransaction,
} from '@/scripts/record-diagnostics'

const RUN = `diag${Date.now().toString(36)}`

let guard: Awaited<ReturnType<typeof openDisposableDatabase>> | undefined
let sql: pg.Client
let lock: pg.Client | undefined
let observer: pg.Client | undefined

let tipCounter = 0

/** A published tip on an event a day ahead. */
const publishedTip = async (name: string): Promise<number> => {
  tipCounter += 1
  const key = `${RUN}_${name}_${tipCounter}`
  const sport = await one(
    `INSERT INTO "sports" (code, name, active, sort_order) VALUES ($1, 'Sport', true, 0) RETURNING id`,
    [key.toUpperCase()],
  )
  const competition = await one(
    `INSERT INTO "competitions" (sport_id, name) VALUES ($1, $2) RETURNING id`,
    [sport.id, key],
  )
  const event = await one(
    `INSERT INTO "sporting_events" (competition_id, home_name, away_name, starts_at, status)
     VALUES ($1, 'A', 'B', now() + interval '1 day', 'SCHEDULED') RETURNING id`,
    [competition.id],
  )
  const tip = await one(
    `INSERT INTO "tips" (slug, sport_id, title, status) VALUES ($1, $2, 'T', 'DRAFT') RETURNING id`,
    [key.toLowerCase(), sport.id],
  )
  await sql.query(
    `INSERT INTO "tip_selections" (tip_id, sporting_event_id, market, selection,
                                   odds_at_publication, minimum_odds, outcome)
     VALUES ($1, $2, '1X2', 'HOME', 1900, 1800, 'PENDING')`,
    [tip.id, event.id],
  )
  await sql.query(`UPDATE "tips" SET status = 'PUBLISHED' WHERE id = $1`, [tip.id])
  return Number(tip.id)
}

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

/* ========================================================================== */
/* Observer health, recovery status and restore comparison (14.10)            */
/* ========================================================================== */

const ownerUrl = () => siblingUrl('DB_TEST_OWNER_URL', env.DATABASE_URL)

/** Health as the owner, over a short window so earlier test pauses are not gaps. */
const health = async (owner: pg.Client) =>
  withReadOnlyTransaction(owner, () => collectObserverHealth(owner, { windowSeconds: 3 }))

const AREAS = ['PUBLICATION_EVIDENCE', 'ACCOUNTS', 'SUBSCRIPTIONS', 'PAYMENTS', 'INVOICES']

const logEntry = (owner: pg.Client, kind: string, area: string | null = null, exit: number | null = null) =>
  owner.query(
    `INSERT INTO "restoration_log" (entry_kind, area, evidence_ref, comparison_exit, recorded_at, database_role)
     VALUES ($1, $2, $3, $4, clock_timestamp(), '')`,
    [kind, area, area ? `test:${RUN}:${area}` : null, exit],
  )

const completeRestore = async (owner: pg.Client) => {
  for (const area of AREAS) {
    await logEntry(owner, 'RECONCILED', area, area === 'PUBLICATION_EVIDENCE' ? 0 : null)
  }
  await logEntry(owner, 'SIGNED_OFF')
}

describe('observer health', () => {
  it('exits 0 while runs complete, 10 when they stop, 13 for a forbidden grant and 16 while frozen', async () => {
    const owner = await connectAs(ownerUrl())
    const beat = startHeartbeat(observer!, 500)
    try {
      await delay(3_500)
      const ok = await health(owner)
      assert.equal(ok.exit, 0, JSON.stringify(ok.findings))
      assert.equal(ok.runbook, 'ok')

      await beat.stop()
      await delay(6_000)
      const stale = await health(owner)
      assert.equal(stale.exit, 10)
      assert.equal(stale.runbook, 'observer-stale-heartbeat')

      await owner.query(`GRANT SELECT ON "observer_runs" TO sc_fixture_app`)
      try {
        const granted = await health(owner)
        assert.equal(granted.exit, 13, 'configuration outranks the stale heartbeat')
        assert.ok(granted.findings.some((f) => /sc_fixture_app has any privilege on observer_runs/.test(f.detail)))
      } finally {
        await owner.query(`REVOKE SELECT ON "observer_runs" FROM sc_fixture_app`)
      }

      await owner.query(`UPDATE "record_settings" SET writes_frozen = true WHERE id = 1`)
      try {
        assert.equal((await health(owner)).exit, 16)
      } finally {
        await logEntry(owner, 'RESTORE_STARTED')
        await completeRestore(owner)
        await owner.query(`UPDATE "record_settings" SET writes_frozen = false WHERE id = 1`)
      }
    } finally {
      await beat.stop()
      await owner.end()
    }
  })

  it('exits 12 for an accepted cancellation held unapplied beyond 2 x interval', async () => {
    const owner = await connectAs(ownerUrl())
    await observe(observer!)
    const tip = await publishedTip('backlog')
    await observe(observer!)
    await sql.query(
      `INSERT INTO "tip_audit_events" (tip_id, type, occurred_at, actor, reason, note)
       VALUES ($1, 'CANCELLATION_REQUESTED', now(), 'x', 'PUBLISHED_IN_ERROR', 'Publikováno omylem, test backlogu.')`,
      [tip],
    )
    const locker = new pg.Client({ connectionString: env.DATABASE_URL })
    await locker.connect()
    await locker.query('BEGIN')
    await locker.query(`SELECT 1 FROM "tips" WHERE id = $1 FOR NO KEY UPDATE`, [tip])
    // Only now the runs: the first one must already find the tip locked.
    const beat = startHeartbeat(observer!, 500)
    try {
      await delay(5_000)
      const backlog = await health(owner)
      assert.equal(backlog.exit, 12, JSON.stringify(backlog.findings))
      assert.ok(backlog.findings.some((f) => /accepted cancellation\(s\) not applied/.test(f.detail)))
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined)
      await locker.end()
      await delay(1_500)
      await beat.stop()
      await owner.end()
    }
    assert.equal(
      (await one(`SELECT status::text AS s FROM "tips" WHERE id = $1`, [tip])).s,
      'CANCELLED',
      'applied once the lock is released',
    )
  })
})

describe('recovery status and restore comparison', () => {
  it('exits 17 until the latest restore is reconciled with a clean comparison, then 0', async () => {
    const owner = await connectAs(ownerUrl())
    try {
      await logEntry(owner, 'RESTORE_STARTED')
      const open = await withReadOnlyTransaction(owner, () => collectRecoveryStatus(owner))
      assert.equal(open.exit, 17)
      assert.deepEqual(open.missing, AREAS)

      for (const area of AREAS.slice(1)) await logEntry(owner, 'RECONCILED', area)
      await logEntry(owner, 'RECONCILED', 'PUBLICATION_EVIDENCE', 14)
      const dirty = await withReadOnlyTransaction(owner, () => collectRecoveryStatus(owner))
      assert.equal(dirty.exit, 17)
      assert.match(dirty.missing.join(), /clean PUBLICATION_EVIDENCE comparison/)

      await logEntry(owner, 'RECONCILED', 'PUBLICATION_EVIDENCE', 0)
      assert.equal((await withReadOnlyTransaction(owner, () => collectRecoveryStatus(owner))).exit, 0)
      await logEntry(owner, 'SIGNED_OFF')
    } finally {
      await owner.end()
    }
  })

  it('finds nothing missing when a database is compared with itself, and reads every set', async () => {
    const current = await connectAs(ownerUrl())
    const reference = await connectAs(ownerUrl())
    try {
      const result = await withReadOnlyTransaction(current, () =>
        withReadOnlyTransaction(reference, () => compareRestore(current, reference)),
      )
      assert.equal(result.exit, 0)
      assert.ok(Object.keys(result.evidence).includes('record_observations'))
      assert.ok(Object.keys(result.billing).includes('subscriptions'))
    } finally {
      await current.end()
      await reference.end()
    }
  })
})
