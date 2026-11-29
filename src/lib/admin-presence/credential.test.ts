import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'

import {
  checkAdministratorPassword,
  hashParameters,
  verifyStoredPassword,
} from './credential.ts'

const make = (password: string, iterations: number, keyLength: number) => {
  const salt = randomBytes(32).toString('hex')
  const hex = pbkdf2Sync(
    password,
    salt,
    iterations,
    keyLength,
    'sha256',
  ).toString('hex')

  return { salt, hex }
}

describe('verifyStoredPassword', () => {
  it('accepts the current format and only the right password', async () => {
    const { salt, hex } = make('correct horse battery staple', 600_000, 32)
    const hash = `pbkdf2-sha256-v1:${hex}`
    assert.equal(
      await verifyStoredPassword('correct horse battery staple', salt, hash),
      true,
    )
    assert.equal(
      await verifyStoredPassword('correct horse battery stapl', salt, hash),
      false,
    )
    assert.equal(
      await verifyStoredPassword(
        'correct horse battery staple',
        `${salt}0`,
        hash,
      ),
      false,
    )
  })

  it('accepts the legacy format', async () => {
    const { salt, hex } = make('legacy password here', 25_000, 512)
    assert.equal(
      await verifyStoredPassword('legacy password here', salt, hex),
      true,
    )
    assert.equal(
      await verifyStoredPassword('legacy password herE', salt, hex),
      false,
    )
  })

  it('is false, never throws, for anything malformed', async () => {
    for (const [password, salt, hash] of [
      [undefined, 'a', 'b'],
      ['p', null, 'b'],
      ['p', 'a', ''],
      ['p', '', 'b'],
      ['p', 'a', 'pbkdf2-sha256-v1:zz'],
      ['p', 'a', `pbkdf2-sha256-v1:${'0'.repeat(63)}`],
      ['p', 'a', 'e'.repeat(1024)],
    ] as const) {
      assert.equal(await verifyStoredPassword(password, salt, hash), false)
    }
  })

  it('reads the parameters from the prefix', () => {
    assert.deepEqual(hashParameters('pbkdf2-sha256-v1:ab'), {
      iterations: 600_000,
      keyLength: 32,
      hex: 'ab',
    })
    assert.deepEqual(hashParameters('ab'), {
      iterations: 25_000,
      keyLength: 512,
      hex: 'ab',
    })
  })
})

describe('checkAdministratorPassword', () => {
  it('refuses what Payload sign-in input would refuse, and more', () => {
    for (const password of [
      undefined,
      42,
      '',
      ' '.repeat(16),
      '\t'.repeat(30),
      'fifteen-chars-x',
      'x'.repeat(201),
    ]) {
      assert.equal(
        checkAdministratorPassword(password).ok,
        false,
        JSON.stringify(password),
      )
    }
    assert.equal(checkAdministratorPassword('sixteen-chars-xy').ok, true)
  })
})
