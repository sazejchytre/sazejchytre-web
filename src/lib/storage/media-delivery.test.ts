import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  canReadMedia,
  mediaStorageOptions,
  optimizerMayFetch,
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

describe('the image optimiser', () => {
  it('public: unchanged', () => {
    for (const source of ['/api/media/file/a.jpg', '/logo.png', null]) {
      assert.equal(optimizerMayFetch('public', source), true)
    }
  })

  for (const source of [
    '/api/media/file/a.jpg',
    '/api/media',
    '/API/media/file/a.jpg',
    '/api/Media/file/a.jpg',
    '//api/media/file/a.jpg',
    '/api//media/file/a.jpg',
    '/./api/media/file/a.jpg',
    '/x/../api/media/file/a.jpg',
    '/%61pi/media/file/a.jpg',
    '/api%2Fmedia%2Ffile%2Fa.jpg',
    '/api%252Fmedia%252Ffile%252Fa.jpg',
    '/%25252561pi/media/file/a.jpg',
    '/%2e/api/media/file/a.jpg',
    '/x/%2e%2e/api/media/file/a.jpg',
    '\\api\\media\\file\\a.jpg',
    '/api\\media/file/a.jpg',
    '/%5Capi/media/file/a.jpg',
    '/api/media/file/a.jpg?x=1',
    '/api/media/file/a.jpg#x',
    '/\tapi/media/file/a.jpg',
    '/api/media%00/file/a.jpg',
    'api/media/file/a.jpg',
    'http://127.0.0.1:3000/api/media/file/a.jpg',
    'https://cdn.example.com/media/a.jpg',
    '//cdn.example.com/media/a.jpg',
    '/%',
    '',
    null,
  ]) {
    it(`private: refuses ${JSON.stringify(source)}`, () => {
      assert.equal(optimizerMayFetch('private', source), false)
    })
  }

  it('private: other local images still work', () => {
    for (const source of [
      '/logo.png',
      '/_next/static/media/x.png',
      '/images/api/media.png',
      '/apimedia.png',
      '/api/mediafile.png',
    ]) {
      assert.equal(optimizerMayFetch('private', source), true, source)
    }
  })
})
