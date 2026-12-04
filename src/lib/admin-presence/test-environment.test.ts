import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { assertTestEnvironment } from './test-environment.ts'

describe('assertTestEnvironment', () => {
  it('accepts unset, empty, test and development', () => {
    for (const value of [undefined, '', 'test', 'development']) {
      assert.doesNotThrow(() => assertTestEnvironment(value), String(value))
    }
  })

  it('refuses production and every other value', () => {
    for (const value of [
      'production',
      'Production',
      ' production',
      'staging',
      'prod',
      'TEST',
    ]) {
      assert.throws(() => assertTestEnvironment(value), /Refusing/, value)
    }
  })
})
