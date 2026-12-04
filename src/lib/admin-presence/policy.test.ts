import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  ABSENCE_WINDOW_MS,
  BINDING_KEY_PREFIX,
  DIGEST_SQL,
  HAS_CREDENTIAL_SQL,
  PRESENCE_SQL,
  PROBE_CADENCE_MS,
  PROBE_DEADLINE_MS,
  SERVER_STATEMENT_TIMEOUT_MS,
  STALE_LIMIT_MS,
  USABLE_ADMINISTRATORS_FROM_SQL,
  WATCHDOG_TICK_MS,
  bindingKey,
  decideCreation,
  decideRemoval,
  isExplicitDevelopment,
  isPresenceEnforced,
  probeFromError,
  probeFromRow,
  verdictAtBoot,
  verdictWhileRunning,
  watchdogVerdict,
} from './policy.ts'

describe('isExplicitDevelopment', () => {
  it('is true only for the exact string "development"', () => {
    assert.equal(isExplicitDevelopment('development'), true)
    for (const value of [
      undefined,
      '',
      'production',
      'test',
      'Development',
      ' development',
      'dev',
    ]) {
      assert.equal(isExplicitDevelopment(value), false, String(value))
    }
  })
})

describe('isPresenceEnforced', () => {
  it('is enforced for production, test, missing and unknown NODE_ENV', () => {
    for (const nodeEnv of [undefined, '', 'production', 'test', 'staging']) {
      assert.equal(
        isPresenceEnforced({ nodeEnv, runtime: 'nodejs' }),
        true,
        String(nodeEnv),
      )
    }
  })

  it('is not enforced under explicit development', () => {
    assert.equal(
      isPresenceEnforced({ nodeEnv: 'development', runtime: 'nodejs' }),
      false,
    )
  })

  it('is not enforced while Next builds, nor on the Edge runtime', () => {
    assert.equal(
      isPresenceEnforced({
        nodeEnv: 'production',
        nextPhase: 'phase-production-build',
      }),
      false,
    )
    assert.equal(
      isPresenceEnforced({ nodeEnv: 'production', runtime: 'edge' }),
      false,
    )
  })

  it('is enforced in the production server phase', () => {
    assert.equal(
      isPresenceEnforced({
        nodeEnv: 'production',
        nextPhase: 'phase-production-server',
        runtime: 'nodejs',
      }),
      true,
    )
  })
})

describe('timing constants', () => {
  it('state the bounds the documentation promises', () => {
    assert.equal(PROBE_CADENCE_MS, 5_000)
    assert.equal(PROBE_DEADLINE_MS, 3_000)
    assert.equal(ABSENCE_WINDOW_MS, 8_000)
    assert.equal(STALE_LIMIT_MS, 15_000)
  })

  it('are consistent with each other', () => {
    // A probe always settles before the next one is due: no overlap.
    assert.ok(PROBE_DEADLINE_MS < PROBE_CADENCE_MS)
    // The server gives up on a statement before the client abandons it.
    assert.ok(SERVER_STATEMENT_TIMEOUT_MS < PROBE_DEADLINE_MS)
    // A healthy loop confirms well before the watchdog would fire.
    assert.ok(
      PROBE_CADENCE_MS + PROBE_DEADLINE_MS < STALE_LIMIT_MS - WATCHDOG_TICK_MS,
    )
    assert.ok(WATCHDOG_TICK_MS <= 1_000)
  })
})

describe('the usable-administrator SQL', () => {
  it('requires a binding whose digest matches id, salt and hash', () => {
    assert.match(USABLE_ADMINISTRATORS_FROM_SQL, /JOIN "payload_kv" k/)
    assert.ok(USABLE_ADMINISTRATORS_FROM_SQL.includes(BINDING_KEY_PREFIX))
    assert.ok(USABLE_ADMINISTRATORS_FROM_SQL.includes(DIGEST_SQL))
    for (const column of ['u."id"', 'u."salt"', 'u."hash"']) {
      assert.ok(DIGEST_SQL.includes(column), column)
    }
  })

  it('requires a well-formed email and a non-empty salt and hash', () => {
    assert.match(HAS_CREDENTIAL_SQL, /u\."email" ~/)
    assert.match(HAS_CREDENTIAL_SQL, /coalesce\(u\."salt", ''\) <> ''/)
    assert.match(HAS_CREDENTIAL_SQL, /coalesce\(u\."hash", ''\) <> ''/)
  })

  it('the probe counts usable and locked accounts from the same rows', () => {
    assert.ok(PRESENCE_SQL.endsWith(USABLE_ADMINISTRATORS_FROM_SQL))
    assert.match(PRESENCE_SQL, /AS "usable"/)
    assert.match(PRESENCE_SQL, /AS "locked"/)
  })

  it('binding keys are per user id', () => {
    assert.equal(bindingKey(42), `${BINDING_KEY_PREFIX}42`)
  })
})

describe('probeFromRow', () => {
  it('reads usable and locked counts', () => {
    assert.deepEqual(probeFromRow({ usable: 2, locked: 1 }), {
      kind: 'present',
      usable: 2,
      locked: 1,
    })
    assert.deepEqual(probeFromRow({ usable: '1', locked: '0' }), {
      kind: 'present',
      usable: 1,
      locked: 0,
    })
  })

  it('a locked-out administrator is still present', () => {
    assert.equal(probeFromRow({ usable: 1, locked: 1 }).kind, 'present')
  })

  it('reads zero as absent', () => {
    assert.deepEqual(probeFromRow({ usable: 0, locked: 0 }), { kind: 'absent' })
  })

  it('reads anything unreadable as absent, never as present', () => {
    for (const row of [
      undefined,
      null,
      {},
      { usable: 'x', locked: 0 },
      { usable: 1 },
      { usable: -1, locked: 0 },
      { usable: 1.5, locked: 0 },
    ]) {
      assert.deepEqual(
        probeFromRow(row),
        { kind: 'absent' },
        JSON.stringify(row),
      )
    }
  })
})

describe('probeFromError', () => {
  it('treats a missing table, schema or database as schema-missing', () => {
    for (const code of ['42P01', '3F000', '3D000']) {
      assert.deepEqual(
        probeFromError(Object.assign(new Error('x'), { code })),
        {
          kind: 'schema-missing',
        },
      )
    }
  })

  it('treats lock waits, timeouts and connection failures as unavailable', () => {
    for (const code of ['55P03', '57014', 'ECONNREFUSED', '28P01']) {
      assert.equal(
        probeFromError(Object.assign(new Error('x'), { code })).kind,
        'unavailable',
        code,
      )
    }
  })

  it('never copies the driver message into the detail', () => {
    const probe = probeFromError(
      Object.assign(
        new Error('password authentication failed for user "x" at db.example'),
        { code: '28P01' },
      ),
    )
    assert.ok(probe.kind === 'unavailable')
    assert.ok(!probe.detail.includes('example'))
    assert.ok(!probe.detail.includes('"x"'))
  })
})

describe('verdicts', () => {
  it('boot serves only on confirmed presence', () => {
    assert.deepEqual(verdictAtBoot({ kind: 'present', usable: 1, locked: 0 }), {
      action: 'serve',
    })
    for (const probe of [
      { kind: 'absent' as const },
      { kind: 'schema-missing' as const },
      { kind: 'unavailable' as const, detail: 'x' },
    ]) {
      assert.equal(verdictAtBoot(probe).action, 'refuse', probe.kind)
    }
  })

  it('running refuses at once on absence, and leaves unavailability to the watchdog', () => {
    assert.equal(verdictWhileRunning({ kind: 'absent' }).action, 'refuse')
    assert.equal(
      verdictWhileRunning({ kind: 'schema-missing' }).action,
      'refuse',
    )
    assert.equal(
      verdictWhileRunning({ kind: 'unavailable', detail: 'x' }).action,
      'serve',
    )
  })

  it('the watchdog refuses two ticks before the stale limit (interval plus a margin for timer lag)', () => {
    const at = (elapsed: number) =>
      watchdogVerdict({
        now: 100_000 + elapsed,
        lastConfirmedAt: 100_000,
        staleLimitMs: 15_000,
        tickMs: 250,
      }).action
    assert.equal(at(14_499), 'serve')
    assert.equal(at(14_500), 'refuse')
    assert.equal(at(15_000), 'refuse')
  })
})

describe('decideCreation', () => {
  it('the private command always takes the locked path, in every environment', () => {
    for (const development of [true, false]) {
      for (const actorIsAdministrator of [true, false]) {
        assert.deepEqual(
          decideCreation({
            development,
            actorIsAdministrator,
            bootstrap: true,
          }),
          { action: 'allow-if-none-usable' },
        )
      }
    }
  })

  it('allows a signed-in administrator', () => {
    assert.deepEqual(
      decideCreation({
        development: false,
        actorIsAdministrator: true,
        bootstrap: false,
      }),
      { action: 'allow' },
    )
  })

  it("allows Payload's setup flow only under explicit development", () => {
    assert.deepEqual(
      decideCreation({
        development: true,
        actorIsAdministrator: false,
        bootstrap: false,
      }),
      { action: 'allow' },
    )
    assert.deepEqual(
      decideCreation({
        development: isExplicitDevelopment(undefined),
        actorIsAdministrator: false,
        bootstrap: false,
      }),
      { action: 'refuse' },
    )
  })
})

describe('decideRemoval', () => {
  it('refuses removing the last usable administrator', () => {
    assert.equal(
      decideRemoval({ targetIsUsable: true, otherUsable: 0 }),
      'refuse',
    )
  })

  it('allows removing one of several, or an account that is not usable', () => {
    assert.equal(
      decideRemoval({ targetIsUsable: true, otherUsable: 1 }),
      'allow',
    )
    assert.equal(
      decideRemoval({ targetIsUsable: false, otherUsable: 0 }),
      'allow',
    )
  })
})
