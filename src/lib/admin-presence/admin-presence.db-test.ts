/**
 * Administrator presence against a real Postgres, with the PRODUCTION rules.
 *
 * DATABASE SAFETY (SC-022). The target is verified and held with
 * `openDisposableDatabase` before anything else runs: a marked `sc_fixture_`
 * database on loopback, used through the restricted application role. Every
 * write below goes to that same URL. The suite never creates, drops, renames
 * or truncates anything; scenarios that need the migration owner (an empty
 * restore, a missing table, an unmarked target) live in
 * `admin-presence.integration.ts`, run by hand.
 *
 * SHARED RUNS. `pnpm test:db` runs every suite at the same time against the
 * same database. This suite touches only accounts whose email ends in
 * `@sc019.example.test`, and the presence count it asserts on is global, so
 * it relies on no other suite binding an administrator credential (none
 * signs in to Payload). One permanent, unbound "anchor" account is inserted
 * with a far-future creation date, so a suite that borrows "the newest
 * administrator" for a foreign key (the billing checks do) borrows the anchor
 * and never an account this suite later removes.
 *
 * POLICY. The original NODE_ENV is checked first (production and unknown
 * values are refused), the target is verified, and only then is NODE_ENV set
 * to "test", before any application module loads, so the hooks apply the
 * rules for everything that is not explicit development.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'

import { sql } from '@payloadcms/db-postgres/drizzle'
import pg from 'pg'

import { openDisposableDatabase } from '../testing/disposable-database.ts'

import {
  ABSENCE_WINDOW_MS,
  BINDING_KEY_PREFIX,
  PRESENCE_SQL,
  PROBE_DEADLINE_MS,
  STALE_LIMIT_MS,
} from './policy.ts'
import { assertTestEnvironment } from './test-environment.ts'
import { createAdministratorWatch, type RefusalEvent } from './watch.ts'

// Order matters (`test-environment.ts`): the original environment is checked
// and the target verified before NODE_ENV is normalised, and before any write.
assertTestEnvironment(process.env.NODE_ENV)
const url = process.env.DATABASE_URL
const guard = await openDisposableDatabase(url)
const target = url as string
Object.assign(process.env, { NODE_ENV: 'test' })

const { getPayload } = await import('payload')
const { default: config } = await import('../../payload.config.ts')
const { bootstrapContext } = await import('./bootstrap.ts')
const { createDatabaseProbe } = await import('./runtime.ts')
const commands = await import('./commands.ts')

type Payload = Awaited<ReturnType<typeof getPayload>>
let payload: Payload

const RUN = randomBytes(3).toString('hex')
const DOMAIN = 'sc019.example.test'
const ANCHOR = `sc019-anchor@${DOMAIN}`
const email = (label: string) => `sc019-${RUN}-${label}@${DOMAIN}`
const PASSWORD = `sc019-${RUN}-first-local-password`
const SECOND = `sc019-${RUN}-second-local-password`

const direct = new pg.Client({ connectionString: target })
await direct.connect()

const rows = async <T = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> => (await direct.query(text, params)).rows as T[]

const usableCount = async (): Promise<number> =>
  Number((await rows<{ usable: number }>(PRESENCE_SQL))[0]?.usable)

const idOf = async (address: string): Promise<number | undefined> => {
  const [row] = await rows<{ id: number }>(
    `SELECT "id" FROM "users" WHERE "email" = $1`,
    [address],
  )

  return row?.id
}

/** Everything that must not change when a command is interrupted. */
const snapshot = async () => ({
  users: await rows(
    `SELECT "id", "email", "salt", "hash", "lock_until", "login_attempts"
       FROM "users" WHERE "email" LIKE $1 ORDER BY "id"`,
    [`%${DOMAIN}`],
  ),
  bindings: await rows(
    `SELECT "key", "data"->>'digest' AS "digest" FROM "payload_kv"
      WHERE "key" LIKE $1 ORDER BY "key"`,
    [`${BINDING_KEY_PREFIX}%`],
  ),
  sessions: await rows(
    `SELECT s."id" FROM "users_sessions" s JOIN "users" u ON u."id" = s."_parent_id"
      WHERE u."email" LIKE $1 ORDER BY s."id"`,
    [`%${DOMAIN}`],
  ),
})

/** Remove this suite's accounts and their bindings (never the anchor). */
const removeOwnAccounts = async () => {
  await direct.query(
    `DELETE FROM "payload_kv" WHERE "key" IN (
       SELECT $1 || u."id"::text FROM "users" u WHERE u."email" LIKE $2 AND u."email" <> $3)`,
    [BINDING_KEY_PREFIX, `%${DOMAIN}`, ANCHOR],
  )
  await direct.query(
    `DELETE FROM "users" WHERE "email" LIKE $1 AND "email" <> $2`,
    [`%${DOMAIN}`, ANCHOR],
  )
}

const statusOf = (error: unknown): number | undefined =>
  (error as { status?: number }).status

const asAdministrator = (doc: { id: number | string }) =>
  ({ ...doc, collection: 'users' }) as never

const interrupt = (at: string) => (step: string) => {
  if (step === at) throw new Error(`interrupted at ${step}`)
}

const openProbes: { close: () => Promise<void> }[] = []
const newProbe = (connectionString = target) => {
  const probe = createDatabaseProbe(connectionString)
  openProbes.push(probe)

  return probe
}
const probeOnce = (connectionString = target) =>
  newProbe(connectionString).probe(new AbortController().signal)

before(async () => {
  await direct.query(
    `INSERT INTO "users" ("name", "email", "created_at", "updated_at")
     VALUES ('SC-019 anchor (no credential)', $1, '2999-01-01', now())
     ON CONFLICT ("email") DO NOTHING`,
    [ANCHOR],
  )
  await removeOwnAccounts()
  // The presence count is global. Another usable administrator in this
  // database would make every "absent" assertion below meaningless, so say
  // so plainly instead of failing thirty tests.
  const others = await usableCount()
  assert.equal(
    others,
    0,
    `This suite needs a fixture database with no usable administrator outside ${DOMAIN}; found ${others}. Use a fresh fixture database, or remove them.`,
  )
  payload = await getPayload({ config })
})

after(async () => {
  try {
    await removeOwnAccounts()
    for (const probe of openProbes) await probe.close()
  } finally {
    await direct.end()
    await guard.end()
  }
})

/* -------------------------------------------------------------------------- */

describe('fresh install', () => {
  it('no usable administrator: the probe reports absent and boot refuses', async () => {
    assert.equal(await usableCount(), 0)
    assert.deepEqual(await probeOnce(), { kind: 'absent' })

    const refusals: RefusalEvent[] = []
    const watch = createAdministratorWatch({
      probe: newProbe().probe,
      refuse: (event) => refusals.push(event),
    })
    assert.equal(await watch.start(), false)
    assert.equal(refusals[0]?.phase, 'boot')
    assert.equal(refusals[0]?.reason, 'absent')
  })

  it('anonymous, override-without-user and forged-context creates are refused', async () => {
    const attempts = [
      { overrideAccess: false },
      { overrideAccess: true },
      {
        overrideAccess: true,
        context: { 'sazejchytre.admin-bootstrap': true, adminBootstrap: true },
      },
    ]
    for (const [index, options] of attempts.entries()) {
      await assert.rejects(
        payload.create({
          collection: 'users',
          data: {
            email: email(`anon-${index}`),
            name: 'x',
            password: PASSWORD,
          },
          ...options,
        }),
        (error) => statusOf(error) === 403,
      )
    }
    assert.equal(await idOf(email('anon-0')), undefined)
    assert.equal(await usableCount(), 0)
  })

  it('empty and incomplete records are not usable administrators', async () => {
    const insert = (
      address: string,
      salt: string | null,
      hash: string | null,
    ) =>
      direct.query(
        `INSERT INTO "users" ("name", "email", "salt", "hash") VALUES ('x', $1, $2, $3)`,
        [address, salt, hash],
      )
    const invalidEmail = `sc019-${RUN}-not-an-email.${DOMAIN}`
    await insert(email('no-hash'), 'a'.repeat(64), null)
    await insert(email('empty-salt'), '', 'b'.repeat(64))
    await insert(invalidEmail, 'a'.repeat(64), 'b'.repeat(64))
    await insert(email('garbage'), 'x', 'not-a-pbkdf2-hash')
    // A binding row that does not match the stored credential.
    await insert(email('forged-binding'), 'c'.repeat(64), 'd'.repeat(64))
    const forged = await idOf(email('forged-binding'))
    await direct.query(
      `INSERT INTO "payload_kv" ("key", "data") VALUES ($1, '{"digest":"0000"}')`,
      [`${BINDING_KEY_PREFIX}${forged}`],
    )

    assert.equal(await usableCount(), 0)
    assert.deepEqual(await probeOnce(), { kind: 'absent' })

    const status = await commands.administratorStatus(payload)
    assert.equal(status.usable, 0)
    const states = new Map(status.accounts.map((a) => [a.id, a.state]))
    assert.equal(states.get(forged as number), 'stale')
    assert.equal(
      states.get((await idOf(email('no-hash'))) as number),
      'no-credential',
    )
    assert.equal(
      states.get((await idOf(email('garbage'))) as number),
      'unbound',
    )
    assert.equal(
      states.get((await idOf(invalidEmail)) as number),
      'no-credential',
    )
    assert.equal(
      states.get((await idOf(email('empty-salt'))) as number),
      'no-credential',
    )
  })
})

describe('private initialization', () => {
  it('an interruption at any step leaves nothing behind, and a re-run succeeds', async () => {
    const before = await snapshot()
    for (const step of ['locked', 'created', 'before-commit']) {
      await assert.rejects(
        commands.initAdministrator(payload, {
          email: email('owner'),
          name: 'Owner',
          password: PASSWORD,
          checkpoint: interrupt(step),
        }),
        new RegExp(`interrupted at ${step}`),
      )
      assert.deepEqual(
        await snapshot(),
        before,
        `after interruption at ${step}`,
      )
      assert.equal(await usableCount(), 0)
    }

    const result = await commands.initAdministrator(payload, {
      email: email('owner'),
      name: 'Owner',
      password: PASSWORD,
    })
    assert.equal(result.usableAdministrators, 1)
    assert.equal(await usableCount(), 1)
    assert.equal((await probeOnce()).kind, 'present')
  })

  it('the verification sign-in leaves no session behind', async () => {
    const id = await idOf(email('owner'))
    assert.deepEqual(
      await rows(`SELECT "id" FROM "users_sessions" WHERE "_parent_id" = $1`, [
        id,
      ]),
      [],
    )
  })

  it('a second initialization is refused while a usable administrator exists', async () => {
    await assert.rejects(
      commands.initAdministrator(payload, {
        email: email('second-init'),
        name: 'Second',
        password: PASSWORD,
      }),
      (error) =>
        error instanceof commands.CommandRefusal && error.exitCode === 2,
    )
    assert.equal(await idOf(email('second-init')), undefined)
  })

  it('the Local API bootstrap path is refused as well while one exists', async () => {
    await assert.rejects(
      payload.create({
        collection: 'users',
        data: { email: email('bootstrap-2'), name: 'x', password: PASSWORD },
        overrideAccess: true,
        context: bootstrapContext(),
      }),
      (error) => statusOf(error) === 409,
    )
  })

  it('two concurrent initializations on an empty table create exactly one', async () => {
    await removeOwnAccounts()
    assert.equal(await usableCount(), 0)

    const results = await Promise.allSettled(
      ['race-a', 'race-b'].map((label) =>
        commands.initAdministrator(payload, {
          email: email(label),
          name: label,
          password: PASSWORD,
        }),
      ),
    )
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
    assert.equal(await usableCount(), 1)
  })

  it('initialization does not reuse an existing unusable account; recovery does', async () => {
    await removeOwnAccounts()
    await direct.query(
      `INSERT INTO "users" ("name", "email", "salt", "hash") VALUES ('Half', $1, NULL, NULL)`,
      [email('half')],
    )
    await assert.rejects(
      commands.initAdministrator(payload, {
        email: email('half'),
        name: 'Half',
        password: PASSWORD,
      }),
      /Use "recover"/,
    )
    const result = await commands.recoverAdministrator(payload, {
      email: email('half'),
      password: PASSWORD,
    })
    assert.equal(result.usableAdministrators, 1)
  })

  it('a real process killed before commit leaves nothing behind', async () => {
    await removeOwnAccounts()
    const before = await snapshot()
    await killChildAt('init', 'before-commit', email('killed'))
    assert.deepEqual(await snapshot(), before)
    assert.equal(await usableCount(), 0)

    await commands.initAdministrator(payload, {
      email: email('owner'),
      name: 'Owner',
      password: PASSWORD,
    })
    assert.equal(await usableCount(), 1)
  })
})

describe('credentials of an existing administrator', () => {
  let owner: number

  before(async () => {
    owner = (await idOf(email('owner'))) as number
    assert.ok(owner)
  })

  it('a sign-in works and keeps the account usable', async () => {
    const login = await payload.login({
      collection: 'users',
      data: { email: email('owner'), password: PASSWORD },
    })
    assert.equal(Number(login.user?.id), owner)
    assert.equal(await usableCount(), 1)
  })

  it('corrupted credentials restored from a backup stop counting', async () => {
    await direct.query(`UPDATE "users" SET "hash" = $1 WHERE "id" = $2`, [
      'e'.repeat(1024),
      owner,
    ])
    assert.equal(await usableCount(), 0)
    assert.deepEqual(await probeOnce(), { kind: 'absent' })

    await assert.rejects(
      commands.verifyAdministrator(payload, {
        email: email('owner'),
        password: PASSWORD,
      }),
      /does not match/,
    )
    assert.equal(await usableCount(), 0)
  })

  it('an interrupted recovery changes nothing, at every step', async () => {
    const before = await snapshot()
    for (const step of ['locked', 'cleared', 'password-set', 'before-commit']) {
      await assert.rejects(
        commands.recoverAdministrator(payload, {
          email: email('owner'),
          password: SECOND,
          checkpoint: interrupt(step),
        }),
        new RegExp(`interrupted at ${step}`),
      )
      assert.deepEqual(
        await snapshot(),
        before,
        `after interruption at ${step}`,
      )
    }
    assert.equal(await usableCount(), 0)
  })

  it('a real process killed during recovery changes nothing', async () => {
    const before = await snapshot()
    await killChildAt('recover', 'password-set', email('owner'))
    assert.deepEqual(await snapshot(), before)
  })

  it('recovery restores a usable credential, and can be repeated', async () => {
    for (const password of [SECOND, PASSWORD]) {
      const result = await commands.recoverAdministrator(payload, {
        email: email('owner'),
        password,
      })
      assert.equal(result.id, owner)
      assert.equal(await usableCount(), 1)
      const login = await payload.login({
        collection: 'users',
        data: { email: email('owner'), password },
      })
      assert.equal(Number(login.user?.id), owner)
    }
  })

  it('recovery revokes every existing session', async () => {
    await payload.login({
      collection: 'users',
      data: { email: email('owner'), password: PASSWORD },
    })
    const sessions = () =>
      rows(`SELECT "id" FROM "users_sessions" WHERE "_parent_id" = $1`, [owner])
    assert.ok((await sessions()).length > 0)
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
    assert.deepEqual(await sessions(), [])
  })

  it('a temporary lockout is not absence, and is reported separately', async () => {
    await direct.query(
      `UPDATE "users" SET "lock_until" = now() + interval '10 minutes', "login_attempts" = 5 WHERE "id" = $1`,
      [owner],
    )
    assert.deepEqual(await probeOnce(), {
      kind: 'present',
      usable: 1,
      locked: 1,
    })
    await assert.rejects(
      payload.login({
        collection: 'users',
        data: { email: email('owner'), password: PASSWORD },
      }),
      (error) => (error as { name?: string }).name === 'LockedAuth',
    )
    await assert.rejects(
      commands.verifyAdministrator(payload, {
        email: email('owner'),
        password: PASSWORD,
      }),
      (error) =>
        error instanceof commands.CommandRefusal && error.exitCode === 3,
    )
  })

  it('a password change for a locked account is refused and changes nothing', async () => {
    const before = await snapshot()
    await assert.rejects(
      payload.update({
        collection: 'users',
        id: owner,
        data: { password: SECOND },
        overrideAccess: true,
      }),
      (error) => statusOf(error) === 409,
    )
    assert.deepEqual(await snapshot(), before)
  })

  it('recovery clears the lockout', async () => {
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
    assert.deepEqual(await probeOnce(), {
      kind: 'present',
      usable: 1,
      locked: 0,
    })
  })

  it('a password change through Payload is re-verified and keeps the account usable', async () => {
    const [{ digest: before } = { digest: '' }] = await rows<{
      digest: string
    }>(
      `SELECT "data"->>'digest' AS "digest" FROM "payload_kv" WHERE "key" = $1`,
      [`${BINDING_KEY_PREFIX}${owner}`],
    )
    await payload.update({
      collection: 'users',
      id: owner,
      data: { password: SECOND },
      overrideAccess: false,
      user: asAdministrator({ id: owner }),
    })
    const [{ digest: afterChange } = { digest: '' }] = await rows<{
      digest: string
    }>(
      `SELECT "data"->>'digest' AS "digest" FROM "payload_kv" WHERE "key" = $1`,
      [`${BINDING_KEY_PREFIX}${owner}`],
    )
    assert.notEqual(afterChange, before)
    assert.equal(await usableCount(), 1)
    await assert.rejects(
      payload.login({
        collection: 'users',
        data: { email: email('owner'), password: PASSWORD },
      }),
    )
    await payload.login({
      collection: 'users',
      data: { email: email('owner'), password: SECOND },
    })
  })

  it('a password reset through Payload binds the new credential', async () => {
    await payload.forgotPassword({
      collection: 'users',
      data: { email: email('owner') },
      disableEmail: true,
    })
    const [{ token } = { token: '' }] = await rows<{ token: string }>(
      `SELECT "reset_password_token" AS "token" FROM "users" WHERE "id" = $1`,
      [owner],
    )
    assert.ok(token)
    await payload.resetPassword({
      collection: 'users',
      data: { token, password: PASSWORD },
      overrideAccess: true,
    })
    assert.equal(await usableCount(), 1)
  })

  it('a password changed outside Payload stops counting', async () => {
    await direct.query(`UPDATE "users" SET "salt" = $1 WHERE "id" = $2`, [
      'f'.repeat(64),
      owner,
    ])
    assert.equal(await usableCount(), 0)
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
    assert.equal(await usableCount(), 1)
  })
})

/* -------------------------------------------------------------------------- */
/* Re-review: binding consistency, concurrency, commit outcome, cancellation  */
/* -------------------------------------------------------------------------- */

/** A promise that is resolved from outside. */
const gate = () => {
  let open = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })

  return { open, opened }
}

/**
 * Run `recover` and pause it at `step` (inside its transaction, holding the
 * advisory lock and the account's row lock) until `release` is called.
 */
const pausedRecovery = async (password: string, step = 'before-commit') => {
  const paused = gate()
  const release = gate()
  const done = commands.recoverAdministrator(payload, {
    email: email('owner'),
    password,
    checkpoint: async (at) => {
      if (at !== step) return
      paused.open()
      await release.opened
    },
  })
  await Promise.race([
    paused.opened,
    done.then(() => {
      throw new Error(`the recovery finished without pausing at ${step}`)
    }),
  ])

  return { release: release.open, done }
}

/** Wait until another session of this database waits for a lock. */
const lockWaitSeen = async (locktype?: string) => {
  for (let i = 0; i < 400; i += 1) {
    const [row] = await rows<{ count: number }>(
      `SELECT count(*)::int AS "count" FROM pg_stat_activity a
        WHERE a.datname = current_database() AND a.wait_event_type = 'Lock'
          AND a.pid <> pg_backend_pid()
          AND ($1::text IS NULL OR EXISTS (
                SELECT 1 FROM pg_locks l
                 WHERE l.pid = a.pid AND NOT l.granted AND l.locktype = $1))`,
      [locktype ?? null],
    )
    if ((row?.count ?? 0) > 0) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('no lock wait seen')
}

const outcomeOf = (pending: Promise<unknown>) =>
  pending.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  )

const signIn = (password: string, address = email('owner')) =>
  payload.login({
    collection: 'users',
    data: { email: address, password },
    depth: 0,
  })

const credentialOf = async (id: number) =>
  (
    await rows<{ salt: string; hash: string }>(
      `SELECT "salt", "hash" FROM "users" WHERE "id" = $1`,
      [id],
    )
  )[0]

const sessionsOf = async (id: number) =>
  rows(`SELECT "id" FROM "users_sessions" WHERE "_parent_id" = $1`, [id])

const bindingOf = async (id: number) =>
  (
    await rows<{ digest: string; via: string }>(
      `SELECT "data"->>'digest' AS "digest", "data"->>'via' AS "via"
         FROM "payload_kv" WHERE "key" = $1`,
      [`${BINDING_KEY_PREFIX}${id}`],
    )
  )[0]

/** A Payload-compatible stored credential, made without Payload. */
const storedCredential = (password: string, format: 'current' | 'legacy') => {
  const salt = randomBytes(32).toString('hex')
  const key =
    format === 'current'
      ? pbkdf2Sync(password, salt, 600_000, 32, 'sha256')
      : pbkdf2Sync(password, salt, 25_000, 512, 'sha256')

  return {
    salt,
    hash:
      format === 'current'
        ? `pbkdf2-sha256-v1:${key.toString('hex')}`
        : key.toString('hex'),
  }
}

/** Insert an account with a given credential directly (a restored row). */
const insertAccount = async (
  address: string,
  credential: { salt: string; hash: string },
): Promise<number> => {
  const [row] = await rows<{ id: number }>(
    `INSERT INTO "users" ("name", "email", "salt", "hash", "login_attempts")
     VALUES ('SC-019 restored', $1, $2, $3, 0) RETURNING "id"`,
    [address, credential.salt, credential.hash],
  )

  return Number(row?.id)
}

/** Which of the two test passwords the account has now (no sign-in). */
const currentPassword = async (id: number) => {
  const { verifyStoredPassword } = await import('./credential.ts')
  const stored = await credentialOf(id)

  return (await verifyStoredPassword(PASSWORD, stored?.salt, stored?.hash))
    ? PASSWORD
    : SECOND
}

const removeAccount = async (id: number) => {
  await direct.query(`DELETE FROM "payload_kv" WHERE "key" = $1`, [
    `${BINDING_KEY_PREFIX}${id}`,
  ])
  await direct.query(`DELETE FROM "users" WHERE "id" = $1`, [id])
}

describe('binding consistency under concurrency', () => {
  let owner: number

  before(async () => {
    owner = (await idOf(email('owner'))) as number
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
    assert.equal(await usableCount(), 1)
  })

  after(async () => {
    // Leave the owner usable with PASSWORD for the next block.
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
  })

  it('a sign-in with the old password racing a recovery cannot restore or bind the old credential', async () => {
    const recovery = await pausedRecovery(SECOND)
    // Authenticates against the committed (old) credential, then waits for
    // the recovery's row lock to record its session.
    const racing = outcomeOf(signIn(PASSWORD))
    await lockWaitSeen()
    recovery.release()
    await recovery.done
    const outcome = await racing

    assert.equal(outcome.ok, false)
    assert.equal(statusOf(outcome.ok ? undefined : outcome.error), 409)
    assert.match(
      String((outcome as { error: Error }).error.message),
      /changed while the sign-in was in progress/,
    )
    assert.equal(await usableCount(), 1)
    assert.deepEqual(await sessionsOf(owner), [])
    await assert.rejects(signIn(PASSWORD))
    await signIn(SECOND)
  })

  it('a sign-in racing a password change in another transaction is refused; the change stands', async () => {
    const { createLocalReq, initTransaction, commitTransaction } =
      await import('payload')
    const req = await createLocalReq({}, payload)
    await initTransaction(req)
    await payload.update({
      collection: 'users',
      id: owner,
      data: { password: PASSWORD },
      overrideAccess: true,
      depth: 0,
      req,
    })
    const racing = outcomeOf(signIn(SECOND))
    await lockWaitSeen()
    await commitTransaction(req)
    const outcome = await racing

    assert.equal(outcome.ok, false)
    assert.equal(await usableCount(), 1)
    await assert.rejects(signIn(SECOND))
    await signIn(PASSWORD)
  })

  it('a logout racing a recovery neither restores the old credential nor brings revoked sessions back', async () => {
    const { createLocalReq, logoutOperation } = await import('payload')
    const login = await signIn(PASSWORD)
    const sid = JSON.parse(
      Buffer.from(
        String(login.token).split('.')[1] ?? '',
        'base64url',
      ).toString(),
    ).sid as string
    const recovery = await pausedRecovery(SECOND)
    const req = await createLocalReq({}, payload)
    const user = await payload.findByID({
      collection: 'users',
      id: owner,
      overrideAccess: true,
      depth: 0,
    })
    req.user = { ...user, collection: 'users', _sid: sid } as never
    const racing = outcomeOf(
      logoutOperation({ collection: payload.collections.users, req } as never),
    )
    await lockWaitSeen()
    recovery.release()
    await recovery.done
    await racing

    assert.equal(await usableCount(), 1)
    assert.deepEqual(await sessionsOf(owner), [])
    await signIn(SECOND)
  })

  for (const [label, operation] of [
    [
      'an update of another field',
      () =>
        payload.update({
          collection: 'users',
          id: owner,
          data: { name: 'Renamed during recovery' },
          overrideAccess: true,
          depth: 0,
        }),
    ],
    [
      'a forgot-password request',
      () =>
        payload.forgotPassword({
          collection: 'users',
          data: { email: email('owner') },
          disableEmail: true,
        }),
    ],
  ] as const) {
    it(`${label} racing a recovery does not write the old credential back`, async () => {
      const password =
        (await currentPassword(owner)) === PASSWORD ? SECOND : PASSWORD
      const recovery = await pausedRecovery(password)
      const racing = outcomeOf(operation())
      await lockWaitSeen()
      recovery.release()
      await recovery.done
      await racing

      assert.equal(await usableCount(), 1, 'the recovered credential stands')
      await signIn(password)
    })
  }

  it('a token refresh racing a recovery does not write the old credential back', async () => {
    const { createLocalReq, refreshOperation } = await import('payload')
    const password = await currentPassword(owner)
    const login = await signIn(password)
    const sid = JSON.parse(
      Buffer.from(
        String(login.token).split('.')[1] ?? '',
        'base64url',
      ).toString(),
    ).sid as string
    const other = password === PASSWORD ? SECOND : PASSWORD
    const recovery = await pausedRecovery(other)
    const req = await createLocalReq({}, payload)
    const user = await payload.findByID({
      collection: 'users',
      id: owner,
      overrideAccess: true,
      depth: 0,
    })
    req.user = { ...user, collection: 'users', _sid: sid } as never
    ;(req as { url?: string }).url = 'http://localhost/api/users/refresh-token'
    const racing = outcomeOf(
      refreshOperation({ collection: payload.collections.users, req } as never),
    )
    await lockWaitSeen()
    recovery.release()
    await recovery.done
    await racing

    assert.equal(await usableCount(), 1)
    assert.deepEqual(await sessionsOf(owner), [])
    await signIn(other)
  })

  it('a password reset with a token issued before a recovery is refused; the recovery stands', async () => {
    const password = await currentPassword(owner)
    const other = password === PASSWORD ? SECOND : PASSWORD
    await payload.forgotPassword({
      collection: 'users',
      data: { email: email('owner') },
      disableEmail: true,
    })
    const [{ token } = { token: '' }] = await rows<{ token: string }>(
      `SELECT "reset_password_token" AS "token" FROM "users" WHERE "id" = $1`,
      [owner],
    )
    assert.ok(token)
    const recovery = await pausedRecovery(other)
    const racing = outcomeOf(
      payload.resetPassword({
        collection: 'users',
        data: { token, password: `${RUN}-reset-after-recovery-pw` },
        overrideAccess: true,
      }),
    )
    await lockWaitSeen()
    recovery.release()
    await recovery.done
    const outcome = await racing

    assert.equal(outcome.ok, false)
    assert.equal(statusOf((outcome as { error: unknown }).error), 403)
    assert.equal(await usableCount(), 1)
    await signIn(other)
  })

  it('two concurrent recoveries run one after the other; both are confirmed and the later one wins', async () => {
    const first = await pausedRecovery(SECOND)
    const second = commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
    await lockWaitSeen('advisory')
    first.release()
    const [a, b] = await Promise.all([first.done, second])
    assert.equal(a.id, owner)
    assert.equal(b.id, owner)
    assert.equal(await usableCount(), 1)
    await assert.rejects(signIn(SECOND))
    await signIn(PASSWORD)
  })
})

describe('what a binding requires', () => {
  let owner: number

  before(async () => {
    owner = (await idOf(email('owner'))) as number
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
  })

  after(async () => {
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
  })

  it('the independent check agrees with Payload on both stored formats, and a re-hash on sign-in is bound', async () => {
    const { verifyStoredPassword } = await import('./credential.ts')
    const current = await credentialOf(owner)
    assert.ok(current?.hash.startsWith('pbkdf2-sha256-v1:'))
    assert.equal(
      await verifyStoredPassword(PASSWORD, current?.salt, current?.hash),
      true,
    )
    assert.equal(
      await verifyStoredPassword(SECOND, current?.salt, current?.hash),
      false,
    )

    const legacyPassword = `${RUN}-legacy-format-password`
    const legacy = storedCredential(legacyPassword, 'legacy')
    assert.equal(
      await verifyStoredPassword(legacyPassword, legacy.salt, legacy.hash),
      true,
    )
    const id = await insertAccount(email('legacy'), legacy)
    try {
      // Payload accepts the legacy format and re-hashes it during sign-in;
      // the binding is for the re-hashed credential.
      await signIn(legacyPassword, email('legacy'))
      const after = await credentialOf(id)
      assert.ok(after?.hash.startsWith('pbkdf2-sha256-v1:'))
      assert.notEqual(after?.salt, legacy.salt)
      assert.equal(await usableCount(), 2)
      assert.equal((await bindingOf(id))?.via, 'sign-in')
    } finally {
      await removeAccount(id)
    }
  })

  it('a sign-in whose password is below the administrator policy is refused and binds nothing', async () => {
    const weak = 'short-pw-1'
    const id = await insertAccount(
      email('weak'),
      storedCredential(weak, 'current'),
    )
    try {
      await assert.rejects(
        signIn(weak, email('weak')),
        (error) =>
          statusOf(error) === 409 && /password policy/.test(String(error)),
      )
      assert.equal(await bindingOf(id), undefined)
      assert.deepEqual(await sessionsOf(id), [])
    } finally {
      await removeAccount(id)
    }
  })

  it('a failed binding write fails the sign-in instead of being ignored', async () => {
    // An address the usability rules do not accept, but Payload's sign-in
    // finds: the conditional write affects no row.
    const address = `two@at@${DOMAIN}`
    const password = `${RUN}-malformed-address-pw`
    const id = await insertAccount(
      address,
      storedCredential(password, 'current'),
    )
    try {
      await assert.rejects(
        signIn(password, address),
        (error) =>
          statusOf(error) === 409 && /could not be bound/.test(String(error)),
      )
      assert.equal(await bindingOf(id), undefined)
      assert.deepEqual(await sessionsOf(id), [])
    } finally {
      await removeAccount(id)
    }
  })

  it('the verifying sign-in must return the expected account', async () => {
    // Two rows whose addresses differ only in case. The command selects the
    // exact one; Payload's sign-in lower-cases and finds the other.
    const password = `${RUN}-case-variant-password`
    const lower = `case-${RUN}@${DOMAIN}`
    const upper = `Case-${RUN}@${DOMAIN}`
    const a = await insertAccount(upper, storedCredential(password, 'current'))
    const b = await insertAccount(lower, storedCredential(password, 'current'))
    try {
      await assert.rejects(
        commands.verifyAdministrator(payload, { email: upper, password }),
        /different account|does not match/,
      )
      assert.equal(await bindingOf(a), undefined)
      assert.equal(await bindingOf(b), undefined)
    } finally {
      await removeAccount(a)
      await removeAccount(b)
    }
  })

  it('every way of setting a password applies the administrator policy', async () => {
    const before = await snapshot()
    const weak = ['short-pw-2', ' '.repeat(20), 'x'.repeat(300)]
    for (const password of weak) {
      await assert.rejects(
        payload.update({
          collection: 'users',
          id: owner,
          data: { password },
          overrideAccess: true,
        }),
        (error) => statusOf(error) === 400,
        `update: ${password.length}`,
      )
      await assert.rejects(
        payload.create({
          collection: 'users',
          data: { email: email('weak-new'), name: 'x', password },
          overrideAccess: false,
          user: asAdministrator({ id: owner }),
        }),
        (error) => statusOf(error) === 400,
        `create: ${password.length}`,
      )
    }

    await payload.forgotPassword({
      collection: 'users',
      data: { email: email('owner') },
      disableEmail: true,
    })
    const [{ token } = { token: '' }] = await rows<{ token: string }>(
      `SELECT "reset_password_token" AS "token" FROM "users" WHERE "id" = $1`,
      [owner],
    )
    // A whitespace-only password is accepted by Payload's own reset rules
    // (three characters) but refused by its sign-in input: it must never be
    // set, let alone bound.
    for (const password of ['   ', 'short-pw-3']) {
      await assert.rejects(
        payload.resetPassword({
          collection: 'users',
          data: { token, password },
          overrideAccess: true,
        }),
        (error) => statusOf(error) === 400,
      )
    }
    const after = await snapshot()
    assert.deepEqual(after.bindings, before.bindings)
    assert.deepEqual(
      after.users.map(({ salt, hash }) => ({ salt, hash })),
      before.users.map(({ salt, hash }) => ({ salt, hash })),
    )
    assert.equal(await idOf(email('weak-new')), undefined)
  })
})

describe('lockout states', () => {
  let owner: number
  let peer: number

  before(async () => {
    owner = (await idOf(email('owner'))) as number
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
    const created = await payload.create({
      collection: 'users',
      data: { email: email('lock-peer'), name: 'Peer', password: SECOND },
      overrideAccess: false,
      user: asAdministrator({ id: owner }),
      depth: 0,
    })
    peer = Number(created.id)
    assert.equal(await usableCount(), 2)
  })

  after(async () => {
    if (await idOf(email('lock-peer'))) await removeAccount(peer)
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
  })

  const setLock = (lockUntil: string | null, attempts: number | null) =>
    direct.query(
      `UPDATE "users" SET "lock_until" = ${lockUntil ?? 'NULL'}, "login_attempts" = $2 WHERE "id" = $1`,
      [owner, attempts],
    )

  it('an indefinite lock is not temporary: the account stops counting and cannot protect removal', async () => {
    await setLock(`now() + interval '1 year'`, 5)
    assert.equal(await usableCount(), 1)
    const status = await commands.administratorStatus(payload)
    assert.equal(
      status.accounts.find((account) => account.id === owner)?.state,
      'invalid-lock',
    )
    await assert.rejects(
      commands.verifyAdministrator(payload, {
        email: email('owner'),
        password: PASSWORD,
      }),
      (error) =>
        error instanceof commands.CommandRefusal &&
        error.exitCode === 2 &&
        /lockout state/.test(error.message),
    )
    // The peer is the only usable administrator left: its removal is refused.
    await assert.rejects(
      payload.delete({
        collection: 'users',
        id: peer,
        overrideAccess: false,
        user: asAdministrator({ id: peer }),
      }),
      (error) => statusOf(error) === 409,
    )
  })

  it('a missing or negative failure count is not a valid state either', async () => {
    for (const attempts of [null, -100]) {
      await setLock(null, attempts)
      assert.equal(await usableCount(), 1, String(attempts))
    }
  })

  it('a lock of at most one lock period counts as temporary and still protects', async () => {
    await setLock(`now() + interval '10 minutes'`, 5)
    assert.deepEqual(await probeOnce(), {
      kind: 'present',
      usable: 2,
      locked: 1,
    })
    // Removing the peer is allowed: the temporarily locked owner remains.
    await payload.delete({
      collection: 'users',
      id: peer,
      overrideAccess: false,
      user: asAdministrator({ id: peer }),
    })
    assert.equal(await usableCount(), 1)
  })

  it('recovery resets an invalid lock', async () => {
    await setLock(`now() + interval '1 year'`, -1)
    assert.equal(await usableCount(), 0)
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
    assert.deepEqual(await probeOnce(), {
      kind: 'present',
      usable: 1,
      locked: 0,
    })
  })
})

describe('command outcome', () => {
  let owner: number

  before(async () => {
    owner = (await idOf(email('owner'))) as number
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
  })

  it('a transaction PostgreSQL rolls back at COMMIT is reported as a failure, not a success', async () => {
    const before = await snapshot()
    // A statement fails inside the transaction and its error is caught;
    // PostgreSQL then rolls the transaction back at COMMIT.
    for (const command of ['recover', 'verify'] as const) {
      const checkpoint = async (
        step: string,
        tx?: { execute: (query: unknown) => Promise<unknown> },
      ) => {
        if (step !== 'before-commit' || !tx) return
        await tx.execute(sql`SELECT 1 / 0`).catch(() => undefined)
      }
      await assert.rejects(
        command === 'recover'
          ? commands.recoverAdministrator(payload, {
              email: email('owner'),
              password: SECOND,
              checkpoint,
            })
          : commands.verifyAdministrator(payload, {
              email: email('owner'),
              password: PASSWORD,
              checkpoint,
            }),
        (error) =>
          error instanceof commands.CommandRefusal &&
          error.exitCode === 1 &&
          /rolled the transaction back at commit/.test(error.message),
        command,
      )
      const after = await snapshot()
      assert.deepEqual(after, before, command)
    }
    await signIn(PASSWORD)
  })

  it('a change committed concurrently right after the commit is not reported as success', async () => {
    await assert.rejects(
      commands.recoverAdministrator(payload, {
        email: email('owner'),
        password: SECOND,
        checkpoint: async (step) => {
          if (step !== 'after-commit') return
          await direct.query(
            `UPDATE "users" SET "salt" = repeat('a', 64) WHERE "id" = $1`,
            [owner],
          )
        },
      }),
      (error) =>
        error instanceof commands.CommandOutcomeUnknown &&
        error.exitCode === 4 &&
        /changed it at the same time/.test(error.message),
    )
    await commands.recoverAdministrator(payload, {
      email: email('owner'),
      password: PASSWORD,
    })
  })

  it('a lock wait inside the command is cancelled by the database, and nothing is written afterwards', async (t) => {
    const before = await snapshot()
    const holder = new pg.Client({ connectionString: target })
    await holder.connect()
    try {
      await holder.query('BEGIN')
      await holder.query(
        `SELECT 1 FROM "payload_kv" WHERE "key" = $1 FOR UPDATE`,
        [`${BINDING_KEY_PREFIX}${owner}`],
      )
      const startedAt = performance.now()
      await assert.rejects(
        commands.verifyAdministrator(payload, {
          email: email('owner'),
          password: PASSWORD,
          limits: { statementTimeoutMs: 10_000, lockTimeoutMs: 300 },
        }),
        (error) => error instanceof commands.CommandRefusal,
      )
      const elapsed = performance.now() - startedAt
      t.diagnostic(`lock wait cancelled after ${Math.round(elapsed)} ms`)
      assert.ok(elapsed < 3_000, `${elapsed} ms`)
    } finally {
      await holder.query('COMMIT')
      await holder.end()
    }
    // Nothing that was in flight writes anything once the lock is free.
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    assert.deepEqual(await snapshot(), before)
  })
})

describe('creation and removal by an administrator', () => {
  let owner: number

  before(async () => {
    owner = (await idOf(email('owner'))) as number
  })

  const createByOwner = (label: string) =>
    payload.create({
      collection: 'users',
      data: { email: email(label), name: label, password: PASSWORD },
      overrideAccess: false,
      user: asAdministrator({ id: owner }),
      depth: 0,
    })

  it('an administrator creates another usable administrator', async () => {
    await createByOwner('second')
    assert.equal(await usableCount(), 2)
  })

  it('one of two may be removed; the last one may not; its binding goes too', async () => {
    const second = (await idOf(email('second'))) as number
    await payload.delete({
      collection: 'users',
      id: second,
      overrideAccess: true,
    })
    assert.equal(await usableCount(), 1)
    assert.deepEqual(
      await rows(`SELECT 1 FROM "payload_kv" WHERE "key" = $1`, [
        `${BINDING_KEY_PREFIX}${second}`,
      ]),
      [],
    )
    await assert.rejects(
      payload.delete({ collection: 'users', id: owner, overrideAccess: true }),
      (error) => statusOf(error) === 409,
    )
    assert.equal(await usableCount(), 1)
  })

  it('an account that is not usable can be removed even when no other is usable', async () => {
    await direct.query(
      `INSERT INTO "users" ("name", "email") VALUES ('no credentials', $1)`,
      [email('nocreds')],
    )
    await payload.delete({
      collection: 'users',
      id: (await idOf(email('nocreds'))) as number,
      overrideAccess: true,
    })
    assert.equal(await usableCount(), 1)
  })

  it('two concurrent removals of the last two leave exactly one', async () => {
    await createByOwner('concurrent')
    const ids = [owner, (await idOf(email('concurrent'))) as number]
    const results = await Promise.allSettled(
      ids.map((id) =>
        payload.delete({ collection: 'users', id, overrideAccess: true }),
      ),
    )
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
    assert.equal(await usableCount(), 1)
    owner = (
      await rows<{ id: number }>(
        `SELECT u."id" FROM "users" u WHERE u."email" LIKE $1 AND u."email" <> $2`,
        [`%${DOMAIN}`, ANCHOR],
      )
    )[0]?.id as number
  })

  it('a removal concurrent with a password change leaves a usable administrator', async () => {
    await createByOwner('pair')
    const pair = (await idOf(email('pair'))) as number
    await Promise.allSettled([
      payload.delete({ collection: 'users', id: owner, overrideAccess: true }),
      payload.update({
        collection: 'users',
        id: pair,
        data: { password: SECOND },
        overrideAccess: true,
      }),
    ])
    assert.ok((await usableCount()) >= 1)
    owner = (
      await rows<{ id: number }>(
        `SELECT u."id" FROM "users" u WHERE u."email" LIKE $1 AND u."email" <> $2 ORDER BY u."id" LIMIT 1`,
        [`%${DOMAIN}`, ANCHOR],
      )
    )[0]?.id as number
  })

  it('a bulk delete of every usable administrator deletes all but one and reports the rest', async () => {
    for (const label of ['bulk-a', 'bulk-b']) await createByOwner(label)
    assert.ok((await usableCount()) >= 3)
    const [{ mine } = { mine: 0 }] = await rows<{ mine: number }>(
      `SELECT count(*)::int AS "mine" FROM "users" WHERE "email" LIKE $1 AND "email" <> $2`,
      [`%${DOMAIN}`, ANCHOR],
    )

    const result = await payload.delete({
      collection: 'users',
      where: {
        and: [{ email: { like: DOMAIN } }, { email: { not_equals: ANCHOR } }],
      },
      overrideAccess: true,
    })
    assert.equal(result.errors.length, 1)
    // Every matching record but one is deleted and committed; the one that
    // would remove the last usable administrator is reported in `errors`.
    assert.equal(result.docs.length, mine - 1)
    assert.equal(await usableCount(), 1)
  })
})

describe('the running check against the real database', () => {
  it(`refuses within ${ABSENCE_WINDOW_MS} ms once no usable administrator remains`, async (t) => {
    assert.equal(await usableCount(), 1)
    const { refusedAt, event, removedAt } = await watchUntilRefusal(
      async () => {
        await direct.query(
          `DELETE FROM "payload_kv" WHERE "key" IN (
           SELECT $1 || u."id"::text FROM "users" u WHERE u."email" LIKE $2)`,
          [BINDING_KEY_PREFIX, `%${DOMAIN}`],
        )
      },
    )
    assert.equal(event.reason, 'absent')
    assert.ok(
      refusedAt - removedAt <= ABSENCE_WINDOW_MS,
      `refused ${refusedAt - removedAt} ms after the change`,
    )
    t.diagnostic(
      `measured: refused ${refusedAt - removedAt} ms after the change`,
    )
  })

  it(`a locked administrator table stops the server within ${STALE_LIMIT_MS} ms, without leaking connections`, async (t) => {
    await commands.recoverAdministrator(payload, {
      email: (
        await rows<{ email: string }>(
          `SELECT "email" FROM "users" WHERE "email" LIKE $1 AND "email" <> $2 LIMIT 1`,
          [`%${DOMAIN}`, ANCHOR],
        )
      )[0]?.email,
      password: PASSWORD,
    })
    assert.equal(await usableCount(), 1)

    const locker = new pg.Client({ connectionString: target })
    await locker.connect()
    try {
      const { refusedAt, event, lastConfirmedAt } = await watchUntilRefusal(
        async () => {
          await locker.query('BEGIN')
          await locker.query('LOCK TABLE "payload_kv" IN ACCESS EXCLUSIVE MODE')
        },
      )
      assert.equal(event.reason, 'stale')
      assert.ok(
        refusedAt - lastConfirmedAt <= STALE_LIMIT_MS,
        `refused ${refusedAt - lastConfirmedAt} ms after the last confirmation`,
      )
      t.diagnostic(
        `measured: refused ${refusedAt - lastConfirmedAt} ms after the last confirmation`,
      )
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined)
      await locker.end()
    }

    // Abandoned probes release their server sessions once the lock is gone.
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    const [row] = await rows<{ count: number }>(
      `SELECT count(*)::int AS "count" FROM pg_stat_activity
        WHERE application_name = 'sazejchytre-admin-presence' AND state <> 'idle'`,
    )
    assert.equal(row?.count, 0)
  })

  it('an unreachable database refuses at boot within the probe deadline', async (t) => {
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => server.close(() => resolve()))

    const closed = new URL(target)
    closed.port = String(port)
    const started = Date.now()
    const refusals: RefusalEvent[] = []
    const watch = createAdministratorWatch({
      probe: newProbe(closed.toString()).probe,
      refuse: (event) => refusals.push(event),
    })
    assert.equal(await watch.start(), false)
    assert.equal(refusals[0]?.reason, 'unavailable')
    const elapsed = Date.now() - started
    t.diagnostic(`measured: refused at boot after ${elapsed} ms`)
    assert.ok(elapsed <= PROBE_DEADLINE_MS + 250)
  })

  it('a server that accepts and never answers is abandoned at the deadline and its socket closed', async (t) => {
    const sockets = new Set<net.Socket>()
    let closedSockets = 0
    const blackhole = net.createServer((socket) => {
      sockets.add(socket)
      // Read and discard, so the end of the connection is observed.
      socket.resume()
      socket.on('close', () => (closedSockets += 1))
    })
    await new Promise<void>((resolve) =>
      blackhole.listen(0, '127.0.0.1', resolve),
    )
    const hung = new URL(target)
    hung.port = String((blackhole.address() as net.AddressInfo).port)
    try {
      const started = Date.now()
      const refusals: RefusalEvent[] = []
      const watch = createAdministratorWatch({
        probe: newProbe(hung.toString()).probe,
        refuse: (event) => refusals.push(event),
      })
      assert.equal(await watch.start(), false)
      const elapsed = Date.now() - started
      assert.ok(
        elapsed >= PROBE_DEADLINE_MS - 50 && elapsed <= PROBE_DEADLINE_MS + 250,
        `settled after ${elapsed} ms`,
      )
      t.diagnostic(`measured: hung server abandoned after ${elapsed} ms`)
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(sockets.size, closedSockets, 'every probe socket closed')
    } finally {
      for (const socket of sockets) socket.destroy()
      blackhole.close()
    }
  })

  it('healthy probes reuse one connection', async () => {
    const probe = newProbe()
    for (let i = 0; i < 5; i += 1) {
      assert.equal(
        (await probe.probe(new AbortController().signal)).kind,
        'present',
      )
    }
    assert.equal(probe.opened(), 1)
  })
})

/* -------------------------------------------------------------------------- */

/**
 * Start a watch with the real probe and the default timing, wait for the
 * first probe after boot to confirm, apply `change`, and wait for the
 * refusal.
 */
async function watchUntilRefusal(change: () => Promise<void>) {
  let lastConfirmedAt = 0
  let event: RefusalEvent | undefined
  let refusedAt = 0
  const real = newProbe()
  const refused = new Promise<void>((resolve) => {
    const watch = createAdministratorWatch({
      probe: async (signal) => {
        const startedAt = Date.now()
        const result = await real.probe(signal)
        if (result.kind === 'present') lastConfirmedAt = startedAt

        return result
      },
      refuse: (e) => {
        event = e
        refusedAt = Date.now()
        resolve()
      },
    })
    void watch.start().then((ok) => assert.equal(ok, true))
  })
  await new Promise((resolve) => setTimeout(resolve, 6_000))
  const removedAt = Date.now()
  await change()
  await Promise.race([
    refused,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error('no refusal in time')),
        STALE_LIMIT_MS + 5_000,
      ),
    ),
  ])

  return {
    event: event as RefusalEvent,
    refusedAt,
    removedAt,
    lastConfirmedAt,
  }
}

/**
 * Run a private command in a separate process, pause it at `step` inside its
 * transaction, and kill it with SIGKILL: a real interruption, not an error.
 */
async function killChildAt(
  command: 'init' | 'recover',
  step: string,
  address: string,
) {
  const child = spawn(
    process.execPath,
    [
      '--no-deprecation',
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
      process.env.NODE_ENV = 'test'
      const { getPayload } = await import('payload')
      const { default: config } = await import('./src/payload.config.ts')
      const commands = await import('./src/lib/admin-presence/commands.ts')
      const payload = await getPayload({ config })
      const checkpoint = (step) => {
        if (step !== ${JSON.stringify(step)}) return
        process.send('paused')
        return new Promise(() => {})
      }
      const args = { email: ${JSON.stringify(address)}, name: 'Killed', password: ${JSON.stringify(SECOND)}, checkpoint }
      await (${JSON.stringify(command)} === 'init'
        ? commands.initAdministrator(payload, args)
        : commands.recoverAdministrator(payload, args))
      process.send('finished')
    `,
    ],
    {
      env: { ...process.env, DATABASE_URL: target },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    },
  )
  const exited = once(child, 'exit')
  try {
    const [message] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(300_000) }),
      exited.then(() => {
        throw new Error('The command exited before reaching the step.')
      }),
    ])
    assert.equal(message, 'paused')
  } finally {
    child.kill('SIGKILL')
    await exited
  }
  // The server notices the dead connection and rolls the transaction back.
  for (let i = 0; i < 50; i += 1) {
    const [row] = await rows<{ count: number }>(
      `SELECT count(*)::int AS "count" FROM pg_stat_activity
        WHERE datname = current_database() AND state LIKE 'idle in transaction%'
          AND backend_xid IS NOT NULL AND pid <> pg_backend_pid()`,
    )
    if (row?.count === 0) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
