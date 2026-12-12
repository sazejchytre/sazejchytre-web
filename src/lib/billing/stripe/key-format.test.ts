/**
 * The Stripe secret key rule (SC-033).
 *
 * Every key in this file is SYNTHETIC. They are assembled at run time from
 * parts, with a short, self-describing body, so that no string in the source
 * has the shape of a real Stripe key and no secret scanner mistakes one for
 * a leak. Nothing here builds a Stripe client or touches the network.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { z } from 'zod'

import { formatEnvIssues } from '../../env-format.ts'
import {
  STRIPE_SECRET_KEY_FORMAT_ERROR,
  isLiveStripeKey,
  isStripeSecretKey,
} from './key-format.ts'

/** Shorter than a real key body and plainly fake. */
const BODY = 'SYNTHETICnotAkey0000'

const synthetic = (prefix: string, mode: string): string =>
  [prefix, mode, BODY].join('_')

/** The same rule `src/lib/env.ts` applies, reported the way boot reports it. */
const schema = z.object({
  STRIPE_SECRET_KEY: z
    .string()
    .refine(isStripeSecretKey, { error: STRIPE_SECRET_KEY_FORMAT_ERROR }),
})

describe('isStripeSecretKey', () => {
  it('accepts a secret key in test mode (T3-1)', () => {
    assert.equal(isStripeSecretKey(synthetic('sk', 'test')), true)
  })

  it('accepts a secret key in live mode, which production has to hold (T3-2)', () => {
    assert.equal(isStripeSecretKey(synthetic('sk', 'live')), true)
  })

  it('accepts a restricted key in test mode (T3-3)', () => {
    assert.equal(isStripeSecretKey(synthetic('rk', 'test')), true)
  })

  it('accepts a restricted key in live mode (T3-4)', () => {
    assert.equal(isStripeSecretKey(synthetic('rk', 'live')), true)
  })

  it('rejects keys of other kinds and malformed prefixes (T3-5)', () => {
    for (const value of [
      synthetic('pk', 'test'),
      synthetic('pk', 'live'),
      `whsec_${BODY}`,
      'sk_',
      synthetic('rk', 'foo'),
      synthetic('sk', 'prod'),
      '',
      ` ${synthetic('sk', 'test')}`,
    ]) {
      assert.equal(isStripeSecretKey(value), false, JSON.stringify(value))
    }
  })

  it('rejects whitespace, line endings and quotes copied in with the key (T3-9)', () => {
    const key = synthetic('sk', 'test')

    for (const value of [
      `${key}\n`,
      `${key}\r`,
      `${key}\r\n`,
      `${key} `,
      `"${key}"`,
      `'${key}'`,
      key.replace(BODY, 'SYNTHETIC notAkey'),
      'sk_test_',
      synthetic('SK', 'test'),
      synthetic('sk', 'TEST'),
    ]) {
      assert.equal(isStripeSecretKey(value), false, JSON.stringify(value))
    }
  })

  it('accepts the CI placeholder exactly as the workflow sets it (T3-8)', () => {
    const workflow = readFileSync(
      new URL('../../../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    )
    const placeholder = /^ +STRIPE_SECRET_KEY: (\S+)$/m.exec(workflow)?.[1]

    assert.ok(placeholder, 'STRIPE_SECRET_KEY not found in the CI workflow')
    assert.equal(isStripeSecretKey(placeholder), true, placeholder)
  })

  it('accepts the structurally valid placeholders of the deployment tooling (T3-8)', () => {
    // Non-functional values that SC-009's image build, smoke run, admin
    // commands and shell tests put in STRIPE_SECRET_KEY. They use underscores
    // after the mode, which is why the rule allows them.
    for (const value of [
      'sk_test_docker_build_only_not_a_real_key_0000',
      'sk_test_admin_command_not_a_real_key_0000',
      'sk_test_smoke_only_not_a_real_key_0000000',
      'sk_test_SECRETVALUE_must_never_be_printed',
      'sk_test_MUST_NOT_LEAVE_APP_ENV',
    ]) {
      assert.equal(isStripeSecretKey(value), true, value)
    }
  })
})

describe('the boot report for a rejected STRIPE_SECRET_KEY (T3-6)', () => {
  for (const [label, value] of [
    ['a publishable key', synthetic('pk', 'test')],
    ['an unknown mode', synthetic('rk', 'foo')],
    ['a key with a line ending', `${synthetic('sk', 'test')}\n`],
  ] as const) {
    it(`names the variable and the reason, never the value: ${label}`, () => {
      const result = schema.safeParse({ STRIPE_SECRET_KEY: value })

      assert.equal(result.success, false)
      if (result.success) return

      const report = formatEnvIssues(result.error)

      assert.match(report, /STRIPE_SECRET_KEY/)
      assert.ok(report.includes(STRIPE_SECRET_KEY_FORMAT_ERROR), report)
      assert.equal(report.includes(value.trim()), false, report)
      assert.equal(report.includes(BODY), false, report)
    })
  }
})

describe('isLiveStripeKey, unchanged by SC-033 (T3-7)', () => {
  it('recognises a restricted live key', () => {
    assert.equal(isLiveStripeKey(synthetic('rk', 'live')), true)
  })

  it('does not mistake a restricted test key for live', () => {
    assert.equal(isLiveStripeKey(synthetic('rk', 'test')), false)
  })

  it('keeps its behaviour for secret and publishable keys', () => {
    assert.equal(isLiveStripeKey(synthetic('sk', 'live')), true)
    assert.equal(isLiveStripeKey(synthetic('sk', 'test')), false)
    assert.equal(isLiveStripeKey(synthetic('pk', 'live')), true)
    assert.equal(isLiveStripeKey(synthetic('pk', 'test')), false)
  })
})

describe('key-format.ts', () => {
  it('imports nothing, so env.ts can depend on it without a cycle', () => {
    const source = readFileSync(
      new URL('./key-format.ts', import.meta.url),
      'utf8',
    )

    assert.doesNotMatch(source, /^\s*import\b/m)
    assert.doesNotMatch(source, /\brequire\(/)
  })
})
