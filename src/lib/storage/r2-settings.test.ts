import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseR2Settings } from './r2-settings.ts'

/** Synthetic values. The two buckets never share a key, here or anywhere. */
const PUBLIC = {
  R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  R2_BUCKET: 'media-bucket',
  R2_DOCUMENTS_BUCKET: 'documents-bucket',
  R2_MEDIA_JURISDICTION: 'default',
  R2_DOCUMENTS_JURISDICTION: 'eu',
  R2_MEDIA_ACCESS_KEY_ID: 'media-key-0001',
  R2_MEDIA_SECRET_ACCESS_KEY: 'media-secret-0001',
  R2_DOCUMENTS_ACCESS_KEY_ID: 'documents-key-0002',
  R2_DOCUMENTS_SECRET_ACCESS_KEY: 'documents-secret-0002',
  R2_MEDIA_ACCESS: 'public',
  R2_PUBLIC_BASE_URL: 'https://cdn.example.com',
} as const

const PRIVATE: Record<string, string | undefined> = {
  ...PUBLIC,
  R2_MEDIA_ACCESS: 'private',
  R2_PUBLIC_BASE_URL: undefined,
}

/** The variables a source is refused for. No message may repeat a value. */
const problemsOf = (
  change: Record<string, string | undefined>,
  base: Record<string, string | undefined> = PUBLIC,
): string[] => {
  const source = { ...base, ...change }
  const result = parseR2Settings(source)

  if (result.ok) return []

  for (const { message } of result.problems) {
    for (const [name, value] of Object.entries(source)) {
      if (value && value.trim().length > 8) {
        assert.ok(!message.includes(value.trim()), `${name} is in: ${message}`)
      }
    }
  }

  return result.problems.map(({ variable }) => variable)
}

describe('storage settings', () => {
  it('gives each bucket its own jurisdiction and key', () => {
    const result = parseR2Settings(PUBLIC)

    assert.ok(result.ok)
    assert.deepEqual(result.settings, {
      documents: {
        accountId: PUBLIC.R2_ACCOUNT_ID,
        name: 'documents-bucket',
        jurisdiction: 'eu',
        credentials: {
          accessKeyId: 'documents-key-0002',
          secretAccessKey: 'documents-secret-0002',
        },
      },
      media: {
        accountId: PUBLIC.R2_ACCOUNT_ID,
        name: 'media-bucket',
        jurisdiction: 'default',
        credentials: {
          accessKeyId: 'media-key-0001',
          secretAccessKey: 'media-secret-0001',
        },
        access: 'public',
        publicBaseUrl: 'https://cdn.example.com',
      },
    })
  })

  it('accepts private media without a public address', () => {
    const result = parseR2Settings(PRIVATE)

    assert.ok(result.ok)
    assert.equal(result.settings.media.access, 'private')
    assert.equal(result.settings.media.publicBaseUrl, null)
  })

  for (const variable of Object.keys(PUBLIC)) {
    for (const value of [undefined, '', '   ']) {
      it(`requires ${variable} (${JSON.stringify(value)})`, () => {
        assert.ok(problemsOf({ [variable]: value }).includes(variable))
      })
    }
  }

  it('reads own values only', () => {
    const inherited = Object.create(PUBLIC) as Record<string, string>

    assert.equal(parseR2Settings(inherited).ok, false)
  })

  it('reports every problem at once', () => {
    const result = parseR2Settings({})

    assert.ok(!result.ok)
    // All but the public address, which is required only for public media.
    assert.deepEqual(
      [...new Set(result.problems.map(({ variable }) => variable))].sort(),
      Object.keys(PUBLIC)
        .filter((variable) => variable !== 'R2_PUBLIC_BASE_URL')
        .sort(),
    )
  })

  for (const variable of [
    'R2_MEDIA_JURISDICTION',
    'R2_DOCUMENTS_JURISDICTION',
    'R2_MEDIA_ACCESS',
  ]) {
    for (const value of ['EU', ' eu', 'Public', 'public ', 'none', 'true']) {
      it(`refuses ${variable}=${JSON.stringify(value)}`, () => {
        assert.ok(problemsOf({ [variable]: value }).includes(variable))
      })
    }
  }

  it('refuses a malformed account ID', () => {
    for (const value of [
      'ci',
      PUBLIC.R2_ACCOUNT_ID.slice(1),
      'ABCDEF0123456789ABCDEF0123456789',
      `${PUBLIC.R2_ACCOUNT_ID}.evil.example`,
    ]) {
      assert.deepEqual(problemsOf({ R2_ACCOUNT_ID: value }), ['R2_ACCOUNT_ID'])
    }
  })

  it('refuses a key or secret shared by the two buckets, in every NODE_ENV', () => {
    for (const NODE_ENV of ['production', 'test', 'development', undefined]) {
      for (const [documents, media] of [
        ['R2_DOCUMENTS_ACCESS_KEY_ID', 'R2_MEDIA_ACCESS_KEY_ID'],
        ['R2_DOCUMENTS_SECRET_ACCESS_KEY', 'R2_MEDIA_SECRET_ACCESS_KEY'],
      ] as const) {
        for (const value of [PUBLIC[media], PUBLIC[media].toUpperCase()]) {
          assert.deepEqual(problemsOf({ NODE_ENV, [documents]: value }), [
            documents,
          ])
        }
      }
    }
  })

  it('refuses one bucket for both, also by a difference of case or space', () => {
    for (const value of ['media-bucket', 'Media-Bucket', ' media-bucket ']) {
      assert.ok(
        problemsOf({ R2_DOCUMENTS_BUCKET: value }).includes(
          'R2_DOCUMENTS_BUCKET',
        ),
        value,
      )
    }
  })

  it('refuses the old shared key instead of ignoring it', () => {
    assert.deepEqual(problemsOf({ R2_ACCESS_KEY_ID: 'old-shared-key' }), [
      'R2_ACCESS_KEY_ID',
    ])
    assert.deepEqual(
      problemsOf({ R2_SECRET_ACCESS_KEY: 'old-shared-secret' }),
      ['R2_SECRET_ACCESS_KEY'],
    )
  })

  it('refuses placeholders and stray spaces in names and keys', () => {
    for (const variable of [
      'R2_BUCKET',
      'R2_MEDIA_SECRET_ACCESS_KEY',
      'R2_DOCUMENTS_ACCESS_KEY_ID',
    ]) {
      for (const value of ['changeme', 'TODO', 'xxxx', ' value-with-space ']) {
        assert.ok(problemsOf({ [variable]: value }).includes(variable), value)
      }
    }
  })

  for (const value of [
    'http://cdn.example.com',
    'https://cdn.example.com/',
    'https://cdn.example.com/media/',
    'cdn.example.com',
    '/media',
    'https://user:secret-password@cdn.example.com',
    'https://cdn.example.com?x',
    'https://cdn.example.com#x',
    'https://pub-0123456789abcdef.r2.dev',
    'https://R2.DEV',
    'https://pub-1.r2.dev.',
    'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
    'https://0123456789abcdef0123456789abcdef.eu.r2.cloudflarestorage.com',
    'javascript:alert(1)',
  ]) {
    it(`refuses the public address ${value}`, () => {
      assert.deepEqual(problemsOf({ R2_PUBLIC_BASE_URL: value }), [
        'R2_PUBLIC_BASE_URL',
      ])
    })
  }

  it('accepts a path, and a host that only resembles the provider', () => {
    for (const value of [
      'https://cdn.example.com/files',
      'https://notr2.dev',
      'https://r2.dev.example.com',
    ]) {
      assert.deepEqual(problemsOf({ R2_PUBLIC_BASE_URL: value }), [], value)
    }
  })

  it('refuses a public address for private media', () => {
    assert.deepEqual(
      problemsOf({ R2_PUBLIC_BASE_URL: 'https://cdn.example.com' }, PRIVATE),
      ['R2_PUBLIC_BASE_URL'],
    )
  })
})
