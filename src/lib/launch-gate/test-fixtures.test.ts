import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { PLACEHOLDER_ENV } from './test-fixtures.ts'

/** The `env:` block of the CI job, as written in the workflow. */
const ciEnvironment = (): Record<string, string> => {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8')
  const block = workflow.slice(
    workflow.indexOf('\n    env:\n'),
    workflow.indexOf('\n    steps:'),
  )

  return Object.fromEntries(
    [...block.matchAll(/^ {6}([A-Z0-9_]+): (.+)$/gm)].map((match) => [
      match[1] as string,
      (match[2] as string).replace(/^'(.*)'$/, '$1').trim(),
    ]),
  )
}

describe('the synthetic environment', () => {
  it('is exactly the one CI builds with', () => {
    const ci = ciEnvironment()

    assert.ok(Object.keys(ci).length > 20, 'the workflow was not understood')
    assert.deepEqual({ ...PLACEHOLDER_ENV }, ci)
  })

  it('names no launch mode, so each user of it states one or gets PRIVATE', () => {
    assert.equal('LAUNCH_MODE' in PLACEHOLDER_ENV, false)
  })

  it('reaches no real service', () => {
    // No production database, no live payment key, no real accounting.
    assert.match(PLACEHOLDER_ENV.DATABASE_URL ?? '', /@127\.0\.0\.1:/)
    for (const [name, value] of Object.entries(PLACEHOLDER_ENV)) {
      assert.doesNotMatch(value, /_live_|neon\.tech|r2\.dev/, name)
    }
    assert.notEqual(PLACEHOLDER_ENV.ACCOUNTING_PROVIDER, 'FAKTUROID')
  })
})
