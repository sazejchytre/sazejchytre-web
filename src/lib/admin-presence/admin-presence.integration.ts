/**
 * Owner-run checks for administrator presence, on an EXCLUSIVELY assigned,
 * migrated fixture database. Not part of `pnpm test:db` (the glob is
 * `*.db-test.ts`): every scenario here needs the migration owner, and some of
 * them make the database unusable for other suites while they run.
 *
 *   DATABASE_URL           the application login on the fixture database
 *   DISPOSABLE_OWNER_URL   the migration owner's login on the same database
 *
 *   node --env-file=.env --no-deprecation --import tsx --test \
 *     src/lib/admin-presence/admin-presence.integration.ts
 *
 * Covered here:
 *   - zero writes: the DB suite refuses before writing anything when the
 *     target is unmarked, is the privileged owner login, or is not loopback;
 *   - zero writes when the ORIGINAL environment is production, for the suite
 *     run directly and through the shared runner
 *     (`src/scripts/test-disposable-database.ts`), and when it is any other
 *     value than unset, "test" or "development" for the suite run directly;
 *   - an error raised by PostgreSQL at COMMIT (a deferred constraint
 *     trigger, which needs the owner to create) is reported as a rolled-back
 *     command, never as a success;
 *   - an empty restore: the administrator tables replaced underneath a
 *     running check (renamed away → schema-missing), and bindings missing
 *     after a restore (→ absent);
 *   - a restore of rows with corrupted credentials, then server-side
 *     recovery.
 *
 * Every change is undone in `finally`, and the disposable marker is
 * restored, so the database is left as it was found.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'

import pg from 'pg'

import {
  disposableTarget,
  openDisposableDatabase,
} from '../testing/disposable-database.ts'

import {
  ABSENCE_WINDOW_MS,
  BINDING_KEY_PREFIX,
  PRESENCE_SQL,
} from './policy.ts'
import { createDatabaseProbe } from './runtime.ts'
import { assertTestEnvironment } from './test-environment.ts'
import { createAdministratorWatch, type RefusalEvent } from './watch.ts'

// The original environment first, then both targets, and only then the
// normalised NODE_ENV (`test-environment.ts`).
assertTestEnvironment(process.env.NODE_ENV)
const app = disposableTarget(process.env.DATABASE_URL)
const owner = disposableTarget(process.env.DISPOSABLE_OWNER_URL)
Object.assign(process.env, { NODE_ENV: 'test' })
assert.equal(owner.host, app.host)
assert.equal(owner.pathname, app.pathname)
const database = app.pathname.slice(1)
const MARKER = `sazejchytre:disposable:v1:${database}`
const DOMAIN = 'sc019-owner.example.test'

/** Rows the DB suite could write. Compared before and after a refused run. */
const footprint = async (client: pg.Client) =>
  (
    await client.query(`
      SELECT (SELECT count(*) FROM "users")::int AS users,
             (SELECT coalesce(max("id"), 0) FROM "users")::int AS users_max,
             (SELECT count(*) FROM "payload_kv")::int AS kv,
             (SELECT coalesce(max("id"), 0) FROM "payload_kv")::int AS kv_max,
             (SELECT count(*) FROM "users_sessions")::int AS sessions`)
  ).rows[0]

const { NODE_TEST_CONTEXT: _testContext, ...childEnv } = process.env

/** Run the DB suite in a child process and return its exit code. */
const runSuite = async (
  databaseUrl: string,
  env: Record<string, string> = {},
  entry: 'direct' | 'shared-runner' = 'direct',
): Promise<number> => {
  const child = spawn(
    process.execPath,
    entry === 'direct'
      ? [
          '--no-deprecation',
          '--import',
          'tsx',
          '--test',
          '--test-force-exit',
          'src/lib/admin-presence/admin-presence.db-test.ts',
        ]
      : [
          '--no-deprecation',
          '--import',
          'tsx',
          'src/scripts/test-disposable-database.ts',
        ],
    {
      // Without NODE_TEST_CONTEXT, which would make the child report to this
      // runner as a subtest instead of running the suite on its own.
      env: { ...childEnv, DATABASE_URL: databaseUrl, ...env },
      stdio: ['ignore', 'ignore', 'ignore'],
    },
  )
  const [code] = (await once(child, 'exit')) as [number | null]

  return code ?? 1
}

const usable = async (client: pg.Client) =>
  Number((await client.query(PRESENCE_SQL)).rows[0]?.usable)

const watchUntil = async (change: () => Promise<void>) => {
  const { probe, close } = createDatabaseProbe(app.href)
  let event: RefusalEvent | undefined
  const refused = new Promise<void>((resolve) => {
    const watch = createAdministratorWatch({
      probe,
      refuse: (e) => {
        event = e
        resolve()
      },
    })
    void watch.start().then((ok) => assert.equal(ok, true))
  })
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  const changedAt = Date.now()
  await change()
  await Promise.race([
    refused,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('no refusal in time')), 20_000),
    ),
  ])
  await close()

  return { event: event as RefusalEvent, elapsed: Date.now() - changedAt }
}

test('zero writes when the target is unmarked, privileged or not loopback', async () => {
  const guard = await openDisposableDatabase(app.href)
  const admin = new pg.Client({ connectionString: owner.href })
  await admin.connect()
  try {
    const before = await footprint(admin)

    await admin.query(`COMMENT ON DATABASE "${database}" IS NULL`)
    try {
      assert.notEqual(await runSuite(app.href), 0, 'unmarked target')
    } finally {
      await admin.query(`COMMENT ON DATABASE "${database}" IS '${MARKER}'`)
    }
    assert.deepEqual(await footprint(admin), before, 'unmarked: no writes')

    assert.notEqual(await runSuite(owner.href), 0, 'privileged login')
    assert.deepEqual(await footprint(admin), before, 'privileged: no writes')

    const localhost = new URL(app.href)
    localhost.hostname = 'localhost'
    assert.notEqual(await runSuite(localhost.href), 0, 'non-loopback form')
    assert.deepEqual(await footprint(admin), before, 'not loopback: no writes')
  } finally {
    await admin.end()
    await guard.end()
  }
})

test('zero writes when the original environment is production or unknown, directly and through the shared runner', async () => {
  const guard = await openDisposableDatabase(app.href)
  const admin = new pg.Client({ connectionString: owner.href })
  await admin.connect()
  try {
    const before = await footprint(admin)
    // Production on both paths. An unknown value is refused by this suite
    // itself; the shared runner refuses only production (SC-022's guard), so
    // with another value it would start the other suites as well.
    for (const [NODE_ENV, entries] of [
      ['production', ['direct', 'shared-runner']],
      ['staging', ['direct']],
    ] as const) {
      for (const entry of entries) {
        assert.notEqual(
          await runSuite(app.href, { NODE_ENV }, entry),
          0,
          `${NODE_ENV}, ${entry}`,
        )
        assert.deepEqual(
          await footprint(admin),
          before,
          `${NODE_ENV}, ${entry}: no writes`,
        )
      }
    }
  } finally {
    await admin.end()
    await guard.end()
  }
})

test('an error raised at COMMIT is reported as a rolled-back command, never as success', async () => {
  const guard = await openDisposableDatabase(app.href)
  const admin = new pg.Client({ connectionString: owner.href })
  await admin.connect()
  const { getPayload } = await import('payload')
  const { sql } = await import('@payloadcms/db-postgres/drizzle')
  const { default: config } = await import('../../payload.config.ts')
  const commands = await import('./commands.ts')
  const payload = await getPayload({ config })
  const address = `commit@${DOMAIN}`
  const password = 'sc019-owner-commit-drill-password'
  try {
    const existing = await admin.query(
      `SELECT 1 FROM "users" WHERE "email" = $1`,
      [address],
    )
    if (!existing.rowCount) {
      await commands.initAdministrator(payload, {
        email: address,
        name: 'Commit drill',
        password,
      })
    }
    // Raises at COMMIT, and only for a transaction that asked for it.
    await admin.query(`
      CREATE FUNCTION "sc019_fail_at_commit"() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF current_setting('sazejchytre.fail_at_commit', true) = 'on' THEN
          RAISE EXCEPTION 'sc019: refused at commit';
        END IF;
        RETURN NEW;
      END $f$`)
    await admin.query(`
      CREATE CONSTRAINT TRIGGER "sc019_fail_at_commit"
        AFTER INSERT OR UPDATE ON "payload_kv"
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION "sc019_fail_at_commit"()`)

    const before = await footprint(admin)
    const credential = async () =>
      (
        await admin.query(
          `SELECT "salt", "hash" FROM "users" WHERE "email" = $1`,
          [address],
        )
      ).rows[0]
    const stored = await credential()
    for (const command of ['recover', 'verify'] as const) {
      const checkpoint = async (
        step: string,
        tx?: { execute: (query: unknown) => Promise<unknown> },
      ) => {
        if (step === 'before-commit' && tx) {
          await tx.execute(
            sql`SELECT set_config('sazejchytre.fail_at_commit', 'on', true)`,
          )
        }
      }
      await assert.rejects(
        command === 'recover'
          ? commands.recoverAdministrator(payload, {
              email: address,
              password: `${password}-new`,
              checkpoint,
            })
          : commands.verifyAdministrator(payload, {
              email: address,
              password,
              checkpoint,
            }),
        (error) =>
          error instanceof commands.CommandRefusal &&
          error.exitCode === 1 &&
          /rolled the transaction back at commit/.test(error.message),
        command,
      )
      assert.deepEqual(await footprint(admin), before, command)
      assert.deepEqual(await credential(), stored, command)
    }
  } finally {
    await admin
      .query(`DROP TRIGGER IF EXISTS "sc019_fail_at_commit" ON "payload_kv"`)
      .catch(() => undefined)
    await admin
      .query(`DROP FUNCTION IF EXISTS "sc019_fail_at_commit"()`)
      .catch(() => undefined)
    await admin.query(
      `DELETE FROM "payload_kv" WHERE "key" IN (
         SELECT $1 || u."id"::text FROM "users" u WHERE u."email" LIKE $2)`,
      [BINDING_KEY_PREFIX, `%@${DOMAIN}`],
    )
    await admin.query(`DELETE FROM "users" WHERE "email" LIKE $1`, [
      `%@${DOMAIN}`,
    ])
    await admin.end()
    await guard.end()
  }
})

test('an empty restore underneath a running check is refused within the window', async () => {
  const guard = await openDisposableDatabase(app.href)
  const admin = new pg.Client({ connectionString: owner.href })
  await admin.connect()
  const { getPayload } = await import('payload')
  const { default: config } = await import('../../payload.config.ts')
  const commands = await import('./commands.ts')
  const payload = await getPayload({ config })
  const ownerEmail = `restore@${DOMAIN}`
  try {
    if ((await usable(admin)) === 0) {
      const existing = await admin.query(
        `SELECT 1 FROM "users" WHERE "email" = $1`,
        [ownerEmail],
      )
      const args = {
        email: ownerEmail,
        name: 'Restore drill',
        password: 'sc019-owner-restore-drill-password',
      }
      if (existing.rowCount) await commands.recoverAdministrator(payload, args)
      else await commands.initAdministrator(payload, args)
    }
    assert.ok((await usable(admin)) >= 1)

    // 1. The administrator table is gone (renamed away), as if an empty
    //    dump had been restored over the schema.
    const gone = await watchUntil(() =>
      admin
        .query(`ALTER TABLE "users" RENAME TO "users_sc019_moved"`)
        .then(() => undefined),
    )
    await admin.query(`ALTER TABLE "users_sc019_moved" RENAME TO "users"`)
    assert.equal(gone.event.reason, 'schema-missing')
    assert.ok(gone.elapsed <= ABSENCE_WINDOW_MS, `${gone.elapsed} ms`)

    // 2. A restore that brought the accounts back without their bindings.
    const saved = await admin.query(
      `SELECT "key", "data" FROM "payload_kv" WHERE "key" LIKE $1`,
      [`${BINDING_KEY_PREFIX}%`],
    )
    try {
      const unbound = await watchUntil(() =>
        admin
          .query(`DELETE FROM "payload_kv" WHERE "key" LIKE $1`, [
            `${BINDING_KEY_PREFIX}%`,
          ])
          .then(() => undefined),
      )
      assert.equal(unbound.event.reason, 'absent')
      assert.ok(unbound.elapsed <= ABSENCE_WINDOW_MS, `${unbound.elapsed} ms`)
    } finally {
      for (const row of saved.rows) {
        await admin.query(
          `INSERT INTO "payload_kv" ("key", "data") VALUES ($1, $2)
           ON CONFLICT ("key") DO UPDATE SET "data" = EXCLUDED."data"`,
          [row.key, row.data],
        )
      }
    }
    assert.ok((await usable(admin)) >= 1)

    // 3. A restore of the owner's row with a corrupted credential, then
    //    server-side recovery.
    const [row] = (
      await admin.query(
        `SELECT "id", "salt", "hash" FROM "users" WHERE "email" = $1`,
        [ownerEmail],
      )
    ).rows
    const others = await usable(admin)
    await admin.query(
      `UPDATE "users" SET "hash" = repeat('0', length("hash")) WHERE "id" = $1`,
      [row.id],
    )
    assert.equal(await usable(admin), others - 1)
    await commands.recoverAdministrator(payload, {
      email: ownerEmail,
      password: 'sc019-owner-restore-drill-password',
    })
    assert.equal(await usable(admin), others)
  } finally {
    await admin
      .query(`ALTER TABLE IF EXISTS "users_sc019_moved" RENAME TO "users"`)
      .catch(() => undefined)
    // Leave no usable administrator behind: the DB suite asserts on the
    // global count.
    await admin.query(
      `DELETE FROM "payload_kv" WHERE "key" IN (
         SELECT $1 || u."id"::text FROM "users" u WHERE u."email" LIKE $2)`,
      [BINDING_KEY_PREFIX, `%@${DOMAIN}`],
    )
    await admin.query(`DELETE FROM "users" WHERE "email" LIKE $1`, [
      `%@${DOMAIN}`,
    ])
    await admin.end()
    await guard.end()
  }
})
