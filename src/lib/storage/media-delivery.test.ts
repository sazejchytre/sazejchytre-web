import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  canReadMedia,
  mediaStorageOptions,
  privateMediaHeaders,
} from './media-delivery.ts'
import type { R2Settings } from './r2-settings.ts'

const ID = '0123456789abcdef0123456789abcdef'

const bucket = {
  accountId: ID,
  name: 'media-bucket',
  jurisdiction: 'eu',
  credentials: { accessKeyId: 'media-key', secretAccessKey: 'media-secret' },
} as const

const open: R2Settings['media'] = {
  ...bucket,
  access: 'public',
  publicBaseUrl: 'https://cdn.example.com',
}

const closed: R2Settings['media'] = {
  ...bucket,
  access: 'private',
  publicBaseUrl: null,
}

describe('the media storage options', () => {
  it('public: the address on the media domain, as before', () => {
    const { collections, bucket: name, config } = mediaStorageOptions(open)
    const { media } = collections

    assert.equal(name, 'media-bucket')
    assert.equal(media.prefix, 'media')
    assert.ok('generateFileURL' in media)
    assert.equal(media.disablePayloadAccessControl, true)
    assert.equal(
      media.generateFileURL({ filename: 'a.jpg', prefix: 'media' }),
      'https://cdn.example.com/media/a.jpg',
    )
    assert.equal(config.endpoint, `https://${ID}.eu.r2.cloudflarestorage.com`)
    assert.deepEqual(config.credentials, bucket.credentials)
  })

  it('private: through the application, with no address and no signed link', () => {
    const { media } = mediaStorageOptions(closed).collections

    assert.deepEqual(media, { prefix: 'media', signedDownloads: false })
  })
})

describe('who may read media', () => {
  it('public: everyone', () => {
    for (const user of [null, undefined, {}, { collection: 'users' }]) {
      assert.equal(canReadMedia('public', user), true)
    }
  })

  it('private: an administrator, and nobody else', () => {
    assert.equal(canReadMedia('private', { collection: 'users' }), true)
    for (const user of [
      null,
      undefined,
      {},
      { collection: 'customers' },
      { collection: '' },
      { collection: 'Users' },
    ]) {
      assert.equal(canReadMedia('private', user), false, JSON.stringify(user))
    }
  })
})

describe('headers of a privately delivered file', () => {
  it('forbid every copy', () => {
    const headers = privateMediaHeaders(
      new Headers({
        'Cache-Control': 'public, max-age=31536000, immutable',
        Vary: 'Accept-Encoding',
        'Content-Type': 'image/png',
      }),
    )

    assert.equal(headers.get('cache-control'), 'private, no-store')
    assert.equal(headers.get('vary'), 'Accept-Encoding, Cookie, Authorization')
    assert.equal(headers.get('x-robots-tag'), 'noindex, nofollow')
    assert.equal(headers.get('content-type'), 'image/png')
  })
})
