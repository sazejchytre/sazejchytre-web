import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  R2ConfigError,
  explainR2Error,
  r2Endpoint,
  r2S3ClientConfig,
} from './r2-endpoint.ts'

const ID = '0123456789abcdef0123456789abcdef'

const refused = (run: () => unknown, value: string) =>
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof R2ConfigError)
    if (value.length > 3) assert.ok(!error.message.includes(value))
    return true
  })

describe('r2Endpoint', () => {
  it('builds the host of each jurisdiction', () => {
    assert.equal(
      r2Endpoint(ID, 'default'),
      `https://${ID}.r2.cloudflarestorage.com`,
    )
    assert.equal(
      r2Endpoint(ID, 'eu'),
      `https://${ID}.eu.r2.cloudflarestorage.com`,
    )
  })

  for (const value of [
    'fedramp',
    'EU',
    ' eu',
    'eu ',
    '',
    undefined,
    null,
    'eu.attacker',
    'constructor',
    ['eu'],
  ]) {
    it(`refuses the jurisdiction ${JSON.stringify(value)}`, () => {
      refused(() => r2Endpoint(ID, value as never), String(value))
    })
  }

  for (const value of [
    '',
    'ci',
    ID.toUpperCase(),
    ID.slice(1),
    `${ID}0`,
    `${ID.slice(1)}g`,
    `${ID}\n`,
    ` ${ID}`,
    `${ID.slice(1)}.`,
    'attacker.example/aaaaaaaaaaaaaaa',
    'user:pass@attacker.example/aaaaa',
    'a%2eb%2ec%2ed%2ee%2ef%2e0%2e1%2e',
    '０'.repeat(32),
    `${ID.slice(0, 31)}а`,
    undefined,
    null,
    [ID],
  ]) {
    it(`refuses the account ID ${JSON.stringify(value)}`, () => {
      refused(() => r2Endpoint(value as never, 'eu'), String(value))
    })
  }
})

describe('r2S3ClientConfig', () => {
  it('carries the endpoint and exactly the given key', () => {
    const credentials = { accessKeyId: 'key', secretAccessKey: 'secret' }

    assert.deepEqual(
      r2S3ClientConfig({ accountId: ID, jurisdiction: 'eu', credentials }),
      {
        region: 'auto',
        endpoint: `https://${ID}.eu.r2.cloudflarestorage.com`,
        credentials,
        forcePathStyle: true,
      },
    )
  })
})

describe('explainR2Error', () => {
  const names = {
    bucket: 'R2_DOCUMENTS_BUCKET',
    jurisdiction: 'R2_DOCUMENTS_JURISDICTION',
  }

  it('says where to look, without the original error', () => {
    for (const error of [
      { name: 'NoSuchBucket', message: 'secret-key-value' },
      { name: 'S3ServiceException', Code: 'PermanentRedirect', message: 'x' },
      { name: 'AuthorizationHeaderMalformed', message: 'secret-key-value' },
    ]) {
      const explained = explainR2Error(error, names)

      assert.ok(explained)
      assert.match(explained.message, /R2_DOCUMENTS_JURISDICTION/)
      assert.match(explained.message, /R2_DOCUMENTS_BUCKET/)
      assert.ok(!explained.message.includes('secret-key-value'))
      assert.equal(explained.cause, undefined)
    }
  })

  it('leaves other failures alone', () => {
    for (const error of [
      { name: 'NoSuchKey' },
      { name: 'AccessDenied' },
      new Error('network'),
      null,
      undefined,
      'NoSuchBucket',
    ]) {
      assert.equal(explainR2Error(error, names), null)
    }
  })
})
