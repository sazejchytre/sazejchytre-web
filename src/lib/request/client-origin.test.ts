import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, it } from 'node:test'

import {
  type ClientOriginSource,
  isPublicAddress,
  maskAddress,
  originForRecord,
  originLimitKey,
  parseClientAddress,
  parseClientOriginSource,
  resolveClientOrigin,
} from './client-origin.ts'

const headers = (values: Record<string, string>) => new Headers(values)

const proxied = (address: string) =>
  headers({ 'x-real-ip': address, 'x-forwarded-for': address })

const resolve = (
  values: Record<string, string>,
  source: ClientOriginSource = 'overwriting-proxy',
) => resolveClientOrigin(headers(values), source)

describe('the configured source', () => {
  it('has no default in production', () => {
    for (const value of [undefined, '']) {
      assert.throws(() => parseClientOriginSource(value, true), /required/)
      assert.equal(parseClientOriginSource(value, false), 'development')
    }
  })

  it('refuses development in production', () => {
    assert.throws(
      () => parseClientOriginSource('development', true),
      /not accepted/,
    )
    assert.equal(parseClientOriginSource('development', false), 'development')
  })

  it('accepts the exact names only, and never repeats a wrong value', () => {
    for (const production of [true, false]) {
      for (const source of ['overwriting-proxy', 'cloudflare'] as const) {
        assert.equal(parseClientOriginSource(source, production), source)
      }
      for (const wrong of [
        'Cloudflare',
        'cloudflare ',
        'x-forwarded-for',
        'true',
        '*',
        'toString',
      ]) {
        assert.throws(
          () => parseClientOriginSource(wrong, production),
          (error: Error) => {
            assert.match(error.message, /must be one of/)
            assert.ok(!error.message.includes(`"${wrong}"`))
            return true
          },
          wrong,
        )
      }
    }
  })
})

describe('parseClientAddress', () => {
  const valid: [string, 4 | 6, string][] = [
    ['203.0.113.7', 4, '203.0.113.7'],
    [' 203.0.113.7 ', 4, '203.0.113.7'],
    ['2001:db8::1', 6, '2001:db8:0:0:0:0:0:1'],
    ['2001:0DB8:0000:0000:0000:0000:0000:0001', 6, '2001:db8:0:0:0:0:0:1'],
    ['2001:db8:0:0:1::', 6, '2001:db8:0:0:1:0:0:0'],
    ['2001:db8:1:2:3:4:5:6', 6, '2001:db8:1:2:3:4:5:6'],
    ['2001:db8:1:2:3:4:5::', 6, '2001:db8:1:2:3:4:5:0'],
    ['::1', 6, '0:0:0:0:0:0:0:1'],
    ['::', 6, '0:0:0:0:0:0:0:0'],
    ['64:ff9b::203.0.113.7', 6, '64:ff9b:0:0:0:0:cb00:7107'],
    ['::ffff:203.0.113.7', 4, '203.0.113.7'],
    ['::FFFF:cb00:7107', 4, '203.0.113.7'],
    ['0:0:0:0:0:ffff:203.0.113.7', 4, '203.0.113.7'],
  ]
  for (const [text, family, value] of valid) {
    it(`reads ${JSON.stringify(text)}`, () => {
      assert.deepEqual(parseClientAddress(text), { family, value })
    })
  }

  const invalid = [
    null,
    undefined,
    '',
    ' ',
    'unknown',
    '_hidden',
    '1.2.3',
    '1.2.3.4.5',
    '256.1.1.1',
    '01.2.3.4',
    '0x7f.0.0.1',
    '2130706433',
    '203.0.113.7:443',
    '[2001:db8::1]',
    '[2001:db8::1]:443',
    'fe80::1%eth0',
    '2001:db8::1::2',
    '2001:db8:1:2:3:4:5:6:7',
    '2001:db8:::1',
    'g001::1',
    '203.0.113.7, 198.51.100.1',
    'for=203.0.113.7',
    '203.0.113.7\u0000',
    '203.0.113.7/24',
    '٢٠٣.0.113.7',
  ]
  for (const text of invalid) {
    it(`refuses ${JSON.stringify(text)}`, () => {
      assert.equal(parseClientAddress(text), null)
    })
  }
})

describe('public addresses', () => {
  const publicOf = (text: string) => {
    const address = parseClientAddress(text)
    assert.ok(address, text)
    return isPublicAddress(address)
  }

  it('excludes internal and special ranges of both families', () => {
    for (const text of [
      '0.0.0.0',
      '10.0.2.100',
      '100.64.0.1',
      '100.127.255.255',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
    ]) {
      assert.equal(publicOf(text), false, text)
    }
  })

  it('keeps the neighbours of those ranges', () => {
    for (const text of [
      '9.255.255.255',
      '11.0.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '172.15.255.255',
      '172.32.0.1',
      '192.167.255.255',
      '223.255.255.255',
      '2001:db8::1',
      '2a00::1',
      '::ffff:203.0.113.7',
    ]) {
      assert.equal(publicOf(text), true, text)
    }
  })
})

describe('behind an overwriting proxy', () => {
  it('takes the one address both headers state', () => {
    assert.deepEqual(
      resolveClientOrigin(proxied('203.0.113.7'), 'overwriting-proxy'),
      {
        kind: 'address',
        address: { family: 4, value: '203.0.113.7' },
        country: null,
      },
    )
  })

  it('treats two spellings of one address as the same', () => {
    const origin = resolve({
      'x-real-ip': '2001:db8::1',
      'x-forwarded-for': '2001:DB8:0:0:0:0:0:1',
    })
    assert.equal(origin.kind, 'address')
  })

  const refused: [string, Record<string, string>, string][] = [
    ['no header at all', {}, 'missing'],
    ['only X-Forwarded-For', { 'x-forwarded-for': '203.0.113.7' }, 'missing'],
    ['only X-Real-IP', { 'x-real-ip': '203.0.113.7' }, 'missing'],
    [
      'an empty header',
      { 'x-real-ip': '', 'x-forwarded-for': '203.0.113.7' },
      'missing',
    ],
    [
      'an appending proxy',
      {
        'x-real-ip': '203.0.113.7',
        'x-forwarded-for': '198.51.100.9, 203.0.113.7',
      },
      'list',
    ],
    [
      'a repeated X-Real-IP',
      {
        'x-real-ip': '198.51.100.9, 203.0.113.7',
        'x-forwarded-for': '203.0.113.7',
      },
      'list',
    ],
    [
      'a proxy that overwrites one header only',
      { 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.9' },
      'conflict',
    ],
    [
      'text',
      { 'x-real-ip': 'unknown', 'x-forwarded-for': 'unknown' },
      'invalid',
    ],
    [
      'the socket address Next fills in',
      { 'x-real-ip': '10.0.2.100', 'x-forwarded-for': '10.0.2.100' },
      'not-public',
    ],
    [
      'loopback',
      { 'x-real-ip': '::1', 'x-forwarded-for': '::1' },
      'not-public',
    ],
  ]
  for (const [name, values, reason] of refused) {
    it(`does not attribute: ${name}`, () => {
      const origin = resolve(values)
      assert.deepEqual(origin, { kind: 'unknown', reason, country: null })
      assert.equal(originLimitKey(origin), null)
      assert.deepEqual(originForRecord(origin), {
        network: null,
        country: null,
      })
    })
  }

  it('ignores every other header a visitor can send', () => {
    const plain = resolveClientOrigin(
      proxied('203.0.113.7'),
      'overwriting-proxy',
    )
    const forged = resolve({
      'x-real-ip': '203.0.113.7',
      'x-forwarded-for': '203.0.113.7',
      'cf-connecting-ip': '198.51.100.9',
      'cf-ipcountry': 'DE',
      'true-client-ip': '198.51.100.9',
      'x-client-ip': '198.51.100.9',
      'x-vercel-forwarded-for': '198.51.100.9',
      'x-vercel-ip-country': 'DE',
      forwarded: 'for=198.51.100.9',
      'x-forwarded-host': '198.51.100.9',
      'user-agent': 'x',
      cookie: 'ip=198.51.100.9',
    })
    assert.deepEqual(forged, plain)
  })
})

describe('behind Cloudflare', () => {
  it('reads its own headers and nothing else', () => {
    assert.deepEqual(
      resolve(
        {
          'cf-connecting-ip': '203.0.113.7',
          'cf-ipcountry': 'cz',
          'x-real-ip': '198.51.100.9',
          'x-forwarded-for': '198.51.100.9',
        },
        'cloudflare',
      ),
      {
        kind: 'address',
        address: { family: 4, value: '203.0.113.7' },
        country: 'CZ',
      },
    )
  })

  it('has no country for unknown, Tor, or anything that is not a code', () => {
    for (const country of ['XX', 't1', '', 'CZE', 'C', '1A', 'CZ,DE']) {
      const origin = resolve(
        { 'cf-connecting-ip': '203.0.113.7', 'cf-ipcountry': country },
        'cloudflare',
      )
      assert.equal(origin.country, null, country)
    }
  })

  it('gives no country without an address', () => {
    const origin = resolve(
      {
        'cf-ipcountry': 'CZ',
        'x-real-ip': '203.0.113.7',
        'x-forwarded-for': '203.0.113.7',
      },
      'cloudflare',
    )
    assert.deepEqual(origin, {
      kind: 'unknown',
      reason: 'missing',
      country: null,
    })
  })
})

describe('development', () => {
  it('is one local visitor, whatever the headers say', () => {
    for (const values of [
      {},
      { 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.7' },
      { 'cf-connecting-ip': '203.0.113.7', 'cf-ipcountry': 'CZ' },
    ]) {
      const origin = resolve(values, 'development')
      assert.deepEqual(origin, { kind: 'local', country: null })
      assert.equal(originLimitKey(origin), 'local')
    }
  })
})

describe('limit keys', () => {
  const keyOf = (address: string) =>
    originLimitKey(resolveClientOrigin(proxied(address), 'overwriting-proxy'))

  it('separates visitors', () => {
    const keys = [
      '203.0.113.7',
      '203.0.113.8',
      '2001:db8:0:1::1',
      '2001:db8:0:2::1',
    ].map(keyOf)
    assert.equal(new Set(keys).size, keys.length)
    assert.ok(keys.every((key) => key !== null))
  })

  it('gives every spelling of one address the same key', () => {
    assert.equal(keyOf('::ffff:203.0.113.7'), keyOf('203.0.113.7'))
    assert.equal(keyOf('2001:db8::1'), keyOf('2001:0db8:0:0:0:0:0:0001'))
  })

  it('does not give a new key for each address of one IPv6 network', () => {
    const keys = new Set<string | null>()
    for (let host = 1; host <= 500; host += 1) {
      keys.add(keyOf(`2001:db8:0:1::${host.toString(16)}`))
    }
    assert.equal(keys.size, 1)
  })

  it('cannot be refreshed by a request that is not attributed', () => {
    const keys = new Set<string | null>()
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const invented = `198.51.100.${String(attempt)}`
      keys.add(originLimitKey(resolve({ 'x-forwarded-for': invented })))
      keys.add(
        originLimitKey(
          resolve({
            'x-real-ip': '203.0.113.7',
            'x-forwarded-for': `${invented}, 203.0.113.7`,
          }),
        ),
      )
      keys.add(originLimitKey(resolve({ 'user-agent': invented })))
    }
    assert.deepEqual([...keys], [null])
  })

  it('cannot be refreshed by a visitor behind a proxy that keeps the contract', () => {
    const keys = new Set<string | null>()
    for (let attempt = 0; attempt < 200; attempt += 1) {
      // What the visitor sends, and then what such a proxy does to it.
      const request = headers({
        'x-forwarded-for': `198.51.100.${String(attempt)}`,
        'x-real-ip': `198.51.100.${String(attempt)}`,
        'cf-connecting-ip': `198.51.100.${String(attempt)}`,
      })
      request.set('x-real-ip', '203.0.113.7')
      request.set('x-forwarded-for', '203.0.113.7')
      keys.add(
        originLimitKey(resolveClientOrigin(request, 'overwriting-proxy')),
      )
    }
    assert.deepEqual([...keys], ['v4:203.0.113.7'])
  })
})

describe('what may be stored', () => {
  const mask = (text: string) => {
    const address = parseClientAddress(text)
    assert.ok(address)
    return maskAddress(address)
  }

  it('drops the host part of both families', () => {
    assert.equal(mask('203.0.113.42'), '203.0.113.0/24')
    assert.equal(mask('::ffff:203.0.113.42'), '203.0.113.0/24')
    assert.equal(
      mask('2001:db8:85a3:8d3:1319:8a2e:370:7348'),
      '2001:db8:85a3:8d3::/64',
    )
  })

  it('reads the shortened notation as the groups it stands for', () => {
    assert.equal(mask('2001:db8::1'), '2001:db8:0:0::/64')
    assert.equal(mask('2001:db8::1'), mask('2001:db8:0:0:ffff::9'))
    assert.notEqual(mask('2001:db8::1'), mask('2001:db8:1::1'))
  })

  it('never contains the address itself', () => {
    const origin = resolveClientOrigin(
      proxied('203.0.113.42'),
      'overwriting-proxy',
    )
    assert.deepEqual(originForRecord(origin), {
      network: '203.0.113.0/24',
      country: null,
    })
  })
})

describe('one place', () => {
  /**
   * Files that still read an origin header themselves. They move to this
   * module once the files are free (SC-018, second step). Nothing may be
   * added; an entry that no longer applies must be removed.
   */
  const PENDING = [
    'src/lib/auth/actions.ts',
    'src/lib/auth/config.ts',
    'src/lib/auth/two-factor-actions.ts',
    'src/lib/forms/contact.ts',
    'src/lib/forms/newsletter.ts',
  ]
  const HEADER =
    /x-forwarded-for|x-real-ip|cf-connecting-ip|cf-ipcountry|true-client-ip|x-vercel-(?:forwarded-for|ip-)/i

  it('no other source file derives the address or country', () => {
    const root = process.cwd()
    const found: string[] = []
    for (const entry of readdirSync(join(root, 'src'), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !/\.(?:ts|tsx|mjs|js)$/.test(entry.name)) continue
      if (/\.(?:test|db-test)\.tsx?$/.test(entry.name)) continue
      const file = join(entry.parentPath, entry.name)
      const name = relative(root, file).split(sep).join('/')
      if (name === 'src/lib/request/client-origin.ts') continue
      // Comments may name a header; only code counts.
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
      if (HEADER.test(code)) found.push(name)
    }
    assert.deepEqual(found.sort(), PENDING)
  })
})
