/**
 * D-025 acceptance tests that need the owner or a second observer session:
 * privileges (T7), the same-transaction refusal (T8), forgery (T9),
 * rescheduling (T13), the Payload savepoint (T22) and the run bound (T24).
 *
 * Runs as the restricted runtime role (`DATABASE_URL`), with the observer
 * (`DB_TEST_OBSERVER_URL`) and the owner's migration login
 * (`DB_TEST_OWNER_URL`) on the same verified disposable database. Every
 * owner write here is rolled back or restored before the test ends.
 *
 * Run with `pnpm test:db`.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

import type pg from 'pg'
import { getPayload, type Payload } from 'payload'

import config from '@/payload.config'
import { env } from '@/lib/env'
import { openDisposableDatabase } from '@/lib/testing/disposable-database'
import {
  connectAs,
  holdRecordTestLock,
  loginOf,
  observe,
  quoteRole,
  siblingUrl,
} from '@/lib/tips/record-test-support'

const RUN = `acc${Date.now().toString(36)}`
const BOUND = '1s'

let guard: Awaited<ReturnType<typeof openDisposableDatabase>> | undefined
let payload: Payload
let sql: pg.Client
let observer: pg.Client
let owner: pg.Client
let observerLogin: string
let ownerLogin: string
let lock: pg.Client
const extra: pg.Client[] = []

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

const expectCode = async (run: Promise<unknown>, codes: string | string[], message?: RegExp) => {
  const accepted = Array.isArray(codes) ? codes : [codes]
  await assert.rejects(run, (error: unknown) => {
    assert.ok(accepted.includes(String(codeOf(error))), `${String(codeOf(error))}: ${String(error)}`)
    if (message) assert.match(String((error as Error).message), message)
    return true
  })
}

before(async () => {
  guard = await openDisposableDatabase(env.DATABASE_URL)
  lock = await holdRecordTestLock(env.DATABASE_URL)
  payload = await getPayload({ config })
  sql = await connectAs(env.DATABASE_URL)
  const observerUrl = siblingUrl('DB_TEST_OBSERVER_URL', env.DATABASE_URL)
  const ownerUrl = siblingUrl('DB_TEST_OWNER_URL', env.DATABASE_URL)
  observerLogin = loginOf(observerUrl)
  ownerLogin = loginOf(ownerUrl)
  assert.equal(
    new Set([loginOf(env.DATABASE_URL), observerLogin, ownerLogin]).size,
    3,
    'the runtime, the observer and the owner must be three different logins',
  )
  observer = await connectAs(observerUrl)
  owner = await connectAs(ownerUrl)
})

after(async () => {
  for (const client of extra) await client.end().catch(() => undefined)
  for (const client of [sql, observer, owner, lock]) await client?.end().catch(() => undefined)
  await guard?.end()
})

let counter = 0
const unique = (prefix: string) => {
  counter += 1
  return `${RUN}-${prefix}-${counter}`
}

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

const makeDraft = async (eventId: number): Promise<{ tipId: number; selectionId: number }> => {
  const event = await one(
    sql,
    `SELECT c.sport_id FROM "sporting_events" e JOIN "competitions" c ON c.id = e.competition_id WHERE e.id = $1`,
    [eventId],
  )
  const tip = await one(
    sql,
    `INSERT INTO "tips" (slug, sport_id, title, status, stake_units)
     VALUES ($1, $2, 'Test', 'DRAFT', 1) RETURNING id`,
    [unique('tip'), event.sport_id],
  )
  const selection = await one(
    sql,
    `INSERT INTO "tip_selections" (tip_id, sporting_event_id, market, selection,
       odds_at_publication, minimum_odds, outcome)
     VALUES ($1, $2, '1X2', 'HOME', 1900, 1800, 'PENDING') RETURNING id`,
    [tip.id, eventId],
  )
  return { tipId: Number(tip.id), selectionId: Number(selection.id) }
}

const PUBLISH = `UPDATE "tips" SET status = 'PUBLISHED' WHERE id = $1`

const publishedTip = async () => {
  const draft = await makeDraft(await makeEvent('1 day'))
  await observe(observer)
  await sql.query(PUBLISH, [draft.tipId])
  return draft
}

/* ========================================================================== */

describe('T7: the runtime role has no way to the observer', () => {
  it('cannot run the observer, become it, or use its internals', async () => {
    await expectCode(sql.query('SELECT observe_records()'), '42501')
    await expectCode(sql.query(`SELECT sc023_honest_path(1, 'PUBLICATION')`), '42501')
    await expectCode(sql.query(`SET ROLE ${quoteRole(observerLogin)}`), '42501')
    assert.equal(
      (await one(sql, `SELECT pg_has_role(current_user, $1::name, 'MEMBER') AS m`, [observerLogin])).m,
      false,
    )
    // The one observer-side function it may execute: a boolean.
    assert.equal(typeof (await one(sql, 'SELECT sc023_observer_heartbeat_fresh() AS f')).f, 'boolean')
  })

  it('has no pg_cron access (no pg_cron in the local cluster: checked on Neon in S3)', async (t) => {
    const cron = await one(sql, `SELECT to_regnamespace('cron') IS NOT NULL AS present`)
    if (cron.present !== true) {
      t.diagnostic('pg_cron is not installed in this cluster; T7 cron checks run on Neon staging (S3).')
      return
    }
    for (const statement of [
      `SELECT cron.schedule('x', '* * * * *', 'SELECT 1')`,
      `SELECT cron.unschedule(1)`,
      `SELECT cron.alter_job(1)`,
      `SELECT 1 FROM cron.job`,
    ]) {
      await expectCode(sql.query(statement), '42501')
    }
  })
})

describe('T8: the observer never observes its own transaction', () => {
  it('records nothing for a publication written in the same transaction', async () => {
    const { tipId } = await makeDraft(await makeEvent('1 day'))
    await observe(observer)
    await owner.query(`SET statement_timeout = '${BOUND}'`)
    await owner.query('BEGIN')
    try {
      await owner.query(PUBLISH, [tipId])
      const run = await one(owner, 'SELECT observe_records() AS run')
      assert.ok(run.run, 'the run completed')
      const seen = await one(
        owner,
        `SELECT count(*)::int AS n FROM "record_observations" WHERE tip_id = $1`,
        [tipId],
      )
      assert.equal(seen.n, 0, 'zero observations of a row of its own transaction')
    } finally {
      await owner.query('ROLLBACK')
      await owner.query('RESET statement_timeout')
    }
  })
})

describe('T9: evidence cannot be forged or changed', () => {
  it('refuses the observer role any table write', async () => {
    for (const statement of [
      `INSERT INTO "record_observations" (subject_kind, tip_id, observed_at, verdict, basis, observer_role)
       VALUES ('PUBLICATION', 1, now(), 'VALID', 'OBSERVER', 'x')`,
      `UPDATE "record_observations" SET verdict = 'VALID'`,
      `DELETE FROM "observer_runs"`,
      `UPDATE "record_settings" SET writes_frozen = false`,
    ]) {
      await expectCode(observer.query(statement), '42501')
    }
  })

  it('refuses or overwrites what the owner supplies in a normal session', async () => {
    const { tipId } = await publishedTip()
    await observe(observer)

    await owner.query('BEGIN')
    try {
      await expectCode(
        owner.query(
          `INSERT INTO "record_observations" (subject_kind, tip_id, observed_run_id, observed_at, verdict, basis, observer_role)
           VALUES ('PUBLICATION', $1, 1, now(), 'VALID', 'OBSERVER', 'forged')`,
          [tipId],
        ),
        '23000',
        /only inside its observer run/,
      )
    } finally {
      await owner.query('ROLLBACK')
    }

    await owner.query('BEGIN')
    try {
      await expectCode(
        owner.query(
          `INSERT INTO "observer_runs" (run_id, scan_started_at, scanned_at, finished_at, statement_timeout,
             lock_timeout, observed_count, accepted_count, rejected_count, applied_count, observer_role)
           VALUES (999999, now(), now(), now(), '1s', '0', 0, 0, 0, 0, 'forged')`,
        ),
        '23000',
        /only inside an observer run/,
      )
    } finally {
      await owner.query('ROLLBACK')
    }

    // With the migration flag the owner can write a MIGRATION observation:
    // the documented owner trust. The role is still the database's.
    await owner.query('BEGIN')
    try {
      await owner.query(`SELECT set_config('sazejchytre.observer_basis', 'MIGRATION', true)`)
      const forged = await one(
        owner,
        `INSERT INTO "record_observations" (subject_kind, tip_id, observed_at, verdict, basis, observer_role)
         VALUES ('PUBLICATION', $1, now(), 'PRE_VERIFICATION', 'MIGRATION', 'forged-role')
         ON CONFLICT DO NOTHING RETURNING observer_role`,
        [(await makeDraft(await makeEvent('1 day'))).tipId],
      )
      assert.equal(forged.observer_role, ownerLogin, 'overwritten with the session role')
    } finally {
      await owner.query('ROLLBACK')
    }

    for (const statement of [
      `UPDATE "record_observations" SET verdict = 'VALID' WHERE tip_id = ${tipId}`,
      `DELETE FROM "record_observations" WHERE tip_id = ${tipId}`,
      `UPDATE "observer_runs" SET scan_started_at = now() WHERE run_id = (SELECT max(run_id) FROM "observer_runs")`,
      `DELETE FROM "event_history" WHERE id = (SELECT max(id) FROM "event_history")`,
    ]) {
      await expectCode(owner.query(statement), ['23000', '23503'], /append-only|violates foreign key/)
    }
  })

  it('FACT: the owner can bypass by disabling the triggers (documented, rolled back here)', async () => {
    await owner.query('BEGIN')
    try {
      await owner.query(`ALTER TABLE "record_observations" DISABLE TRIGGER record_observations_append_only`)
      const changed = await owner.query(
        `UPDATE "record_observations" SET finding = finding WHERE id = (SELECT min(id) FROM "record_observations")`,
      )
      assert.equal(changed.rowCount, 1, 'the owner is outside the guarantee')
    } finally {
      await owner.query('ROLLBACK')
    }
  })
})

describe('T13: rescheduling', () => {
  const deadlineOf = async (tipId: number) =>
    ((await one(sql, `SELECT sc023_tip_deadline($1, clock_timestamp(), 3600) AS d`, [tipId])).d as Date).getTime()
  const startOf = async (eventId: number) =>
    ((await one(sql, `SELECT starts_at FROM "sporting_events" WHERE id = $1`, [eventId])).starts_at as Date).getTime()

  it('never changes a verdict after the start moves earlier or later', async () => {
    const eventId = await makeEvent('1 day')
    const { tipId } = await makeDraft(eventId)
    await observe(observer)
    await sql.query(PUBLISH, [tipId])
    await observe(observer)
    const verdict = async () =>
      (await one(sql, `SELECT verdict FROM "record_observations" WHERE subject_kind = 'PUBLICATION' AND tip_id = $1`, [tipId])).verdict
    assert.equal(await verdict(), 'VALID')

    for (const moved of ['2 hours', '3 days']) {
      await sql.query(`UPDATE "sporting_events" SET starts_at = clock_timestamp() + $2::interval WHERE id = $1`, [eventId, moved])
      await observe(observer)
      assert.equal(await verdict(), 'VALID', `unchanged after moving to ${moved}`)
    }
    const history = await one(sql, `SELECT count(*)::int AS n FROM "event_history" WHERE event_id = $1`, [eventId])
    assert.equal(history.n, 3, 'the insert and both moves are in the history')
  })

  it('lets a postponement observed 61 minutes before the original start replace it, and not one observed at 59', async () => {
    for (const [minutes, replaced] of [[61, true], [59, false]] as const) {
      const eventId = await makeEvent(`${minutes} minutes`)
      const original = await startOf(eventId)
      await sql.query(`UPDATE "sporting_events" SET starts_at = starts_at + interval '1 day' WHERE id = $1`, [eventId])
      await observe(observer) // observes the change now: `minutes` before the original start

      // A tip published after the postponement: its snapshot is the new start.
      const { tipId } = await makeDraft(eventId)
      await observe(observer)
      await sql.query(PUBLISH, [tipId])
      const expected = replaced ? await startOf(eventId) : original
      assert.equal(await deadlineOf(tipId), expected, `${minutes} min: ${replaced ? 'the new start counts' : 'the original start stays'}`)
    }
  })
})

describe('T22: a correction never outlives its record in a savepoint', () => {
  it('drops the correction and the leg change together when a nested transaction throws', async () => {
    const { tipId, selectionId } = await publishedTip()
    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'WON', closing_odds = 1850, settled_at = now() WHERE id = $1`,
      [selectionId],
    )
    await sql.query(`UPDATE "tips" SET status = 'SETTLED', settled_at = now() WHERE id = $1`, [tipId])

    const transactionID = await payload.db.beginTransaction()
    assert.ok(transactionID, 'Payload opened a transaction')
    const session = (payload.db as unknown as {
      sessions: Record<string, { db: { transaction: (fn: (tx: { execute: (q: unknown) => Promise<unknown> }) => Promise<void>) => Promise<void> } }>
    }).sessions[String(transactionID)]!
    const { sql: drizzleSql } = await import('@payloadcms/db-postgres/drizzle')

    try {
      await assert.rejects(
        session.db.transaction(async (tx) => {
          await tx.execute(drizzleSql`
            INSERT INTO "tip_corrections" (tip_id, selection_id, new_outcome, reason, actor, previous_outcome, recorded_at)
            VALUES (${tipId}, ${selectionId}, 'LOST', 'Oprava uvnitř vnořené transakce.', 'x', 'PENDING', now())`)
          throw new Error('after the correction')
        }),
        /after the correction/,
      )

      // Still inside the outer transaction: nothing of the correction is left.
      await session.db.transaction(async (tx) => {
        const rows = (await tx.execute(drizzleSql`
          SELECT (SELECT count(*)::int FROM "tip_corrections" WHERE selection_id = ${selectionId}) AS corrections,
                 (SELECT outcome::text FROM "tip_selections" WHERE id = ${selectionId}) AS outcome`)) as {
          rows: { corrections: number; outcome: string }[]
        }
        assert.deepEqual(rows.rows[0], { corrections: 0, outcome: 'WON' })
      })
    } finally {
      await payload.db.rollbackTransaction(transactionID)
    }
  })
})

describe('T24: the run bound', () => {
  it('(a) FACT: a function-level statement_timeout does not bound the call', async () => {
    await owner.query('BEGIN')
    try {
      await owner.query(`SET LOCAL statement_timeout = 0`)
      await owner.query(`CREATE FUNCTION pg_temp.sleeper() RETURNS void LANGUAGE sql SET statement_timeout = '1s' AS $$ SELECT pg_sleep(3) $$`)
      const started = Date.now()
      await owner.query('SELECT pg_temp.sleeper()')
      assert.ok(Date.now() - started >= 2_900, 'completed after 3 s: a SET clause is no bound')
    } finally {
      await owner.query('ROLLBACK')
    }
  })

  it('(b) cancels a run delayed beyond B; it leaves no row and is not evidence', async () => {
    const { tipId } = await publishedTip()
    const lastScan = async () =>
      ((await one(owner, `SELECT max(scan_started_at) AS s FROM "observer_runs"`)).s as Date).getTime()
    const runsBefore = await one(owner, `SELECT count(*)::int AS n FROM "observer_runs"`)
    const previous = await lastScan()

    const delayed = await connectAs(siblingUrl('DB_TEST_OBSERVER_URL', env.DATABASE_URL))
    extra.push(delayed)
    await owner.query(`UPDATE "record_settings" SET fixture_run_delay_ms = 1500 WHERE id = 1`)
    try {
      // 57014 by statement_timeout; on 17 transaction_timeout may end the session first.
      await expectCode(observe(delayed), ['57014', '25P04', '57P01', '08006'])
    } finally {
      await owner.query(`UPDATE "record_settings" SET fixture_run_delay_ms = 0 WHERE id = 1`)
    }

    assert.equal((await one(owner, `SELECT count(*)::int AS n FROM "observer_runs"`)).n, runsBefore.n, 'no run row')
    assert.equal(
      (await one(sql, `SELECT count(*)::int AS n FROM "record_observations" WHERE tip_id = $1`, [tipId])).n,
      0,
      'no observation',
    )

    await observe(observer)
    const o = await one(sql, `SELECT not_before FROM "record_observations" WHERE subject_kind = 'PUBLICATION' AND tip_id = $1`, [tipId])
    assert.equal((o.not_before as Date).getTime(), previous, 'not_before is the last completed run, not the cancelled one')
  })
})
