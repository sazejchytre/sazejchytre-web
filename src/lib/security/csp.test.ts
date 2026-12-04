import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

import {
  contentSecurityPolicy,
  cspHeaderBlocks,
  MEDIA_ORIGIN,
  type PolicyName,
} from './csp.ts'

const NAMES: readonly PolicyName[] = ['public', 'admin', 'api']

const parse = (value: string): Map<string, string[]> =>
  new Map(
    value.split('; ').map((part) => {
      const [directive = '', ...sources] = part.split(' ')

      return [directive, sources]
    }),
  )

describe('the Content-Security-Policy', () => {
  it('holds the base rules everywhere', () => {
    for (const name of NAMES) {
      const policy = parse(contentSecurityPolicy(name))
      const of = (directive: string) =>
        policy.get(directive) ?? policy.get('default-src')

      assert.deepEqual(of('object-src'), ["'none'"], name)
      assert.deepEqual(policy.get('frame-ancestors'), ["'none'"], name)
      assert.ok(
        ["'self'", "'none'"].includes(policy.get('base-uri')?.join(' ') ?? ''),
        name,
      )
      assert.ok(
        ["'self'", "'none'"].includes(
          policy.get('form-action')?.join(' ') ?? '',
        ),
        name,
      )
    }
  })

  it('names each directive once', () => {
    for (const name of NAMES) {
      const directives = contentSecurityPolicy(name)
        .split('; ')
        .map((part) => part.split(' ')[0])

      assert.equal(new Set(directives).size, directives.length, name)
    }
  })

  it('allows no eval, no wildcard and no scheme wider than it needs', () => {
    for (const name of NAMES) {
      const value = contentSecurityPolicy(name)

      assert.doesNotMatch(value, /unsafe-eval|wasm-unsafe|unsafe-hashes/, name)
      assert.doesNotMatch(value, /\*|\bhttps?:(?:\s|;|$)|\bws:|\bwss:/, name)
    }
  })

  it('lets nothing leave for another origin', () => {
    for (const name of NAMES) {
      const policy = parse(contentSecurityPolicy(name))

      for (const directive of ['connect-src', 'form-action', 'frame-src']) {
        const sources = policy.get(directive) ??
          policy.get('default-src') ?? ['missing']

        for (const source of sources) {
          assert.ok(
            ["'self'", "'none'"].includes(source),
            `${name} ${directive} ${source}`,
          )
        }
      }
    }
  })

  it('names one other origin, for pictures in the administration', () => {
    for (const name of NAMES) {
      const found = [...contentSecurityPolicy(name).matchAll(/https:[^\s;]+/g)]

      assert.deepEqual(
        found.map(([origin]) => origin),
        name === 'admin' ? [MEDIA_ORIGIN] : [],
        name,
      )
    }
  })

  it('has no style element and no worker on public pages', () => {
    const policy = parse(contentSecurityPolicy('public'))

    assert.deepEqual(policy.get('style-src'), ["'self'"])
    assert.deepEqual(policy.get('style-src-attr'), ["'unsafe-inline'"])
    assert.deepEqual(policy.get('worker-src'), ["'none'"])
    assert.deepEqual(policy.get('script-src-attr'), ["'none'"])
  })

  it('does not mix a hash or nonce with unsafe-inline', () => {
    for (const name of NAMES) {
      assert.doesNotMatch(
        contentSecurityPolicy(name),
        /'(?:sha(?:256|384|512)|nonce)-/,
        name,
      )
    }
  })

  it('is wider in development only, and never for the API', () => {
    assert.match(
      contentSecurityPolicy('public', { development: true }),
      /'unsafe-eval'/,
    )
    assert.equal(
      contentSecurityPolicy('api', { development: true }),
      contentSecurityPolicy('api'),
    )
  })
})

describe('the header blocks', () => {
  it('end with the narrower paths, so they win', () => {
    assert.deepEqual(
      cspHeaderBlocks().map((block) => block.source),
      ['/:path*', '/admin/:path*', '/api/:path*'],
    )
  })

  it('are enforced, and development is the only exception', () => {
    const config = readFileSync(
      path.join(process.cwd(), 'next.config.ts'),
      'utf8',
    )

    assert.match(
      config,
      /\.\.\.cspHeaderBlocks\(\{\s*development: process\.env\.NODE_ENV === 'development',?\s*\}\)/,
    )
    assert.doesNotMatch(config, /Report-Only/)

    for (const block of cspHeaderBlocks()) {
      assert.deepEqual(
        block.headers.map((header) => header.key),
        ['Content-Security-Policy'],
      )
    }
  })
})
