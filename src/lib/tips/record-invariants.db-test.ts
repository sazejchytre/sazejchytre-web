/**
 * Proof that the published record holds at the database level, beyond the
 * fields `immutability.db-test.ts` already covers.
 *
 * Each invariant is attacked the same three ways as there:
 *
 *  1. through Payload with access control on (the ordinary interface);
 *  2. through Payload with `overrideAccess: true` (our own server code);
 *  3. through direct SQL as the restricted application role.
 *
 * and, where the risk is a race, from SEPARATE DATABASE CONNECTIONS whose
 * transactions are held open on purpose, so the test controls the
 * interleaving instead of hoping for it.
 *
 * Every SQL refusal is asserted by SQLSTATE and message, so a test cannot pass
 * because something unrelated failed.
 *
 * Run with `pnpm test:db`.
 */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { after, before, describe, it } from 'node:test'

import pg from 'pg'
import { getPayload, type Payload } from 'payload'

import config from '@/payload.config'
import { env } from '@/lib/env'
import { openDisposableDatabase } from '@/lib/testing/disposable-database'
import { readProtectedTriggers } from '@/lib/testing/trigger-state'
import {
  loadAllSettledTips,
  loadCancelledTips,
  loadPublicArchive,
  loadTipBySlug,
} from '@/lib/tips/loader'
import { trackRecord } from '@/lib/tips/settlement'

const RUN = `rec${Date.now().toString(36)}`
const MARKER = `dbtest-${RUN}`

let guard: Awaited<ReturnType<typeof openDisposableDatabase>> | undefined
let payload: Payload
/** Autocommit connection for fixtures and assertions. */
let sql: pg.Client
const extraClients: pg.Client[] = []
/** Backend pid per connection, read once while the connection is idle. */
const backendPids = new WeakMap<pg.Client, number>()

/** A further connection to the verified database, closed in `after`. */
const connect = async (): Promise<pg.Client> => {
  // A bounded wait, so a broken interleaving fails the test instead of
  // hanging the suite.
  const client = new pg.Client({
    connectionString: env.DATABASE_URL,
    lock_timeout: 20_000,
  })
  // A session the server ends (a timeout test) must not crash the run.
  client.on('error', () => undefined)
  await client.connect()
  extraClients.push(client)
  const { rows } = await client.query('SELECT pg_backend_pid() AS pid')
  backendPids.set(client, Number(rows[0].pid))
  return client
}

type Row = Record<string, unknown>

const one = async (
  client: pg.Client,
  text: string,
  params: unknown[] = [],
): Promise<Row> => {
  const result = await client.query(text, params)
  return (result.rows[0] ?? {}) as Row
}

/** The SQLSTATE of a refusal, wherever in the error chain it sits. */
const pgErrorOf = (error: unknown): { code?: string; message?: string } => {
  let current: unknown = error

  for (let depth = 0; depth < 6 && current; depth += 1) {
    const candidate = current as {
      code?: unknown
      message?: unknown
      cause?: unknown
    }

    if (
      typeof candidate.code === 'string' &&
      /^[0-9A-Z]{5}$/.test(candidate.code)
    ) {
      return {
        code: candidate.code,
        message: typeof candidate.message === 'string' ? candidate.message : '',
      }
    }

    current = candidate.cause
  }

  return {}
}

/** Assert a refusal BY THE DATABASE with this SQLSTATE and message. */
const expectRefusal = async (
  run: Promise<unknown> | (() => Promise<unknown>),
  expected: RegExp,
  code = '23000',
) => {
  await assert.rejects(
    typeof run === 'function' ? run() : run,
    (error: unknown) => {
      const pg = pgErrorOf(error)
      assert.equal(
        pg.code,
        code,
        `expected SQLSTATE ${code}, got ${JSON.stringify(pg)} (${String(error)})`,
      )
      assert.match(String(pg.message), expected)
      return true
    },
  )
}

/** Assert an application-level refusal (a Payload APIError) by message. */
const expectApiRefusal = async (run: Promise<unknown>, expected: RegExp) => {
  await assert.rejects(run, (error: unknown) => {
    assert.match(String((error as Error).message), expected)
    return true
  })
}

/**
 * Wait until the backend `pid` is blocked on a lock. This is what makes the
 * concurrency tests deterministic: the second statement is provably waiting
 * before the first transaction is allowed to finish.
 */
const waitUntilBlocked = async (pid: number) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const row = await one(
      sql,
      `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
      [pid],
    )

    if (row.wait_event_type === 'Lock') return

    await delay(25)
  }

  assert.fail(`backend ${pid} never blocked on a lock`)
}

/**
 * The pid of a connection. Never queried on the connection itself: by the
 * time a test asks, that connection is usually the one waiting on a lock.
 */
const pidOf = async (client: pg.Client): Promise<number> => {
  const pid = backendPids.get(client)
  assert.ok(pid, 'connection was not opened through connect()')
  return pid
}

/** Did this promise settle within `ms`? Used to prove a statement is waiting. */
const settlesWithin = async (promise: Promise<unknown>, ms: number) => {
  const marker = Symbol('pending')
  const winner = await Promise.race([
    promise.then(
      () => 'settled',
      () => 'settled',
    ),
    delay(ms).then(() => marker),
  ])
  return winner !== marker
}

/* -------------------------------------------------------------------------- */
/* Fixtures, written as SQL so they exercise the triggers directly            */
/* -------------------------------------------------------------------------- */

type World = {
  sportId: number
  competitionId: number
  eventIds: number[]
}

let counter = 0
const nextName = (prefix: string) => {
  counter += 1
  return `${RUN}-${prefix}-${counter}`
}

/** A sport, a competition and `events` fixtures in it. */
const makeWorld = async (events = 2): Promise<World> => {
  const sport = await one(
    sql,
    `INSERT INTO "sports" (code, name, active, sort_order, seed_marker)
     VALUES ($1, $2, true, 99, $3) RETURNING id`,
    [nextName('SPORT').toUpperCase(), 'Testovací sport', MARKER],
  )
  const competition = await one(
    sql,
    `INSERT INTO "competitions" (sport_id, name, country, seed_marker)
     VALUES ($1, $2, 'CZ', $3) RETURNING id`,
    [sport.id, nextName('liga'), MARKER],
  )
  const eventIds: number[] = []

  for (let index = 0; index < events; index += 1) {
    const event = await one(
      sql,
      `INSERT INTO "sporting_events"
         (competition_id, home_name, away_name, starts_at, status, seed_marker)
       VALUES ($1, $2, $3, now() + interval '2 days', 'SCHEDULED', $4)
       RETURNING id`,
      [competition.id, `Domácí ${index}`, `Hosté ${index}`, MARKER],
    )
    eventIds.push(Number(event.id))
  }

  return {
    sportId: Number(sport.id),
    competitionId: Number(competition.id),
    eventIds,
  }
}

/** A draft tip with one selection per given event. */
const makeDraft = async (
  world: World,
  eventIds: readonly number[] = [world.eventIds[0]!],
) => {
  const tip = await one(
    sql,
    `INSERT INTO "tips" (slug, sport_id, title, status, stake_units, seed_marker)
     VALUES ($1, $2, 'Test', 'DRAFT', 2, $3) RETURNING id`,
    [nextName('tip'), world.sportId, MARKER],
  )
  const selectionIds: number[] = []

  for (const eventId of eventIds) {
    const selection = await one(
      sql,
      `INSERT INTO "tip_selections"
         (tip_id, sporting_event_id, market, selection, odds_at_publication,
          minimum_odds, outcome, seed_marker)
       VALUES ($1, $2, '1X2', 'HOME', 1900, 1800, 'PENDING', $3) RETURNING id`,
      [tip.id, eventId, MARKER],
    )
    selectionIds.push(Number(selection.id))
  }

  return { tipId: Number(tip.id), selectionIds }
}

// The database stamps published_at itself; a caller-supplied value is refused.
const PUBLISH = `UPDATE "tips" SET status = 'PUBLISHED' WHERE id = $1`

const publish = (client: pg.Client, tipId: number) =>
  client.query(PUBLISH, [tipId])

/** A published single, settled WON with a closing price, tip SETTLED. */
const makeSettled = async (world: World) => {
  const { tipId, selectionIds } = await makeDraft(world)
  await publish(sql, tipId)
  await sql.query(
    `UPDATE "tip_selections"
        SET outcome = 'WON', closing_odds = 1850, settled_at = now()
      WHERE id = $1`,
    [selectionIds[0]],
  )
  await sql.query(
    `UPDATE "tips" SET status = 'SETTLED', settled_at = now() WHERE id = $1`,
    [tipId],
  )
  return { tipId, selectionId: selectionIds[0]! }
}

const selectionRow = (id: number) =>
  one(
    sql,
    `SELECT tip_id, outcome::text AS outcome, closing_odds, settled_at
       FROM "tip_selections" WHERE id = $1`,
    [id],
  )

const correctionsFor = async (selectionId: number) =>
  (
    await sql.query(
      `SELECT * FROM "tip_corrections" WHERE selection_id = $1 ORDER BY id`,
      [selectionId],
    )
  ).rows as Row[]

const insertCorrection = (
  client: pg.Client,
  {
    tipId,
    selectionId,
    newOutcome,
    newClosingOdds = null,
    reason = 'Výsledek byl zadán chybně podle oficiálního zápisu.',
    actor = 'sql-test',
  }: {
    tipId: number
    selectionId: number
    newOutcome: string
    newClosingOdds?: number | null
    reason?: string
    actor?: string
  },
) =>
  client.query(
    `INSERT INTO "tip_corrections"
       (tip_id, selection_id, new_outcome, new_closing_odds, reason, actor,
        previous_outcome, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', now())
     RETURNING *`,
    [tipId, selectionId, newOutcome, newClosingOdds, reason, actor],
  )

/** Record an event as postponed: the fact a void can be corroborated by. */
const postpone = (eventId: number) =>
  sql.query(`UPDATE "sporting_events" SET status = 'POSTPONED' WHERE id = $1`, [
    eventId,
  ])

/**
 * Void a published tip the only way the database allows: by writing the
 * VOIDED audit event, which checks the reason and applies the status.
 */
const voidTip = (
  client: pg.Client,
  tipId: number,
  reason = 'EVENT_POSTPONED',
  note = 'Zápas byl odložen podle oficiálního oznámení.',
) =>
  client.query(
    `INSERT INTO "tip_audit_events" (tip_id, type, occurred_at, actor, reason, note)
     VALUES ($1, 'VOIDED', now(), 'sql-test', $2, $3) RETURNING *`,
    [tipId, reason, note],
  )

const tipStatus = async (tipId: number) =>
  (
    await one(sql, `SELECT status::text AS s FROM "tips" WHERE id = $1`, [
      tipId,
    ])
  ).s

/**
 * A real administrator row, as Payload's authenticated request carries it.
 * Created in `before`, so the stable id is a real foreign key.
 */
let ADMIN: never
let adminId: number
const ADMIN_NAME = 'Testovací správce'
const ADMIN_EMAIL = `admin-${RUN}@example.test`

const createAdministrator = async (name: string, email: string) => {
  const user = await payload.create({
    collection: 'users',
    data: { email, name, password: `Pw-${RUN}-${Math.random()}` },
    overrideAccess: true,
    depth: 0,
  })
  return { ...user, collection: 'users' } as never
}

/* -------------------------------------------------------------------------- */

before(async () => {
  guard = await openDisposableDatabase(env.DATABASE_URL)
  payload = await getPayload({ config })
  sql = await connect()
  ADMIN = await createAdministrator(ADMIN_NAME, ADMIN_EMAIL)
  adminId = Number((ADMIN as { id: number }).id)
})

// Rows written here live for the lifetime of this disposable database.
after(async () => {
  for (const client of extraClients) {
    await client.end().catch(() => undefined)
  }
  await guard?.end()
})

/* ========================================================================== */

describe('both parents are checked when a selection moves', () => {
  it('refuses moving a draft leg INTO a published tip through direct SQL', async () => {
    const world = await makeWorld()
    const published = await makeDraft(world)
    await publish(sql, published.tipId)
    const draft = await makeDraft(world, [world.eventIds[1]!])

    await expectRefusal(
      sql.query(`UPDATE "tip_selections" SET tip_id = $1 WHERE id = $2`, [
        published.tipId,
        draft.selectionIds[0],
      ]),
      /cannot move from tip .* to tip .*PUBLISHED/,
    )

    const legs = await one(
      sql,
      `SELECT count(*)::int AS n FROM "tip_selections" WHERE tip_id = $1`,
      [published.tipId],
    )
    assert.equal(legs.n, 1, 'the published tip still has exactly one leg')
  })

  it('refuses moving a published leg OUT to a draft through direct SQL', async () => {
    const world = await makeWorld()
    const published = await makeDraft(world)
    await publish(sql, published.tipId)
    const draft = await makeDraft(world, [world.eventIds[1]!])

    await expectRefusal(
      sql.query(`UPDATE "tip_selections" SET tip_id = $1 WHERE id = $2`, [
        draft.tipId,
        published.selectionIds[0],
      ]),
      /cannot move from tip .*PUBLISHED/,
    )
  })

  it('refuses the move through Payload, with and without overrideAccess', async () => {
    const world = await makeWorld()
    const published = await makeDraft(world)
    await publish(sql, published.tipId)
    const draft = await makeDraft(world, [world.eventIds[1]!])

    await assert.rejects(
      payload.update({
        collection: 'tip-selections',
        id: String(draft.selectionIds[0]),
        data: { tip: published.tipId },
        overrideAccess: false,
        depth: 0,
      }),
    )

    await expectApiRefusal(
      payload.update({
        collection: 'tip-selections',
        id: String(draft.selectionIds[0]),
        data: { tip: published.tipId },
        overrideAccess: true,
        depth: 0,
      }),
      /nelze přesunout/,
    )

    assert.equal(
      (await selectionRow(draft.selectionIds[0]!)).tip_id,
      draft.tipId,
    )
  })

  it('still lets a leg move between two drafts', async () => {
    const world = await makeWorld()
    const first = await makeDraft(world)
    const second = await makeDraft(world, [world.eventIds[1]!])

    await sql.query(`UPDATE "tip_selections" SET tip_id = $1 WHERE id = $2`, [
      second.tipId,
      first.selectionIds[0],
    ])

    const moved = await payload.update({
      collection: 'tip-selections',
      id: String(first.selectionIds[0]),
      data: { tip: first.tipId },
      overrideAccess: true,
      depth: 0,
    })

    assert.equal(Number(moved.tip), first.tipId)
  })
})

/* ========================================================================== */

describe('publication and composition changes never interleave', () => {
  it('a publication waits for an in-flight new leg, then publishes and snapshots it', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    const writer = await connect()
    const publisher = await connect()

    await writer.query('BEGIN')
    await writer.query(
      `INSERT INTO "tip_selections"
         (tip_id, sporting_event_id, market, selection, odds_at_publication,
          minimum_odds, outcome)
       VALUES ($1, $2, '1X2', 'AWAY', 3100, 3000, 'PENDING')`,
      [tipId, world.eventIds[1]],
    )

    const publishing = publish(publisher, tipId)
    await waitUntilBlocked(await pidOf(publisher))
    await writer.query('COMMIT')
    await publishing

    const legs = await one(
      sql,
      `SELECT count(*)::int AS n FROM "tip_selections" WHERE tip_id = $1`,
      [tipId],
    )
    assert.equal(
      legs.n,
      2,
      'the leg committed before publication is part of it',
    )
    const late = await one(
      sql,
      `SELECT count(*)::int AS n FROM "tip_selections"
        WHERE tip_id = $1 AND snapshot_taken_at IS NOT NULL`,
      [tipId],
    )
    assert.equal(late.n, 2, 'the late leg is part of the publication snapshot')
  })

  it('a new leg waits for an in-flight publication, then is refused', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    const writer = await connect()
    const publisher = await connect()

    await publisher.query('BEGIN')
    await publish(publisher, tipId)

    const inserting = writer.query(
      `INSERT INTO "tip_selections"
         (tip_id, sporting_event_id, market, selection, odds_at_publication,
          minimum_odds, outcome)
       VALUES ($1, $2, '1X2', 'AWAY', 3100, 3000, 'PENDING')`,
      [tipId, world.eventIds[1]],
    )
    inserting.catch(() => undefined)
    await waitUntilBlocked(await pidOf(writer))
    await publisher.query('COMMIT')

    await expectRefusal(inserting, /cannot add a selection to published tip/)
  })

  it('a leg moving into a tip waits for its publication, then is refused', async () => {
    const world = await makeWorld()
    const target = await makeDraft(world)
    const other = await makeDraft(world, [world.eventIds[1]!])
    const mover = await connect()
    const publisher = await connect()

    await publisher.query('BEGIN')
    await publish(publisher, target.tipId)

    const moving = mover.query(
      `UPDATE "tip_selections" SET tip_id = $1 WHERE id = $2`,
      [target.tipId, other.selectionIds[0]],
    )
    moving.catch(() => undefined)
    await waitUntilBlocked(await pidOf(mover))
    await publisher.query('COMMIT')

    await expectRefusal(moving, /cannot move from tip .* to tip .*PUBLISHED/)
  })

  it('a leg removal waits for an in-flight publication, then is refused', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world, world.eventIds)
    const remover = await connect()
    const publisher = await connect()

    await publisher.query('BEGIN')
    await publish(publisher, tipId)

    const removing = remover.query(
      `DELETE FROM "tip_selections" WHERE id = $1`,
      [selectionIds[0]],
    )
    removing.catch(() => undefined)
    await waitUntilBlocked(await pidOf(remover))
    await publisher.query('COMMIT')

    await expectRefusal(
      removing,
      /cannot remove a selection from published tip/,
    )
  })

  it('a publication waits for an in-flight event edit and snapshots the edited values', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world)
    const editor = await connect()
    const publisher = await connect()
    const eventId = world.eventIds[0]!

    await editor.query('BEGIN')
    await editor.query(
      `UPDATE "sporting_events" SET home_name = 'Opravený název' WHERE id = $1`,
      [eventId],
    )

    const publishing = publish(publisher, tipId)
    await waitUntilBlocked(await pidOf(publisher))
    await editor.query('COMMIT')
    await publishing

    const leg = await one(
      sql,
      `SELECT snapshot_home_name, snapshot_taken_at FROM "tip_selections" WHERE id = $1`,
      [selectionIds[0]],
    )
    assert.equal(leg.snapshot_home_name, 'Opravený název')
    assert.ok(leg.snapshot_taken_at, 'snapshotted by the publication')

    // The live row stays editable; the snapshot does not follow it.
    await sql.query(
      `UPDATE "sporting_events" SET home_name = 'Až po publikaci' WHERE id = $1`,
      [eventId],
    )
    assert.equal(
      (
        await one(
          sql,
          `SELECT snapshot_home_name FROM "tip_selections" WHERE id = $1`,
          [selectionIds[0]],
        )
      ).snapshot_home_name,
      'Opravený název',
    )
  })

  it('a re-pointing waits for an in-flight publication, then is refused', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    const other = await one(
      sql,
      `INSERT INTO "competitions" (sport_id, name) VALUES ($1, $2) RETURNING id`,
      [world.sportId, nextName('jina-liga')],
    )
    const editor = await connect()
    const publisher = await connect()

    await publisher.query('BEGIN')
    await publish(publisher, tipId)

    const repointing = editor.query(
      `UPDATE "sporting_events" SET competition_id = $1 WHERE id = $2`,
      [other.id, world.eventIds[0]],
    )
    repointing.catch(() => undefined)
    await waitUntilBlocked(await pidOf(editor))
    await publisher.query('COMMIT')

    await expectRefusal(
      repointing,
      /its parent reference cannot be re-pointed \(attempted: competition_id\)/,
    )
  })

  it('refuses a re-pointing or a delete outside READ COMMITTED', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    await publish(sql, tipId)
    const editor = await connect()

    const other = await one(
      sql,
      `INSERT INTO "competitions" (sport_id, name) VALUES ($1, $2) RETURNING id`,
      [world.sportId, nextName('jina-liga')],
    )

    for (const statement of [
      `DELETE FROM "sporting_events" WHERE id = ${world.eventIds[0]}`,
      `UPDATE "sporting_events" SET competition_id = ${Number(other.id)} WHERE id = ${world.eventIds[0]}`,
    ]) {
      await editor.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      await expectRefusal(
        editor.query(statement),
        /may be deleted or re-pointed only at READ COMMITTED/,
      )
      await editor.query('ROLLBACK')
    }

    // A plain rename needs no isolation guarantee and goes through.
    await editor.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
    await editor.query(
      `UPDATE "sporting_events" SET away_name = 'Jiný zápis' WHERE id = $1`,
      [world.eventIds[0]],
    )
    await editor.query('COMMIT')
  })

  it('refuses to publish outside READ COMMITTED', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    const publisher = await connect()

    for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
      await publisher.query(`BEGIN ISOLATION LEVEL ${level}`)
      await expectRefusal(
        publish(publisher, tipId),
        /must be published at READ COMMITTED/,
      )
      await publisher.query('ROLLBACK')
    }

    assert.equal(
      (
        await one(sql, `SELECT status::text AS s FROM "tips" WHERE id = $1`, [
          tipId,
        ])
      ).s,
      'DRAFT',
    )
  })

  it('two publications sharing events queue instead of deadlocking', async () => {
    const world = await makeWorld(3)
    const [a, b, c] = world.eventIds as [number, number, number]
    // Legs created in opposite event order, so only the trigger's ordering
    // keeps the locks consistent.
    const first = await makeDraft(world, [c, b, a])
    const second = await makeDraft(world, [a, b, c])
    const one_ = await connect()
    const two = await connect()

    await one_.query('BEGIN')
    await publish(one_, first.tipId)

    const publishing = publish(two, second.tipId)
    await waitUntilBlocked(await pidOf(two))
    await one_.query('COMMIT')
    await publishing

    const statuses = await sql.query(
      `SELECT status::text AS s FROM "tips" WHERE id = ANY($1) ORDER BY id`,
      [[first.tipId, second.tipId]],
    )
    assert.deepEqual(
      statuses.rows.map((row) => row.s),
      ['PUBLISHED', 'PUBLISHED'],
    )
  })

  it('concurrent settlement of the last two legs still settles the tip', async () => {
    // Legs of one tip are written one at a time (each holds the tip row), so
    // the second writer sees the first one's outcome and settles the tip.
    for (let round = 0; round < 3; round += 1) {
      const world = await makeWorld()
      const { tipId, selectionIds } = await makeDraft(world, world.eventIds)
      await publish(sql, tipId)

      await Promise.all(
        selectionIds.map((id, index) =>
          payload.update({
            collection: 'tip-selections',
            id: String(id),
            data: { outcome: index === 0 ? 'WON' : 'LOST' },
            overrideAccess: true,
            depth: 0,
          }),
        ),
      )

      const tip = await one(
        sql,
        `SELECT status::text AS s, settled_at FROM "tips" WHERE id = $1`,
        [tipId],
      )
      assert.equal(tip.s, 'SETTLED', `round ${round}`)
      assert.ok(tip.settled_at)
    }
  })
})

/* ========================================================================== */

describe('a published tip keeps its snapshot while live data stays editable', () => {
  it('writes the snapshot at publication, onto the tip and every leg', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world)

    const draft = await one(
      sql,
      `SELECT snapshot_taken_at FROM "tip_selections" WHERE id = $1`,
      [selectionIds[0]],
    )
    assert.equal(draft.snapshot_taken_at, null, 'a draft has no snapshot')

    await publish(sql, tipId)

    const tip = await one(
      sql,
      `SELECT t.snapshot_sport_code, t.snapshot_sport_name, t.snapshot_reconstructed,
              t.snapshot_taken_at = t.published_at AS at_publication, sp.code, sp.name
         FROM "tips" t JOIN "sports" sp ON sp.id = t.sport_id WHERE t.id = $1`,
      [tipId],
    )
    assert.equal(tip.snapshot_sport_code, tip.code)
    assert.equal(tip.snapshot_sport_name, tip.name)
    assert.equal(tip.snapshot_reconstructed, false)
    assert.equal(tip.at_publication, true)

    const leg = await one(
      sql,
      `SELECT s.snapshot_home_name = e.home_name AND s.snapshot_away_name = e.away_name
              AND s.snapshot_starts_at = e.starts_at AND s.snapshot_competition_name = c.name
              AS matches, s.snapshot_reconstructed
         FROM "tip_selections" s
         JOIN "sporting_events" e ON e.id = s.sporting_event_id
         JOIN "competitions" c ON c.id = e.competition_id
        WHERE s.id = $1`,
      [selectionIds[0]],
    )
    assert.equal(leg.matches, true)
    assert.equal(leg.snapshot_reconstructed, false)
  })

  it('lets live names and kick-off change while the public record keeps the snapshot', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    await publish(sql, tipId)
    const slug = String(
      (await one(sql, `SELECT slug FROM "tips" WHERE id = $1`, [tipId])).slug,
    )
    const before = await loadTipBySlug({ payload }, slug)
    assert.ok(before)

    // A renamed league, a corrected team-name typo, a rescheduled match and a
    // renamed sport: ordinary edits again, through SQL and through Payload.
    await sql.query(
      `UPDATE "competitions" SET name = 'Přejmenovaná liga' WHERE id = $1`,
      [world.competitionId],
    )
    await payload.update({
      collection: 'sporting-events',
      id: String(world.eventIds[0]),
      data: {
        homeName: 'Opravený překlep',
        startsAt: new Date(Date.now() + 9 * 24 * 60 * 60 * 1000).toISOString(),
      },
      overrideAccess: true,
      depth: 0,
    })
    await sql.query(
      `UPDATE "sports" SET name = 'Přejmenovaný sport' WHERE id = $1`,
      [world.sportId],
    )

    const after = await loadTipBySlug({ payload }, slug)
    assert.ok(after)
    assert.equal(
      after.selections[0]!.eventName,
      before.selections[0]!.eventName,
    )
    assert.equal(after.selections[0]!.eventName, 'Domácí 0 – Hosté 0')
    assert.equal(
      new Date(String(after.selections[0]!.eventStartsAt)).getTime(),
      new Date(String(before.selections[0]!.eventStartsAt)).getTime(),
    )
    assert.equal(after.sportName, 'Testovací sport')
    assert.equal(after.selections[0]!.snapshotReconstructed, false)
  })

  it('freezes the snapshot like the odds, on every path', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world)
    await publish(sql, tipId)

    for (const assignment of [
      `snapshot_home_name = 'Jiný'`,
      `snapshot_starts_at = snapshot_starts_at + interval '1 day'`,
      `snapshot_reconstructed = true`,
      // A fake "reconstruction" is not one: the snapshot already exists.
      `snapshot_taken_at = now(), snapshot_reconstructed = true`,
    ]) {
      await expectRefusal(
        sql.query(`UPDATE "tip_selections" SET ${assignment} WHERE id = $1`, [
          selectionIds[0],
        ]),
        /published tip .* is immutable/,
      )
    }

    await expectRefusal(
      sql.query(
        `UPDATE "tips" SET snapshot_sport_name = 'Jiný' WHERE id = $1`,
        [tipId],
      ),
      /published and immutable.*attempted: snapshot_sport_name/,
    )

    await expectApiRefusal(
      payload.update({
        collection: 'tip-selections',
        id: String(selectionIds[0]),
        data: { snapshotHomeName: 'Přes rozhraní' },
        overrideAccess: true,
        depth: 0,
      }),
      /neměnná.*snapshotHomeName/,
    )
  })

  it('refuses deleting a depended-on event, competition or sport, on every path', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    await publish(sql, tipId)

    for (const [table, id] of [
      ['sporting_events', world.eventIds[0]!],
      ['competitions', world.competitionId],
      ['sports', world.sportId],
    ] as const) {
      await expectRefusal(
        sql.query(`DELETE FROM "${table}" WHERE id = $1`, [id]),
        new RegExp(
          `${table} ${id} is part of the published record and cannot be deleted`,
        ),
      )
    }

    await assert.rejects(
      payload.delete({
        collection: 'sporting-events',
        id: String(world.eventIds[0]),
        overrideAccess: false,
      }),
    )
    await expectApiRefusal(
      payload.delete({
        collection: 'sports',
        id: String(world.sportId),
        overrideAccess: true,
      }),
      /nelze ji smazat/,
    )
  })

  it('refuses re-pointing a parent reference, and allows adding a provider id', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    await sql.query(
      `UPDATE "sporting_events" SET external_refs = '{"feed":"100"}' WHERE id = $1`,
      [world.eventIds[0]],
    )
    await sql.query(
      `UPDATE "competitions" SET external_refs = '{"feed":"liga"}' WHERE id = $1`,
      [world.competitionId],
    )
    await publish(sql, tipId)
    const otherSport = await one(
      sql,
      `INSERT INTO "sports" (code, name, active, sort_order) VALUES ($1, 'Jiný', true, 1) RETURNING id`,
      [nextName('OTHER').toUpperCase()],
    )
    const otherCompetition = await one(
      sql,
      `INSERT INTO "competitions" (sport_id, name) VALUES ($1, $2) RETURNING id`,
      [world.sportId, nextName('jina')],
    )

    for (const [statement, attempted] of [
      [
        `UPDATE "sporting_events" SET competition_id = ${Number(otherCompetition.id)} WHERE id = ${world.eventIds[0]}`,
        'competition_id',
      ],
      [
        `UPDATE "sporting_events" SET external_refs = '{"feed":"200"}' WHERE id = ${world.eventIds[0]}`,
        'external_refs',
      ],
      [
        `UPDATE "sporting_events" SET external_refs = NULL WHERE id = ${world.eventIds[0]}`,
        'external_refs',
      ],
      [
        `UPDATE "competitions" SET sport_id = ${Number(otherSport.id)} WHERE id = ${world.competitionId}`,
        'sport_id',
      ],
      [
        `UPDATE "competitions" SET external_refs = '{}' WHERE id = ${world.competitionId}`,
        'external_refs',
      ],
    ] as const) {
      await expectRefusal(
        sql.query(statement),
        new RegExp(
          `parent reference cannot be re-pointed \\(attempted: ${attempted}\\)`,
        ),
      )
    }

    // A new provider id beside the existing one is not a re-pointing.
    await sql.query(
      `UPDATE "sporting_events" SET external_refs = '{"feed":"100","other":"x"}' WHERE id = $1`,
      [world.eventIds[0]],
    )

    await expectApiRefusal(
      payload.update({
        collection: 'sporting-events',
        id: String(world.eventIds[0]),
        data: { competition: Number(otherCompetition.id) },
        overrideAccess: true,
        depth: 0,
      }),
      /nadřazenou vazbu nelze přesměrovat \(competition\)/,
    )

    // A row only drafts refer to can be re-pointed freely. It cannot be
    // deleted any more: every event has an append-only history (D-025).
    const draftOnly = await makeDraft(world, [world.eventIds[1]!])
    await sql.query(
      `UPDATE "sporting_events" SET competition_id = $1 WHERE id = $2`,
      [otherCompetition.id, world.eventIds[1]],
    )
    await sql.query(`DELETE FROM "tip_selections" WHERE id = $1`, [
      draftOnly.selectionIds[0],
    ])
    await expectRefusal(
      sql.query(`DELETE FROM "sporting_events" WHERE id = $1`, [
        world.eventIds[1],
      ]),
      /violates foreign key constraint "event_history_event_id_fkey"/,
      '23503',
    )
  })

  it('discloses corrections and voids on the record, without any administrator email', async () => {
    const world = await makeWorld(2)
    const corrected = await makeDraft(world, [world.eventIds[0]!])
    await publish(sql, corrected.tipId)
    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'WON', closing_odds = 1850, settled_at = now() WHERE id = $1`,
      [corrected.selectionIds[0]],
    )
    await sql.query(
      `UPDATE "tips" SET status = 'SETTLED', settled_at = now() WHERE id = $1`,
      [corrected.tipId],
    )
    await payload.create({
      collection: 'tip-corrections',
      data: {
        selection: corrected.selectionIds[0],
        newOutcome: 'LOST',
        reason: 'Oficiální zápis utkání uvádí jiný výsledek.',
      } as never,
      user: ADMIN,
      overrideAccess: true,
      depth: 0,
    })

    const voided = await makeDraft(world, [world.eventIds[1]!])
    await publish(sql, voided.tipId)
    await postpone(world.eventIds[1]!)
    await payload.create({
      collection: 'tip-audit-events',
      data: {
        tip: voided.tipId,
        type: 'VOIDED',
        reason: 'EVENT_POSTPONED',
        note: 'Zápas byl odložen podle oficiálního oznámení.',
        actor: 'ignored',
        occurredAt: new Date().toISOString(),
      },
      user: ADMIN,
      overrideAccess: true,
      depth: 0,
    })

    const slugs = await sql.query(
      `SELECT id, slug FROM "tips" WHERE id = ANY($1)`,
      [[corrected.tipId, voided.tipId]],
    )
    const slugOf = (id: number) =>
      String(slugs.rows.find((row) => Number(row.id) === id)?.slug)

    const correctedTip = await loadTipBySlug(
      { payload },
      slugOf(corrected.tipId),
    )
    assert.equal(correctedTip?.corrections.length, 1)
    assert.deepEqual(
      [
        correctedTip?.corrections[0]?.previousOutcome,
        correctedTip?.corrections[0]?.newOutcome,
      ],
      ['WON', 'LOST'],
    )
    assert.match(
      String(correctedTip?.corrections[0]?.reason),
      /Oficiální zápis/,
    )

    const voidedTip = await loadTipBySlug({ payload }, slugOf(voided.tipId))
    assert.equal(voidedTip?.closure?.kind, 'VOIDED')
    assert.equal(voidedTip?.closure?.reason, 'EVENT_POSTPONED')

    const archive = await loadPublicArchive({ payload })
    const projection = JSON.stringify([correctedTip, voidedTip, archive])
    assert.ok(
      !projection.includes(ADMIN_EMAIL),
      'no administrator email in a projection',
    )
    assert.ok(!projection.includes(ADMIN_NAME), 'no administrator name either')
  })
})

/* ========================================================================== */

describe('the tip row is a whitelist and publication is a checked transition', () => {
  it('freezes columns the original trigger did not list', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    await publish(sql, tipId)

    await expectRefusal(
      sql.query(`UPDATE "tips" SET seed_marker = NULL WHERE id = $1`, [tipId]),
      /published and immutable.*attempted: seed_marker/,
    )
    await expectRefusal(
      sql.query(`UPDATE "tips" SET id = id + 1000000 WHERE id = $1`, [tipId]),
      /published and immutable.*attempted: id/,
    )
  })

  it('writes settled_at once, with the final status', async () => {
    const world = await makeWorld()
    const published = await makeDraft(world)
    await publish(sql, published.tipId)

    await expectRefusal(
      sql.query(`UPDATE "tips" SET settled_at = now() WHERE id = $1`, [
        published.tipId,
      ]),
      /settled_at is written once/,
    )

    const { tipId } = await makeSettled(world)

    await expectRefusal(
      sql.query(
        `UPDATE "tips" SET settled_at = settled_at - interval '1 day' WHERE id = $1`,
        [tipId],
      ),
      /settled_at is written once/,
    )

    await expectApiRefusal(
      payload.update({
        collection: 'tips',
        id: String(tipId),
        data: { settledAt: new Date('2020-01-01T00:00:00Z').toISOString() },
        overrideAccess: true,
        depth: 0,
      }),
      /settledAt/,
    )
  })

  it('refuses a tip inserted in a published state', async () => {
    const world = await makeWorld()

    await expectRefusal(
      sql.query(
        `INSERT INTO "tips" (slug, sport_id, title, status, published_at)
         VALUES ($1, $2, 'Rovnou publikovaný', 'PUBLISHED', now())`,
        [nextName('direct'), world.sportId],
      ),
      /created as DRAFT/,
    )

    await expectApiRefusal(
      payload.create({
        collection: 'tips',
        data: {
          slug: nextName('direct-payload'),
          sport: world.sportId,
          title: 'Rovnou publikovaný',
          status: 'PUBLISHED',
          requiredFeatureKey: 'TIPS_REALTIME',
          stakeUnits: 1,
        },
        overrideAccess: true,
        depth: 0,
      }),
      /zakládá jako koncept/,
    )
  })

  it('refuses skipping PUBLISHED, a caller-supplied time or a publication without a leg', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)

    for (const status of ['SETTLED', 'VOIDED']) {
      await expectRefusal(
        sql.query(
          `UPDATE "tips" SET status = $1, settled_at = now() WHERE id = $2`,
          [status, tipId],
        ),
        /illegal tip status transition DRAFT -> /,
      )
    }

    // A publication time from the caller is refused, even in a disposable
    // database, unless the transaction asks for the fixture exception.
    await expectRefusal(
      sql.query(
        `UPDATE "tips" SET status = 'PUBLISHED', published_at = now() - interval '1 hour' WHERE id = $1`,
        [tipId],
      ),
      /a caller-supplied published_at is refused/,
    )

    const empty = await one(
      sql,
      `INSERT INTO "tips" (slug, sport_id, title, status) VALUES ($1, $2, 'Prázdný', 'DRAFT') RETURNING id`,
      [nextName('empty'), world.sportId],
    )

    await expectRefusal(
      publish(sql, Number(empty.id)),
      /cannot be published without a selection/,
    )

    await expectApiRefusal(
      payload.update({
        collection: 'tips',
        id: String(empty.id),
        data: { status: 'PUBLISHED' },
        overrideAccess: true,
        depth: 0,
      }),
      /bez jediné sázky/,
    )
  })

  it('refuses SETTLED while a leg is pending, or without settled_at', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world, world.eventIds)
    await publish(sql, tipId)
    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'WON' WHERE id = $1`,
      [selectionIds[0]],
    )

    await expectRefusal(
      sql.query(
        `UPDATE "tips" SET status = 'SETTLED', settled_at = now() WHERE id = $1`,
        [tipId],
      ),
      /cannot be SETTLED while 1 of 2 selections are pending/,
    )

    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'LOST' WHERE id = $1`,
      [selectionIds[1]],
    )

    await expectRefusal(
      sql.query(`UPDATE "tips" SET status = 'SETTLED' WHERE id = $1`, [tipId]),
      /cannot be SETTLED without settled_at/,
    )

    await sql.query(
      `UPDATE "tips" SET status = 'SETTLED', settled_at = now() WHERE id = $1`,
      [tipId],
    )
  })
})

/* ========================================================================== */

describe('a recorded result moves one way only', () => {
  it('keeps ordinary settlement working: PENDING to a result, empty to a price', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world)
    await publish(sql, tipId)

    await sql.query(
      `UPDATE "tip_selections" SET closing_odds = 1880 WHERE id = $1`,
      [selectionIds[0]],
    )

    const settled = await payload.update({
      collection: 'tip-selections',
      id: String(selectionIds[0]),
      data: { outcome: 'HALF_WON', settledAt: new Date().toISOString() },
      overrideAccess: true,
      depth: 0,
    })

    assert.equal(settled.outcome, 'HALF_WON')
    assert.equal(
      (
        await one(sql, `SELECT status::text AS s FROM "tips" WHERE id = $1`, [
          tipId,
        ])
      ).s,
      'SETTLED',
      'the normal path still settles the tip',
    )
  })

  it('refuses rewriting a decided outcome, also back to PENDING, through SQL', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world, world.eventIds)
    await publish(sql, tipId)
    const selectionId = selectionIds[0]!
    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'WON' WHERE id = $1`,
      [selectionId],
    )

    for (const outcome of ['LOST', 'PENDING', 'VOID']) {
      await expectRefusal(
        sql.query(`UPDATE "tip_selections" SET outcome = $1 WHERE id = $2`, [
          outcome,
          selectionId,
        ]),
        /already has outcome WON; a decided result changes only through a recorded correction/,
      )
    }

    assert.equal((await selectionRow(selectionId)).outcome, 'WON')
    assert.equal((await correctionsFor(selectionId)).length, 0)
  })

  it('refuses rewriting a recorded closing price or settled_at through SQL', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world, world.eventIds)
    await publish(sql, tipId)
    const selectionId = selectionIds[0]!

    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'WON', closing_odds = 1700, settled_at = now() WHERE id = $1`,
      [selectionId],
    )

    await expectRefusal(
      sql.query(
        `UPDATE "tip_selections" SET closing_odds = 2500 WHERE id = $1`,
        [selectionId],
      ),
      /already has a closing price/,
    )
    await expectRefusal(
      sql.query(
        `UPDATE "tip_selections" SET closing_odds = NULL WHERE id = $1`,
        [selectionId],
      ),
      /already has a closing price/,
    )
    await expectRefusal(
      sql.query(
        `UPDATE "tip_selections" SET settled_at = settled_at - interval '3 days' WHERE id = $1`,
        [selectionId],
      ),
      /settled_at is written once/,
    )
    await expectRefusal(
      sql.query(
        `UPDATE "tip_selections" SET settled_at = now() WHERE id = $1`,
        [selectionIds[1]],
      ),
      /settled_at belongs to a decided outcome/,
    )
  })

  it('freezes every result field once the tip is SETTLED or VOIDED', async () => {
    const world = await makeWorld()
    const settled = await makeSettled(world)
    const voided = await makeDraft(world, [world.eventIds[1]!])
    await publish(sql, voided.tipId)
    await postpone(world.eventIds[1]!)
    await voidTip(sql, voided.tipId)

    await expectRefusal(
      sql.query(`UPDATE "tip_selections" SET outcome = 'WON' WHERE id = $1`, [
        voided.selectionIds[0],
      ]),
      /of VOIDED tip .* has a final result/,
    )

    const fresh = await makeDraft(world)
    await publish(sql, fresh.tipId)
    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'LOST', settled_at = now() WHERE id = $1`,
      [fresh.selectionIds[0]],
    )
    await sql.query(
      `UPDATE "tips" SET status = 'SETTLED', settled_at = now() WHERE id = $1`,
      [fresh.tipId],
    )

    await expectRefusal(
      sql.query(
        `UPDATE "tip_selections" SET closing_odds = 1500 WHERE id = $1`,
        [fresh.selectionIds[0]],
      ),
      /of SETTLED tip .* has a final result/,
    )

    await expectRefusal(
      sql.query(`UPDATE "tip_selections" SET outcome = 'LOST' WHERE id = $1`, [
        settled.selectionId,
      ]),
      /has a final result/,
    )
  })

  it('refuses the rewrite through Payload and points to the correction', async () => {
    const world = await makeWorld()
    const { selectionId } = await makeSettled(world)

    await assert.rejects(
      payload.update({
        collection: 'tip-selections',
        id: String(selectionId),
        data: { outcome: 'LOST' },
        overrideAccess: false,
        depth: 0,
      }),
    )

    for (const data of [
      { outcome: 'LOST' as const },
      { outcome: 'PENDING' as const },
      { closingOdds: 2000 },
    ]) {
      await expectApiRefusal(
        payload.update({
          collection: 'tip-selections',
          id: String(selectionId),
          data,
          overrideAccess: true,
          depth: 0,
        }),
        /nelze přepsat.*tip-corrections/,
      )
    }
  })
})

/* ========================================================================== */

describe('a correction is an attributable record written with the change', () => {
  it('applies a correction made through Payload and records the whole trail', async () => {
    const world = await makeWorld()
    const { tipId, selectionId } = await makeSettled(world)

    const correction = await payload.create({
      collection: 'tip-corrections',
      data: {
        selection: selectionId,
        newOutcome: 'LOST',
        reason: 'Oficiální zápis utkání uvádí jiný výsledek.',
        // Ignored: the signed-in administrator is the author.
        actor: 'somebody else',
      } as never,
      user: ADMIN,
      overrideAccess: true,
      depth: 0,
    })

    assert.equal(Number(correction.tip), tipId)
    assert.equal(correction.previousOutcome, 'WON')
    assert.equal(correction.newOutcome, 'LOST')
    assert.equal(correction.previousClosingOdds, 1850)
    assert.equal(
      correction.newClosingOdds,
      1850,
      'an empty price means unchanged',
    )
    assert.equal(
      correction.actor,
      ADMIN_NAME,
      'the display identity, not the email',
    )
    assert.equal(
      Number(correction.author),
      adminId,
      'the stable administrator id',
    )

    const row = (await correctionsFor(selectionId))[0]!
    assert.equal(row.database_role, 'sc_fixture_app')
    assert.match(String(row.transaction_id), /^\d+$/)
    assert.ok(row.recorded_at instanceof Date)

    const leg = await selectionRow(selectionId)
    assert.equal(leg.outcome, 'LOST', 'the correction was applied')
    assert.equal(leg.closing_odds, 1850)
    assert.equal(
      (
        await one(sql, `SELECT status::text AS s FROM "tips" WHERE id = $1`, [
          tipId,
        ])
      ).s,
      'SETTLED',
      'the tip stays settled: a correction keeps every leg decided',
    )
  })

  it('overwrites forged attribution and previous values on a direct SQL insert', async () => {
    const world = await makeWorld()
    const { tipId, selectionId } = await makeSettled(world)

    const inserted = await sql.query(
      `INSERT INTO "tip_corrections"
         (tip_id, selection_id, previous_outcome, previous_closing_odds,
          new_outcome, new_closing_odds, reason, actor, recorded_at,
          database_role, transaction_id)
       VALUES ($1, $2, 'LOST', 9999, 'VOID', 1900,
               'Utkání bylo podle svazu kontumováno.', 'support-script',
               '2020-01-01T00:00:00Z', 'postgres', '1')
       RETURNING *, pg_current_xact_id()::text AS txid`,
      [tipId, selectionId],
    )
    const row = inserted.rows[0] as Row

    assert.equal(
      row.previous_outcome,
      'WON',
      'previous value comes from the row',
    )
    assert.equal(row.previous_closing_odds, 1850)
    assert.equal(row.new_closing_odds, 1900)
    assert.equal(row.database_role, 'sc_fixture_app')
    assert.equal(row.transaction_id, row.txid)
    assert.ok((row.recorded_at as Date).getTime() > Date.parse('2026-01-01'))
    // No administrator session: the writing role is the actor, so this
    // direct SQL write is distinguishable from an administrator's.
    assert.equal(row.author_id, null)
    assert.equal(row.actor, 'db:sc_fixture_app')

    const leg = await selectionRow(selectionId)
    assert.equal(leg.outcome, 'VOID')
    assert.equal(leg.closing_odds, 1900)
  })

  it('takes the author from the session only, and never displays an email', async () => {
    const world = await makeWorld()
    const first = await makeSettled(world)
    const second = await makeSettled(world)
    const emailNamed = await createAdministrator(
      `jmeno-${RUN}@example.test`,
      `second-${RUN}@example.test`,
    )

    // A forged author in the data is ignored; overrideAccess: false is the
    // ordinary interface with a real administrator.
    const forged = await payload.create({
      collection: 'tip-corrections',
      data: {
        selection: first.selectionId,
        newOutcome: 'LOST',
        reason: 'Oficiální zápis utkání uvádí jiný výsledek.',
        actor: 'Někdo jiný',
        author: Number((emailNamed as { id: number }).id),
      } as never,
      user: ADMIN,
      overrideAccess: false,
      depth: 0,
    })
    assert.equal(Number(forged.author), adminId)
    assert.equal(forged.actor, ADMIN_NAME)

    // A display name that looks like an address is not used.
    const masked = await payload.create({
      collection: 'tip-corrections',
      data: {
        selection: second.selectionId,
        newOutcome: 'LOST',
        reason: 'Oficiální zápis utkání uvádí jiný výsledek.',
      } as never,
      user: emailNamed,
      overrideAccess: true,
      depth: 0,
    })
    const emailNamedId = Number((emailNamed as { id: number }).id)
    assert.equal(masked.actor, `Administrátor #${emailNamedId}`)

    const stored = await sql.query(
      `SELECT actor FROM "tip_corrections" WHERE selection_id = ANY($1)
       UNION ALL
       SELECT actor FROM "tip_audit_events" WHERE tip_id = ANY($2)`,
      [
        [first.selectionId, second.selectionId],
        [first.tipId, second.tipId],
      ],
    )
    assert.ok(stored.rows.length >= 2)
    for (const row of stored.rows) {
      assert.ok(!String(row.actor).includes('@'), `no email in ${row.actor}`)
    }
  })

  it('records the settlement automation under its database role', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world)
    await publish(sql, tipId)

    await payload.update({
      collection: 'tip-selections',
      id: String(selectionIds[0]),
      data: { outcome: 'WON' },
      overrideAccess: true,
      depth: 0,
    })

    const events = await sql.query(
      `SELECT type::text AS type, actor, author_id FROM "tip_audit_events"
        WHERE tip_id = $1 ORDER BY id`,
      [tipId],
    )
    assert.deepEqual(
      events.rows.map((row) => [row.type, row.actor, row.author_id]),
      [
        ['SELECTION_SETTLED', 'db:sc_fixture_app', null],
        ['SETTLED', 'db:sc_fixture_app', null],
      ],
    )
  })

  it('corrects a closing price alone, also on a leg that is still pending', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world)
    await publish(sql, tipId)
    await sql.query(
      `UPDATE "tip_selections" SET closing_odds = 1700 WHERE id = $1`,
      [selectionIds[0]],
    )

    await insertCorrection(sql, {
      tipId,
      selectionId: selectionIds[0]!,
      newOutcome: 'PENDING',
      newClosingOdds: 1750,
    })

    const leg = await selectionRow(selectionIds[0]!)
    assert.equal(leg.outcome, 'PENDING')
    assert.equal(leg.closing_odds, 1750)
  })

  it('refuses a correction that would settle, unsettle, change nothing or lack a reason', async () => {
    const world = await makeWorld()
    const settled = await makeSettled(world)
    const open = await makeDraft(world)
    await publish(sql, open.tipId)
    const draft = await makeDraft(world)

    const cases: [Parameters<typeof insertCorrection>[1], RegExp][] = [
      [
        { ...settled, newOutcome: 'PENDING' },
        /cannot settle a pending selection or return a decided one to PENDING/,
      ],
      [
        {
          tipId: open.tipId,
          selectionId: open.selectionIds[0]!,
          newOutcome: 'WON',
        },
        /cannot settle a pending selection/,
      ],
      [
        { ...settled, newOutcome: 'WON', newClosingOdds: 1850 },
        /changes nothing/,
      ],
      [
        { ...settled, newOutcome: 'LOST', reason: 'chyba' },
        /reason of at least 10 characters/,
      ],
      [
        { ...settled, newOutcome: 'LOST', newClosingOdds: 1000 },
        /out of range/,
      ],
      [
        {
          tipId: draft.tipId,
          selectionId: draft.selectionIds[0]!,
          newOutcome: 'WON',
        },
        /belongs to a draft/,
      ],
      [
        {
          tipId: open.tipId,
          selectionId: settled.selectionId,
          newOutcome: 'LOST',
        },
        /names tip .* but selection .* belongs to tip/,
      ],
    ]

    for (const [args, expected] of cases) {
      await expectRefusal(insertCorrection(sql, args), expected)
    }

    assert.equal((await correctionsFor(settled.selectionId)).length, 0)
    assert.equal((await selectionRow(settled.selectionId)).outcome, 'WON')

    await expectApiRefusal(
      payload.create({
        collection: 'tip-corrections',
        data: {
          selection: settled.selectionId,
          newOutcome: 'PENDING',
          reason: 'Vrátit do stavu čekající.',
        } as never,
        user: ADMIN,
        overrideAccess: true,
        depth: 0,
      }),
      /nemůže vyhodnotit čekající sázku ani vrátit/,
    )
  })

  it('refuses an unauthorised correction and any edit of the history', async () => {
    const world = await makeWorld()
    const { tipId, selectionId } = await makeSettled(world)

    await assert.rejects(
      payload.create({
        collection: 'tip-corrections',
        data: {
          selection: selectionId,
          newOutcome: 'LOST',
          reason: 'Bez přihlášení a bez oprávnění.',
          actor: 'anonymous',
        } as never,
        overrideAccess: false,
        depth: 0,
      }),
    )
    assert.equal((await selectionRow(selectionId)).outcome, 'WON')

    // A privileged server-side call without an administrator session is
    // refused, even when it names an author: the author is never taken from
    // the data.
    await expectApiRefusal(
      payload.create({
        collection: 'tip-corrections',
        data: {
          selection: selectionId,
          newOutcome: 'LOST',
          reason: 'Skript, který se vydává za správce.',
          actor: ADMIN_NAME,
          author: adminId,
        } as never,
        overrideAccess: true,
        depth: 0,
      }),
      /jen přihlášený správce/,
    )

    const { rows } = await insertCorrection(sql, {
      tipId,
      selectionId,
      newOutcome: 'LOST',
    })
    const correctionId = Number((rows[0] as Row).id)

    await assert.rejects(
      payload.update({
        collection: 'tip-corrections',
        id: String(correctionId),
        data: { reason: 'Přepsaný důvod opravy.' },
        overrideAccess: false,
        depth: 0,
      }),
    )
    await expectApiRefusal(
      payload.update({
        collection: 'tip-corrections',
        id: String(correctionId),
        data: { reason: 'Přepsaný důvod opravy.' },
        overrideAccess: true,
        depth: 0,
      }),
      /immutable once created/,
    )
    await assert.rejects(
      payload.delete({
        collection: 'tip-corrections',
        id: String(correctionId),
        overrideAccess: true,
      }),
    )

    await expectRefusal(
      sql.query(`UPDATE "tip_corrections" SET actor = 'forged' WHERE id = $1`, [
        correctionId,
      ]),
      /tip_corrections is append-only \(attempted UPDATE\)/,
    )
    await expectRefusal(
      sql.query(`DELETE FROM "tip_corrections" WHERE id = $1`, [correctionId]),
      /tip_corrections is append-only \(attempted DELETE\)/,
    )
    // The application role has no TRUNCATE privilege; the owner meets the
    // trigger checked in the catalogue test below.
    await expectRefusal(
      sql.query(`TRUNCATE "tip_corrections"`),
      /permission denied/,
      '42501',
    )

    assert.equal((await correctionsFor(selectionId)).length, 1)
  })

  it('is bound to its own transaction and cannot be replayed', async () => {
    const world = await makeWorld()
    const { tipId, selectionId } = await makeSettled(world)
    const session = await connect()

    // Inside one transaction: after the correction is applied, a plain
    // update back is not covered by it.
    await session.query('BEGIN')
    await insertCorrection(session, { tipId, selectionId, newOutcome: 'LOST' })
    await expectRefusal(
      session.query(
        `UPDATE "tip_selections" SET outcome = 'WON' WHERE id = $1`,
        [selectionId],
      ),
      /has a final result/,
    )
    await session.query('ROLLBACK')

    // Two committed corrections, WON -> LOST -> WON. The first one matches
    // the current row again, but it belongs to another transaction.
    await insertCorrection(sql, { tipId, selectionId, newOutcome: 'LOST' })
    await insertCorrection(sql, { tipId, selectionId, newOutcome: 'WON' })

    await expectRefusal(
      sql.query(`UPDATE "tip_selections" SET outcome = 'LOST' WHERE id = $1`, [
        selectionId,
      ]),
      /has a final result/,
    )

    const trail = await correctionsFor(selectionId)
    assert.deepEqual(
      trail.map((row) => [row.previous_outcome, row.new_outcome]),
      [
        ['WON', 'LOST'],
        ['LOST', 'WON'],
      ],
      'the committed trail replays to the current value',
    )
    assert.equal((await selectionRow(selectionId)).outcome, 'WON')
  })

  it('rolls back together with the change it describes', async () => {
    const world = await makeWorld()
    const { tipId, selectionId } = await makeSettled(world)
    const session = await connect()

    await session.query('BEGIN')
    await insertCorrection(session, { tipId, selectionId, newOutcome: 'LOST' })
    assert.equal(
      (
        await one(
          session,
          `SELECT outcome::text AS o FROM "tip_selections" WHERE id = $1`,
          [selectionId],
        )
      ).o,
      'LOST',
      'applied inside the transaction',
    )
    await session.query('ROLLBACK')

    assert.equal((await selectionRow(selectionId)).outcome, 'WON')
    assert.equal((await correctionsFor(selectionId)).length, 0)

    // A statement that records two conflicting corrections at once fails as
    // a whole: no record without its change, no change without its record.
    await expectRefusal(
      sql.query(
        `INSERT INTO "tip_corrections"
           (tip_id, selection_id, new_outcome, reason, actor, previous_outcome, recorded_at)
         VALUES ($1, $2, 'LOST', 'První ze dvou souběžných oprav.', 't', 'WON', now()),
                ($1, $2, 'VOID', 'Druhá ze dvou souběžných oprav.', 't', 'WON', now())`,
        [tipId, selectionId],
      ),
      /has a final result/,
    )

    assert.equal((await selectionRow(selectionId)).outcome, 'WON')
    assert.equal((await correctionsFor(selectionId)).length, 0)
  })

  it('serialises concurrent corrections of one selection into a consistent chain', async () => {
    const world = await makeWorld()
    const { tipId, selectionId } = await makeSettled(world)
    const first = await connect()
    const second = await connect()

    await first.query('BEGIN')
    await insertCorrection(first, { tipId, selectionId, newOutcome: 'LOST' })

    const competing = insertCorrection(second, {
      tipId,
      selectionId,
      newOutcome: 'VOID',
    })
    assert.equal(
      await settlesWithin(competing, 200),
      false,
      'the second correction waits for the first',
    )
    await waitUntilBlocked(await pidOf(second))
    await first.query('COMMIT')
    await competing

    const trail = await correctionsFor(selectionId)
    assert.deepEqual(
      trail.map((row) => [row.previous_outcome, row.new_outcome]),
      [
        ['WON', 'LOST'],
        ['LOST', 'VOID'],
      ],
    )
    assert.equal((await selectionRow(selectionId)).outcome, 'VOID')
  })
})

/* ========================================================================== */

/** One more fixture in a world, with a start relative to the database clock. */
const makeEvent = async (
  world: World,
  startsIn: string,
  status = 'SCHEDULED',
): Promise<number> =>
  Number(
    (
      await one(
        sql,
        `INSERT INTO "sporting_events"
           (competition_id, home_name, away_name, starts_at, status, seed_marker)
         VALUES ($1, 'Domácí', 'Hosté', clock_timestamp() + $2::interval, $3, $4)
         RETURNING id`,
        [world.competitionId, startsIn, status, MARKER],
      )
    ).id,
  )

describe('publication takes the database clock and closes at kick-off', () => {
  it('stamps the publication time itself, also through Payload', async () => {
    const world = await makeWorld()
    const viaSql = await makeDraft(world)
    const viaPayload = await makeDraft(world)

    await publish(sql, viaSql.tipId)

    const published = await payload.update({
      collection: 'tips',
      id: String(viaPayload.tipId),
      // A value sent through the application is cleared, not used.
      data: {
        status: 'PUBLISHED',
        publishedAt: new Date('2020-01-01T00:00:00Z').toISOString(),
      },
      overrideAccess: true,
      depth: 0,
    })

    for (const tipId of [viaSql.tipId, viaPayload.tipId]) {
      const row = await one(
        sql,
        `SELECT clock_timestamp() - published_at < interval '30 seconds' AS fresh,
                public_at - published_at = interval '24 hours' AS day_later
           FROM "tips" WHERE id = $1`,
        [tipId],
      )
      assert.equal(row.fresh, true, `tip ${tipId} was stamped just now`)
      assert.equal(row.day_later, true, 'public_at defaults to a day later')
    }

    assert.ok(
      Date.parse(String(published.publishedAt)) > Date.parse('2026-01-01'),
    )
  })

  it('honours a back-dated time only in a disposable database that asks for it', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    const session = await connect()

    await session.query('BEGIN')
    await session.query(
      `SELECT set_config('sazejchytre.fixture_publication', 'backdate', true)`,
    )
    await session.query(
      `UPDATE "tips" SET status = 'PUBLISHED',
              published_at = clock_timestamp() - interval '3 days'
        WHERE id = $1`,
      [tipId],
    )
    await session.query('COMMIT')

    const row = await one(
      sql,
      `SELECT clock_timestamp() - published_at > interval '2 days' AS backdated
         FROM "tips" WHERE id = $1`,
      [tipId],
    )
    assert.equal(row.backdated, true)

    // The exception is keyed on the database, which only its owner can mark.
    await expectRefusal(
      sql.query(
        `COMMENT ON DATABASE ${String(
          (await one(sql, 'SELECT current_database() AS d')).d,
        )} IS 'sazejchytre:disposable:v1:forged'`,
      ),
      /must be owner of database/,
      '42501',
    )
  })

  it('refuses at and after the earliest start, and for an event no longer scheduled', async () => {
    const world = await makeWorld()
    const started = await makeEvent(world, '-1 second')

    const afterStart = await makeDraft(world, [world.eventIds[0]!, started])
    await expectRefusal(
      publish(sql, afterStart.tipId),
      /cannot be published at or after the start of its earliest event/,
    )

    for (const status of ['LIVE', 'FINISHED', 'POSTPONED', 'CANCELLED']) {
      const eventId = await makeEvent(world, '2 days', status)
      const { tipId } = await makeDraft(world, [eventId])

      await expectRefusal(
        publish(sql, tipId),
        /refers to an event that has started, finished, been postponed or cancelled/,
      )
      await expectApiRefusal(
        payload.update({
          collection: 'tips',
          id: String(tipId),
          data: { status: 'PUBLISHED' },
          overrideAccess: true,
          depth: 0,
        }),
        /alespoň jedna jeho událost už začala/,
      )
    }
  })

  it('refuses a draft whose claim is already decided', async () => {
    const world = await makeWorld()
    const decided = await makeDraft(world)
    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'WON' WHERE id = $1`,
      [decided.selectionIds[0]],
    )
    const withSettledAt = await makeDraft(world)
    await sql.query(`UPDATE "tips" SET settled_at = now() WHERE id = $1`, [
      withSettledAt.tipId,
    ])

    for (const { tipId } of [decided, withSettledAt]) {
      await expectRefusal(
        publish(sql, tipId),
        /cannot be published with a decided leg or settled_at already set/,
      )
    }

    await expectApiRefusal(
      payload.update({
        collection: 'tips',
        id: String(decided.tipId),
        data: { status: 'PUBLISHED' },
        overrideAccess: true,
        depth: 0,
      }),
      /již rozhodnutou sázkou/,
    )
  })

  it('refuses a transaction that locked before kick-off and commits after it', async () => {
    const world = await makeWorld()
    const eventId = await makeEvent(world, '2 seconds')
    const { tipId } = await makeDraft(world, [eventId])
    const session = await connect()

    await session.query('BEGIN')
    await publish(session, tipId)
    await delay(2_500)

    await expectRefusal(
      session.query('COMMIT'),
      /reached commit at or after the start of its earliest event/,
    )
    assert.equal(await tipStatus(tipId), 'DRAFT')
  })

  it('refuses a transaction opened after kick-off', async () => {
    const world = await makeWorld()
    const eventId = await makeEvent(world, '1 second')
    const { tipId } = await makeDraft(world, [eventId])
    await delay(1_500)
    const session = await connect()

    await session.query('BEGIN')
    await expectRefusal(
      publish(session, tipId),
      /cannot be published at or after the start of its earliest event/,
    )
    await session.query('ROLLBACK')
  })

  it('refuses a commit held past the tolerance without crossing kick-off', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    const session = await connect()

    await session.query('BEGIN')
    await publish(session, tipId)
    await delay(16_000)

    await expectRefusal(
      session.query('COMMIT'),
      /committed .* after its database publication time; the tolerance is 00:00:15/,
    )
    assert.equal(await tipStatus(tipId), 'DRAFT')
  })

  it('reads a concurrent reschedule under the event lock, leaving no window', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    const editor = await connect()
    const publisher = await connect()

    await editor.query('BEGIN')
    await editor.query(
      `UPDATE "sporting_events" SET starts_at = clock_timestamp() - interval '1 minute'
        WHERE id = $1`,
      [world.eventIds[0]],
    )

    const publishing = publish(publisher, tipId)
    publishing.catch(() => undefined)
    await waitUntilBlocked(await pidOf(publisher))
    await editor.query('COMMIT')

    await expectRefusal(
      publishing,
      /cannot be published at or after the start of its earliest event/,
    )
  })

  it('LIMITATION: a client can fire the commit check early with SET CONSTRAINTS', async () => {
    // Recorded, not endorsed. SET CONSTRAINTS ALL IMMEDIATE runs the deferred
    // deadline check at once; a session that then holds its transaction past
    // kick-off commits a publication the commit check never saw. The
    // statement-level check and the session timeouts are what remain; see
    // docs/DATABASE.md, "Deadline integrity".
    const world = await makeWorld()
    const eventId = await makeEvent(world, '2 seconds')
    const { tipId } = await makeDraft(world, [eventId])
    const session = await connect()

    await session.query('BEGIN')
    await publish(session, tipId)
    await session.query('SET CONSTRAINTS ALL IMMEDIATE')
    await delay(2_500)
    await session.query('COMMIT')

    assert.equal(
      await tipStatus(tipId),
      'PUBLISHED',
      'the early-fired check let a commit after kick-off through',
    )
  })
})

/* ========================================================================== */

describe('a void needs a corroborated reason and a record', () => {
  it('refuses a plain status change to VOIDED on every path', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    await publish(sql, tipId)
    await postpone(world.eventIds[0]!)

    await expectRefusal(
      sql.query(`UPDATE "tips" SET status = 'VOIDED' WHERE id = $1`, [tipId]),
      /voided only by a VOIDED audit event/,
    )

    await assert.rejects(
      payload.update({
        collection: 'tips',
        id: String(tipId),
        data: { status: 'VOIDED' },
        overrideAccess: false,
        depth: 0,
      }),
    )

    await expectApiRefusal(
      payload.update({
        collection: 'tips',
        id: String(tipId),
        data: { status: 'VOIDED' },
        overrideAccess: true,
        depth: 0,
      }),
      /neukončuje změnou stavu/,
    )

    assert.equal(await tipStatus(tipId), 'PUBLISHED')
  })

  it('refuses a void when a leg is decided won or lost, on every path', async () => {
    const world = await makeWorld(3)
    const [lostEvent, wonEvent, postponedEvent] = world.eventIds as [
      number,
      number,
      number,
    ]
    const withLost = await makeDraft(world, [lostEvent, postponedEvent])
    const withWon = await makeDraft(world, [wonEvent, postponedEvent])
    await publish(sql, withLost.tipId)
    await publish(sql, withWon.tipId)
    await postpone(postponedEvent)
    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'LOST' WHERE id = $1`,
      [withLost.selectionIds[0]],
    )
    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'WON' WHERE id = $1`,
      [withWon.selectionIds[0]],
    )

    for (const { tipId } of [withLost, withWon]) {
      await expectRefusal(
        voidTip(sql, tipId),
        /has 1 leg\(s\) decided won or lost and cannot be voided/,
      )

      await expectRefusal(
        payload.create({
          collection: 'tip-audit-events',
          data: {
            tip: tipId,
            type: 'VOIDED',
            reason: 'EVENT_POSTPONED',
            note: 'Pokus o zrušení tipu s rozhodnutou nohou.',
            // Ignored: the signed-in administrator is the author.
            actor: 'somebody else',
            occurredAt: new Date().toISOString(),
          },
          user: ADMIN,
          overrideAccess: true,
          depth: 0,
        }),
        /decided won or lost/,
      )

      await assert.rejects(
        payload.create({
          collection: 'tip-audit-events',
          data: {
            tip: tipId,
            type: 'VOIDED',
            reason: 'EVENT_POSTPONED',
            note: 'Pokus o zrušení bez přihlášení.',
            actor: 'anonymous',
            occurredAt: new Date().toISOString(),
          },
          overrideAccess: false,
          depth: 0,
        }),
      )

      assert.equal(await tipStatus(tipId), 'PUBLISHED')
    }
  })

  it('refuses a void a pending leg could still decide, or a reason nothing corroborates', async () => {
    const world = await makeWorld(2)
    const [postponedEvent, liveEvent] = world.eventIds as [number, number]
    const mixed = await makeDraft(world, [postponedEvent, liveEvent])
    const single = await makeDraft(world, [postponedEvent])
    await publish(sql, mixed.tipId)
    await publish(sql, single.tipId)
    await postpone(postponedEvent)

    await expectRefusal(
      voidTip(sql, mixed.tipId),
      /still has 1 leg\(s\) that can produce a result/,
    )
    await expectRefusal(
      voidTip(sql, single.tipId, 'EVENT_CANCELLED'),
      /void reason EVENT_CANCELLED is not corroborated/,
    )
    await expectRefusal(
      voidTip(sql, single.tipId, 'MARKET_VOIDED'),
      /void reason MARKET_VOIDED is not corroborated/,
    )
    await expectRefusal(
      voidTip(sql, single.tipId, 'EVENT_POSTPONED', 'krátce'),
      /note of at least 10 characters/,
    )

    assert.equal(await tipStatus(mixed.tipId), 'PUBLISHED')
    assert.equal(await tipStatus(single.tipId), 'PUBLISHED')
  })

  it('accepts a corroborated void with a record, leaves the figures unchanged and keeps the tip public', async () => {
    const world = await makeWorld(2)
    const [postponedEvent, voidLegEvent] = world.eventIds as [number, number]
    const viaSql = await makeDraft(world, [postponedEvent])
    const viaPayload = await makeDraft(world, [postponedEvent, voidLegEvent])
    await publish(sql, viaSql.tipId)
    await publish(sql, viaPayload.tipId)
    await postpone(postponedEvent)
    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'VOID' WHERE id = $1`,
      [viaPayload.selectionIds[1]],
    )

    const figuresBefore = trackRecord(await loadAllSettledTips({ payload }))

    const { rows } = await voidTip(sql, viaSql.tipId)
    const record = rows[0] as Row
    assert.equal(record.reason, 'EVENT_POSTPONED')
    assert.equal(record.database_role, 'sc_fixture_app')
    assert.match(String(record.transaction_id), /^\d+$/)
    assert.ok(record.recorded_at instanceof Date)

    const event = await payload.create({
      collection: 'tip-audit-events',
      data: {
        tip: viaPayload.tipId,
        type: 'VOIDED',
        reason: 'MARKET_VOIDED',
        note: 'Sázková kancelář trh zrušila, druhý zápas byl odložen.',
        // Ignored: the signed-in administrator is the author.
        actor: 'somebody else',
        occurredAt: new Date().toISOString(),
      },
      user: ADMIN,
      overrideAccess: true,
      depth: 0,
    })
    assert.equal(event.actor, ADMIN_NAME)
    assert.equal(Number(event.author), adminId)

    assert.equal(await tipStatus(viaSql.tipId), 'VOIDED')
    assert.equal(await tipStatus(viaPayload.tipId), 'VOIDED')

    assert.deepEqual(
      trackRecord(await loadAllSettledTips({ payload })),
      figuresBefore,
      'a void of an undecided tip changes no performance figure',
    )

    const archive = await loadPublicArchive({ payload })
    for (const tipId of [viaSql.tipId, viaPayload.tipId]) {
      const row = archive.find((tip) => Number(tip.id) === tipId)
      assert.equal(row?.status, 'VOIDED', `tip ${tipId} stays public`)
    }

    // The record is append-only like every audit event.
    await expectRefusal(
      sql.query(
        `UPDATE "tip_audit_events" SET reason = 'EVENT_CANCELLED' WHERE id = $1`,
        [record.id],
      ),
      /append-only/,
    )
    await expectRefusal(
      sql.query(`DELETE FROM "tip_audit_events" WHERE id = $1`, [record.id]),
      /append-only/,
    )
  })

  it('rolls the void and its record back together', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    await publish(sql, tipId)
    await postpone(world.eventIds[0]!)
    const session = await connect()

    await session.query('BEGIN')
    await voidTip(session, tipId)
    assert.equal(
      (
        await one(
          session,
          `SELECT status::text AS s FROM "tips" WHERE id = $1`,
          [tipId],
        )
      ).s,
      'VOIDED',
    )
    await session.query('ROLLBACK')

    assert.equal(await tipStatus(tipId), 'PUBLISHED')
    const events = await one(
      sql,
      `SELECT count(*)::int AS n FROM "tip_audit_events" WHERE tip_id = $1 AND type = 'VOIDED'`,
      [tipId],
    )
    assert.equal(events.n, 0)
  })
})

/* ========================================================================== */

/** Cancel a published tip the only way the database allows. */
const cancelTip = (
  client: pg.Client,
  tipId: number,
  reason = 'PUBLISHED_IN_ERROR',
  note = 'Tip byl publikován omylem, ještě před zápasem.',
) =>
  client.query(
    `INSERT INTO "tip_audit_events" (tip_id, type, occurred_at, actor, reason, note)
     VALUES ($1, 'CANCELLED', now(), 'sql-test', $2, $3) RETURNING *`,
    [tipId, reason, note],
  )

describe('a cancellation is a recorded act before kick-off, with its own count', () => {
  it('cancels a published tip before kick-off with a record, and keeps it public', async () => {
    const world = await makeWorld()
    const viaSql = await makeDraft(world)
    const viaPayload = await makeDraft(world)
    await publish(sql, viaSql.tipId)
    await publish(sql, viaPayload.tipId)

    const settledBefore = await loadAllSettledTips({ payload })
    const cancelledBefore = await loadCancelledTips({ payload })
    const before = trackRecord([...settledBefore, ...cancelledBefore])

    const { rows } = await cancelTip(sql, viaSql.tipId)
    assert.equal((rows[0] as Row).actor, 'db:sc_fixture_app')
    const event = await payload.create({
      collection: 'tip-audit-events',
      data: {
        tip: viaPayload.tipId,
        type: 'CANCELLED',
        reason: 'MATERIAL_INFORMATION_CHANGED',
        note: 'Změnila se sestava, tip už neplatí.',
        actor: 'ignored',
        occurredAt: new Date().toISOString(),
      },
      user: ADMIN,
      overrideAccess: true,
      depth: 0,
    })
    assert.equal(event.actor, ADMIN_NAME)
    assert.equal(await tipStatus(viaSql.tipId), 'CANCELLED')
    assert.equal(await tipStatus(viaPayload.tipId), 'CANCELLED')

    const after = trackRecord([
      ...(await loadAllSettledTips({ payload })),
      ...(await loadCancelledTips({ payload })),
    ])
    const { cancelled: cancelledAfter, ...figuresAfter } = after
    const { cancelled: cancelledBeforeCount, ...figuresBefore } = before
    assert.deepEqual(
      figuresAfter,
      figuresBefore,
      'every performance figure unchanged',
    )
    assert.equal(
      cancelledAfter,
      cancelledBeforeCount + 2,
      'its own count rises',
    )

    const archive = await loadPublicArchive({ payload })
    const row = archive.find((tip) => Number(tip.id) === viaPayload.tipId)
    assert.equal(row?.status, 'CANCELLED', 'still publicly reachable')
    assert.equal(row?.closure?.kind, 'CANCELLED')
    assert.equal(row?.closure?.reason, 'MATERIAL_INFORMATION_CHANGED')
    assert.match(String(row?.closure?.note), /sestava/)
  })

  it('refuses a cancellation without a record, and the illegal transitions', async () => {
    const world = await makeWorld()
    const published = await makeDraft(world)
    await publish(sql, published.tipId)

    await expectRefusal(
      sql.query(`UPDATE "tips" SET status = 'CANCELLED' WHERE id = $1`, [
        published.tipId,
      ]),
      /cancelled only by a CANCELLED audit event/,
    )
    await expectApiRefusal(
      payload.update({
        collection: 'tips',
        id: String(published.tipId),
        data: { status: 'CANCELLED' },
        overrideAccess: true,
        depth: 0,
      }),
      /neukončuje změnou stavu/,
    )

    // From a draft, a settled, a voided or a cancelled tip: never.
    const draft = await makeDraft(world)
    await expectRefusal(
      sql.query(`UPDATE "tips" SET status = 'CANCELLED' WHERE id = $1`, [
        draft.tipId,
      ]),
      /illegal tip status transition DRAFT -> CANCELLED/,
    )
    await expectRefusal(
      cancelTip(sql, draft.tipId),
      /is DRAFT and cannot be cancelled/,
    )

    const settled = await makeSettled(world)
    await expectRefusal(
      cancelTip(sql, settled.tipId),
      /is SETTLED and cannot be cancelled/,
    )

    const voided = await makeDraft(world, [world.eventIds[1]!])
    await publish(sql, voided.tipId)
    await postpone(world.eventIds[1]!)
    await voidTip(sql, voided.tipId)
    await expectRefusal(
      cancelTip(sql, voided.tipId),
      /is VOIDED and cannot be cancelled/,
    )

    await cancelTip(sql, published.tipId)
    for (const status of ['PUBLISHED', 'VOIDED', 'SETTLED']) {
      await expectRefusal(
        sql.query(
          `UPDATE "tips" SET status = $1, settled_at = now() WHERE id = $2`,
          [status, published.tipId],
        ),
        /is already CANCELLED and cannot change status again/,
      )
    }
    await expectRefusal(
      voidTip(sql, published.tipId),
      /is CANCELLED and cannot be voided/,
    )

    // A reason from the void set is not a cancellation reason.
    const other = await makeDraft(world)
    await publish(sql, other.tipId)
    await expectRefusal(
      cancelTip(sql, other.tipId, 'EVENT_POSTPONED'),
      /needs a cancellation reason/,
    )
  })

  it('refuses a cancellation once the earliest event can have started', async () => {
    const world = await makeWorld()
    const eventId = await makeEvent(world, '2 seconds')
    const { tipId } = await makeDraft(world, [eventId])
    await publish(sql, tipId)
    await delay(2_500)

    await expectRefusal(
      cancelTip(sql, tipId),
      /cannot be cancelled at or after the start of its earliest event/,
    )
    assert.equal(await tipStatus(tipId), 'PUBLISHED')
  })

  it('never reopens cancellation by rescheduling the kick-off later', async () => {
    const world = await makeWorld()
    const eventId = await makeEvent(world, '2 seconds')
    const { tipId } = await makeDraft(world, [eventId])
    await publish(sql, tipId)
    await delay(2_500)

    // The match is moved a week later: the snapshot start still decides.
    await sql.query(
      `UPDATE "sporting_events" SET starts_at = clock_timestamp() + interval '7 days' WHERE id = $1`,
      [eventId],
    )
    await expectRefusal(
      cancelTip(sql, tipId),
      /cannot be cancelled at or after the start of its earliest event/,
    )
  })

  it('never reopens cancellation once an event has been observed as started', async () => {
    const world = await makeWorld()
    const { tipId } = await makeDraft(world)
    await publish(sql, tipId)
    const eventId = world.eventIds[0]!

    // Recorded as live, then set back to scheduled: the observation stays.
    await sql.query(
      `UPDATE "sporting_events" SET status = 'LIVE' WHERE id = $1`,
      [eventId],
    )
    await sql.query(
      `UPDATE "sporting_events" SET status = 'SCHEDULED', start_observed_at = NULL WHERE id = $1`,
      [eventId],
    )
    const observed = await one(
      sql,
      `SELECT start_observed_at FROM "sporting_events" WHERE id = $1`,
      [eventId],
    )
    assert.ok(observed.start_observed_at, 'the observation is one-way')

    await expectRefusal(cancelTip(sql, tipId), /has been observed as started/)
  })

  it('refuses a cancellation committed after kick-off, and rolls back with its record', async () => {
    const world = await makeWorld()
    const eventId = await makeEvent(world, '3 seconds')
    const { tipId } = await makeDraft(world, [eventId])
    await publish(sql, tipId)
    const session = await connect()

    await session.query('BEGIN')
    await cancelTip(session, tipId)
    await delay(3_500)
    await expectRefusal(
      session.query('COMMIT'),
      /reached commit of its cancellation at or after the start/,
    )

    assert.equal(await tipStatus(tipId), 'PUBLISHED')
    const records = await one(
      sql,
      `SELECT count(*)::int AS n FROM "tip_audit_events" WHERE tip_id = $1 AND type = 'CANCELLED'`,
      [tipId],
    )
    assert.equal(records.n, 0, 'neither the change nor its record survives')
  })

  it('keeps the cancellation record append-only and takes no correction afterwards', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world)
    await publish(sql, tipId)
    await sql.query(
      `UPDATE "tip_selections" SET closing_odds = 1800 WHERE id = $1`,
      [selectionIds[0]],
    )
    const { rows } = await cancelTip(sql, tipId)
    const recordId = (rows[0] as Row).id

    await expectRefusal(
      sql.query(
        `UPDATE "tip_audit_events" SET note = 'Přepsaná poznámka.' WHERE id = $1`,
        [recordId],
      ),
      /append-only/,
    )
    await expectRefusal(
      sql.query(`DELETE FROM "tip_audit_events" WHERE id = $1`, [recordId]),
      /append-only/,
    )
    await expectRefusal(
      insertCorrection(sql, {
        tipId,
        selectionId: selectionIds[0]!,
        newOutcome: 'PENDING',
        newClosingOdds: 1900,
      }),
      /is CANCELLED and has no result to correct/,
    )
  })
})

/* ========================================================================== */

describe('the audit trail keeps what it refers to', () => {
  it('declares RESTRICT on every foreign key of the audit trail', async () => {
    const { rows } = await sql.query(
      `SELECT conname, confdeltype FROM pg_constraint
        WHERE conname IN ('tip_corrections_selection_id_tip_selections_id_fk',
                          'tip_corrections_tip_id_tips_id_fk',
                          'tip_corrections_author_id_users_id_fk',
                          'tip_audit_events_author_id_users_id_fk')
        ORDER BY conname`,
    )
    assert.deepEqual(
      rows.map((row) => [row.conname, row.confdeltype]),
      [
        ['tip_audit_events_author_id_users_id_fk', 'r'],
        ['tip_corrections_author_id_users_id_fk', 'r'],
        ['tip_corrections_selection_id_tip_selections_id_fk', 'r'],
        ['tip_corrections_tip_id_tips_id_fk', 'r'],
      ],
    )
  })

  it('refuses deleting an administrator the audit trail names, with the intended error', async () => {
    const world = await makeWorld()
    const { selectionId } = await makeSettled(world)
    const author = await createAdministrator(
      'Správce se záznamem',
      `author-${RUN}@example.test`,
    )
    await payload.create({
      collection: 'tip-corrections',
      data: {
        selection: selectionId,
        newOutcome: 'LOST',
        reason: 'Oficiální zápis utkání uvádí jiný výsledek.',
      } as never,
      user: author,
      overrideAccess: true,
      depth: 0,
    })

    await expectRefusal(
      sql.query(`DELETE FROM "users" WHERE id = $1`, [
        Number((author as { id: number }).id),
      ]),
      /delete on table "users" violates foreign key constraint "tip_corrections_author_id_users_id_fk"/,
      '23503',
    )
  })
})

/* ========================================================================== */

/** A settled two-leg accumulator: both legs WON, tip SETTLED. */
const makeSettledDouble = async (world: World) => {
  const { tipId, selectionIds } = await makeDraft(
    world,
    world.eventIds.slice(0, 2),
  )
  await publish(sql, tipId)
  await sql.query(
    `UPDATE "tip_selections" SET outcome = 'WON', closing_odds = 1850, settled_at = now()
      WHERE tip_id = $1`,
    [tipId],
  )
  await sql.query(
    `UPDATE "tips" SET status = 'SETTLED', settled_at = now() WHERE id = $1`,
    [tipId],
  )
  return { tipId, selectionIds: selectionIds as [number, number] }
}

describe('concurrent writers queue or are refused, never interleave', () => {
  it('a correcting transaction at REPEATABLE READ fails to serialise behind another', async () => {
    const world = await makeWorld()
    const { tipId, selectionId } = await makeSettled(world)
    const first = await connect()
    const second = await connect()

    await second.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
    await second.query('SELECT 1') // the snapshot predates the first correction
    await insertCorrection(first, { tipId, selectionId, newOutcome: 'LOST' })

    await expectRefusal(
      insertCorrection(second, { tipId, selectionId, newOutcome: 'VOID' }),
      /could not serialize/,
      '40001',
    )
    await second.query('ROLLBACK')

    const trail = await correctionsFor(selectionId)
    assert.deepEqual(
      trail.map((row) => [row.previous_outcome, row.new_outcome]),
      [['WON', 'LOST']],
    )
  })

  it('corrections of two legs in opposite order: one is refused cleanly, or both queue when the tip is locked first', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeSettledDouble(world)
    const [a, b] = selectionIds
    const one_ = await connect()
    const two = await connect()

    // Without the convention: leg rows are taken before the tip, so writers
    // of several legs in opposite order can deadlock. PostgreSQL detects it
    // and aborts one transaction; nothing is half applied.
    await one_.query('BEGIN')
    await two.query('BEGIN')
    await insertCorrection(one_, { tipId, selectionId: a, newOutcome: 'LOST' })
    const twoFirst = insertCorrection(two, {
      tipId,
      selectionId: b,
      newOutcome: 'LOST',
    })
    twoFirst.catch(() => undefined)
    await waitUntilBlocked(await pidOf(two))
    const oneSecond = insertCorrection(one_, {
      tipId,
      selectionId: b,
      newOutcome: 'VOID',
    })
    oneSecond.catch(() => undefined)

    // The victim keeps its locks until it rolls back, so it is found and
    // rolled back first; only then can the survivor finish.
    const tagged = (promise: Promise<unknown>, session: pg.Client) =>
      promise.then(
        () => ({ session, error: null as unknown }),
        (error: unknown) => ({ session, error }),
      )
    const firstSettled = await Promise.race([
      tagged(oneSecond, one_),
      tagged(twoFirst, two),
    ])
    assert.equal(
      pgErrorOf(firstSettled.error).code,
      '40P01',
      'the first to return is the deadlock victim',
    )
    await firstSettled.session.query('ROLLBACK')
    const survivor = firstSettled.session === one_ ? two : one_
    await (survivor === one_ ? oneSecond : twoFirst)
    await survivor.query('COMMIT')

    // Every recorded correction is applied and every applied change recorded.
    const legs = await sql.query(
      `SELECT s.id, s.outcome::text AS outcome,
              (SELECT c.new_outcome::text FROM "tip_corrections" c
                WHERE c.selection_id = s.id ORDER BY c.id DESC LIMIT 1) AS last
         FROM "tip_selections" s WHERE s.tip_id = $1 ORDER BY s.id`,
      [tipId],
    )
    for (const leg of legs.rows) {
      assert.equal(
        leg.outcome,
        leg.last ?? 'WON',
        `leg ${leg.id} matches its trail`,
      )
    }

    // With the convention, take the tip first: the second writer queues.
    const fresh = await makeSettledDouble(world)
    const [c, d] = fresh.selectionIds
    await one_.query('BEGIN')
    await one_.query(`SELECT 1 FROM "tips" WHERE id = $1 FOR NO KEY UPDATE`, [
      fresh.tipId,
    ])
    await insertCorrection(one_, {
      tipId: fresh.tipId,
      selectionId: c,
      newOutcome: 'LOST',
    })
    await two.query('BEGIN')
    const queued = (async () => {
      await two.query(`SELECT 1 FROM "tips" WHERE id = $1 FOR NO KEY UPDATE`, [
        fresh.tipId,
      ])
      await insertCorrection(two, {
        tipId: fresh.tipId,
        selectionId: d,
        newOutcome: 'LOST',
      })
      await insertCorrection(two, {
        tipId: fresh.tipId,
        selectionId: c,
        newOutcome: 'VOID',
      })
      await two.query('COMMIT')
    })()
    await waitUntilBlocked(await pidOf(two))
    await insertCorrection(one_, {
      tipId: fresh.tipId,
      selectionId: d,
      newOutcome: 'VOID',
    })
    await one_.query('COMMIT')
    await queued

    const chain = await sql.query(
      `SELECT selection_id, previous_outcome::text AS p, new_outcome::text AS n
         FROM "tip_corrections" WHERE tip_id = $1 ORDER BY id`,
      [fresh.tipId],
    )
    assert.deepEqual(
      chain.rows.map((row) => [Number(row.selection_id), row.p, row.n]),
      [
        [c, 'WON', 'LOST'],
        [d, 'WON', 'VOID'],
        [d, 'VOID', 'LOST'],
        [c, 'LOST', 'VOID'],
      ],
    )
  })

  it('a correction queues behind an ordinary settlement of the same tip', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(
      world,
      world.eventIds.slice(0, 2),
    )
    await publish(sql, tipId)
    await sql.query(
      `UPDATE "tip_selections" SET outcome = 'WON' WHERE id = $1`,
      [selectionIds[0]],
    )
    const settler = await connect()
    const corrector = await connect()

    await settler.query('BEGIN')
    await settler.query(
      `UPDATE "tip_selections" SET outcome = 'LOST' WHERE id = $1`,
      [selectionIds[1]],
    )
    const correcting = insertCorrection(corrector, {
      tipId,
      selectionId: selectionIds[0]!,
      newOutcome: 'VOID',
    })
    await waitUntilBlocked(await pidOf(corrector))
    await settler.query('COMMIT')
    await correcting

    assert.equal((await selectionRow(selectionIds[0]!)).outcome, 'VOID')
    assert.equal((await selectionRow(selectionIds[1]!)).outcome, 'LOST')
  })

  it('a correction waiting on a cancellation is refused once it commits', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world)
    await publish(sql, tipId)
    await sql.query(
      `UPDATE "tip_selections" SET closing_odds = 1700 WHERE id = $1`,
      [selectionIds[0]],
    )
    const canceller = await connect()
    const corrector = await connect()

    await canceller.query('BEGIN')
    await cancelTip(canceller, tipId)
    const correcting = insertCorrection(corrector, {
      tipId,
      selectionId: selectionIds[0]!,
      newOutcome: 'PENDING',
      newClosingOdds: 1750,
    })
    correcting.catch(() => undefined)
    await waitUntilBlocked(await pidOf(corrector))
    await canceller.query('COMMIT')

    await expectRefusal(correcting, /is CANCELLED and has no result to correct/)
  })

  it('deleting a draft waits for an edit of its leg, then is refused cleanly', async () => {
    const world = await makeWorld()
    const { tipId, selectionIds } = await makeDraft(world)
    const editor = await connect()
    const deleter = await connect()

    await editor.query('BEGIN')
    await editor.query(
      `UPDATE "tip_selections" SET odds_at_publication = 2000 WHERE id = $1`,
      [selectionIds[0]],
    )
    const deleting = deleter.query(`DELETE FROM "tips" WHERE id = $1`, [tipId])
    deleting.catch(() => undefined)
    await waitUntilBlocked(await pidOf(deleter))
    await editor.query('COMMIT')

    // A draft with a leg cannot be deleted from under it; the leg goes first.
    await assert.rejects(deleting, (error: unknown) => {
      assert.ok(['23502', '23503'].includes(String(pgErrorOf(error).code)))
      return true
    })
    assert.equal(await tipStatus(tipId), 'DRAFT')
    assert.equal(
      Number((await selectionRow(selectionIds[0]!)).tip_id),
      tipId,
      'the leg is intact and still on its tip',
    )
  })
})

describe('rollback removes a change and its record together', () => {
  it('a savepoint rolled back removes the correction and its change', async () => {
    const world = await makeWorld()
    const { tipId, selectionId } = await makeSettled(world)
    const session = await connect()

    await session.query('BEGIN')
    await session.query('SAVEPOINT before_correction')
    await insertCorrection(session, { tipId, selectionId, newOutcome: 'LOST' })
    await session.query('ROLLBACK TO SAVEPOINT before_correction')
    await session.query('COMMIT')

    assert.equal((await selectionRow(selectionId)).outcome, 'WON')
    assert.equal((await correctionsFor(selectionId)).length, 0)

    // Released into the transaction, then a later failure rolls back all.
    await session.query('BEGIN')
    await session.query('SAVEPOINT s')
    await insertCorrection(session, { tipId, selectionId, newOutcome: 'LOST' })
    await session.query('RELEASE SAVEPOINT s')
    await expectRefusal(
      session.query(`UPDATE "tips" SET stake_units = 9 WHERE id = $1`, [tipId]),
      /published and immutable/,
    )
    await session.query('ROLLBACK')

    assert.equal((await selectionRow(selectionId)).outcome, 'WON')
    assert.equal((await correctionsFor(selectionId)).length, 0)
  })

  it('a Payload transaction killed after a correction leaves neither behind', async () => {
    const world = await makeWorld()
    const { selectionId } = await makeSettled(world)
    const { createLocalReq, initTransaction, killTransaction } =
      await import('payload')
    const req = await createLocalReq({ user: ADMIN }, payload)

    await initTransaction(req)
    await payload.create({
      collection: 'tip-corrections',
      data: {
        selection: selectionId,
        newOutcome: 'LOST',
        reason: 'Oficiální zápis utkání uvádí jiný výsledek.',
      } as never,
      req,
      overrideAccess: true,
      depth: 0,
    })
    await killTransaction(req)

    assert.equal((await selectionRow(selectionId)).outcome, 'WON')
    assert.equal((await correctionsFor(selectionId)).length, 0)
  })
})

describe('the restricted runtime role cannot change the rules', () => {
  it('cannot disable, drop or replace a trigger, create objects, set the fixture marker or bypass triggers', async () => {
    const database = String(
      (await one(sql, 'SELECT current_database() AS d')).d,
    )

    for (const [statement, expected] of [
      [
        `ALTER TABLE "tips" DISABLE TRIGGER tips_immutable_after_publication`,
        /must be owner of table tips/,
      ],
      [
        `DROP TRIGGER tips_immutable_after_publication ON "tips"`,
        /must be owner of (table|relation) tips/,
      ],
      [
        `CREATE OR REPLACE FUNCTION tips_enforce_immutability() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql`,
        /must be owner of function tips_enforce_immutability|permission denied for schema public/,
      ],
      [
        `CREATE TABLE "sc023_probe" (id int)`,
        /permission denied for schema public/,
      ],
      [
        `COMMENT ON DATABASE ${database} IS 'sazejchytre:disposable:v1:${database}'`,
        /must be owner of database/,
      ],
      [
        `SET session_replication_role = replica`,
        /permission denied to set parameter "session_replication_role"/,
      ],
      [
        `TRUNCATE "tip_audit_events"`,
        /permission denied for table tip_audit_events/,
      ],
    ] as const) {
      await expectRefusal(sql.query(statement), expected, '42501')
    }
  })

  it('carries session timeouts as role defaults, which a session can override', async () => {
    const session = await connect()
    const version = Number(
      (await one(session, `SELECT current_setting('server_version_num') AS v`))
        .v,
    )
    const settings = await one(
      session,
      `SELECT current_setting('idle_in_transaction_session_timeout') AS idle,
              current_setting('statement_timeout') AS statement,
              current_setting('transaction_timeout', true) AS tx`,
    )

    // Applied from the role's own configuration, as docs/DATABASE.md sets it.
    assert.notEqual(
      settings.idle,
      '0',
      'idle_in_transaction_session_timeout is set on the role',
    )
    assert.notEqual(
      settings.statement,
      '0',
      'statement_timeout is set on the role',
    )

    if (version >= 170000) {
      assert.notEqual(
        settings.tx ?? '0',
        '0',
        'transaction_timeout is set on the role',
      )
    } else {
      // PostgreSQL 16 has no transaction timeout at all.
      assert.equal(settings.tx, null)
    }

    // An operational safeguard, not a security control: a session may lift it.
    await session.query(`SET idle_in_transaction_session_timeout = 0`)
    assert.equal(
      (
        await one(
          session,
          `SELECT current_setting('idle_in_transaction_session_timeout') AS v`,
        )
      ).v,
      '0',
    )

    // And it is really applied: a short limit ends an idle transaction.
    await session.query(`SET idle_in_transaction_session_timeout = '1s'`)
    await session.query('BEGIN')
    await session.query('SELECT 1')
    await delay(1_800)
    await assert.rejects(session.query('SELECT 1'))
  })
})

/* ========================================================================== */

describe('every protection is installed and active', () => {
  it('lists the new triggers alongside the original ones, all enabled', async () => {
    assert.ok(guard)
    const triggers = await readProtectedTriggers(guard)
    const names = new Set(triggers.map((row) => row.name))

    for (const name of [
      'tips_immutable_after_publication',
      'tips_no_delete_after_publication',
      'tips_insert_as_draft',
      'tips_no_truncate',
      'tip_selections_immutable_after_publication',
      'tip_selections_no_insert_after_publication',
      'tip_selections_no_delete_after_publication',
      'tip_selections_no_truncate',
      'tip_audit_events_no_update',
      'tip_audit_events_no_delete',
      'tip_audit_events_no_truncate',
      'tip_corrections_prepare',
      'tip_corrections_apply',
      'tip_corrections_no_update',
      'tip_corrections_no_delete',
      'tip_corrections_no_truncate',
      'sporting_events_guard_published_dependency',
      'competitions_guard_published_dependency',
      'sports_guard_published_dependency',
      'tips_closure_requires_record',
      'tips_publication_deadline_at_commit',
      'tips_cancellation_deadline_at_commit',
      'sporting_events_observe_start',
      'tip_corrections_refuse_cancelled',
      'tip_audit_events_prepare',
      'tip_audit_events_apply_closure',
      'credit_notes_total_within_invoice',
    ]) {
      assert.ok(names.has(name), `missing trigger ${name}`)
    }

    // The original triggers now run the replaced functions.
    const bound = await sql.query(
      `SELECT t.tgname, p.proname
         FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgname IN ('tips_immutable_after_publication',
                           'tip_selections_immutable_after_publication')
        ORDER BY t.tgname`,
    )
    assert.deepEqual(
      bound.rows.map((row) => [row.tgname, row.proname]),
      [
        [
          'tip_selections_immutable_after_publication',
          'tip_selections_enforce_immutability',
        ],
        ['tips_immutable_after_publication', 'tips_enforce_immutability'],
      ],
    )
  })
})
