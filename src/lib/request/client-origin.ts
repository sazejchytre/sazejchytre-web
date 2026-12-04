/**
 * Where a request came from: the one place that decides it (SC-018).
 *
 * THE PROBLEM. The application never talks to the visitor. A reverse proxy
 * does, and it passes the address on in a header. A header is only text, and a
 * visitor can send the same one. Its presence therefore proves nothing: Next
 * itself fills in `x-forwarded-for` from the socket when nobody sent it. What
 * makes a value trustworthy is the DEPLOYMENT: the application port accepts
 * connections from the proxy only, and the proxy replaces the header on every
 * request. The application cannot see that, so an operator states it once, in
 * `ClientOriginSource`, and nothing in a request can change it.
 *
 * THE SOURCES
 *
 *   `overwriting-proxy`  The proxy sets BOTH `X-Real-IP` and
 *                        `X-Forwarded-For` to the address of its own client,
 *                        replacing whatever arrived (`$remote_addr`). Both must
 *                        be present, hold exactly one address, and agree. A
 *                        proxy that appends produces a list, one that forgets a
 *                        header leaves the visitor's own value, and one that
 *                        sets neither leaves Next's socket address: each of
 *                        them fails a check here instead of being believed.
 *                        The country is unknown: such a proxy states none.
 *
 *   `cloudflare`         `CF-Connecting-IP` and `CF-IPCountry`. Only when the
 *                        origin accepts connections from Cloudflare alone.
 *
 *   `development`        No proxy. Every request is the same local visitor,
 *                        and headers are ignored. Refused in production.
 *
 * NO ANSWER IS AN ANSWER. When the address cannot be established the result
 * says so and why. It is never replaced by a random or request-derived value
 * (a fresh identity per request would be no limit at all) and never by a
 * constant (which would merge all such visitors). `originLimitKey` gives no
 * key, and the caller must refuse the action as it does when the limiter's
 * store is down. Under a working proxy no visitor ever sees this.
 *
 * Only `node:net`, so it runs under Node's type stripping in tests.
 */
import { BlockList, isIPv4, isIPv6 } from 'node:net'

export const CLIENT_ORIGIN_SOURCES = [
  'overwriting-proxy',
  'cloudflare',
  'development',
] as const

export type ClientOriginSource = (typeof CLIENT_ORIGIN_SOURCES)[number]

/**
 * Read the configured source. Production has no default: a server that was
 * not told whom to trust does not start. Elsewhere the default is
 * `development`.
 */
export const parseClientOriginSource = (
  value: string | undefined,
  production: boolean,
): ClientOriginSource => {
  // An empty value means "not set", as a blank line in an env file does.
  if (value === undefined || value === '') {
    if (production) {
      throw new Error(
        'CLIENT_ORIGIN_SOURCE is required in production (overwriting-proxy or cloudflare).',
      )
    }

    return 'development'
  }

  const source = CLIENT_ORIGIN_SOURCES.find((known) => known === value)

  if (source === undefined) {
    // The value is not repeated: it may be something pasted by mistake.
    throw new Error(
      `CLIENT_ORIGIN_SOURCE must be one of: ${CLIENT_ORIGIN_SOURCES.join(', ')}.`,
    )
  }

  if (production && source === 'development') {
    throw new Error(
      'CLIENT_ORIGIN_SOURCE=development is not accepted in production.',
    )
  }

  return source
}

/* -------------------------------------------------------------------------- */
/* Addresses                                                                  */
/* -------------------------------------------------------------------------- */

export type ClientAddress =
  | { readonly family: 4; readonly value: string }
  /** Always the eight groups in full, lower case, without leading zeros. */
  | { readonly family: 6; readonly value: string }

/** The eight 16-bit groups of a valid IPv6 address. */
const ipv6Groups = (text: string): number[] => {
  let source = text

  // A dotted tail is the last two groups.
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(source)

  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number) as [
      number,
      number,
      number,
      number,
    ]
    source = `${String(dotted[1])}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`
  }

  const [head = '', tail] = source.split('::')
  const groups = (part: string) => (part === '' ? [] : part.split(':'))
  const left = groups(head)
  const right = tail === undefined ? [] : groups(tail)
  const gap = Array.from({ length: 8 - left.length - right.length }, () => '0')

  return [...left, ...gap, ...right].map((group) => Number.parseInt(group, 16))
}

/**
 * One address in one spelling, or `null`.
 *
 * Accepts exactly what a proxy writes for a peer: a plain IPv4 or IPv6 address,
 * the latter in any valid notation. Not a list, a port, brackets, a zone, or
 * surrounding text. An IPv4-mapped IPv6 address is the IPv4 address, so one
 * visitor does not have two identities.
 */
export const parseClientAddress = (
  raw: string | null | undefined,
): ClientAddress | null => {
  if (typeof raw !== 'string') return null

  const text = raw.trim()

  if (isIPv4(text)) return { family: 4, value: text }
  // `isIPv6` accepts a zone (`fe80::1%eth0`), which names an interface of
  // whoever wrote it.
  if (!isIPv6(text) || text.includes('%')) return null

  const groups = ipv6Groups(text)
  const [g6 = 0, g7 = 0] = groups.slice(6)

  if (
    groups.slice(0, 5).every((group) => group === 0) &&
    groups[5] === 0xffff
  ) {
    return {
      family: 4,
      value: [g6 >> 8, g6 & 255, g7 >> 8, g7 & 255].join('.'),
    }
  }

  return {
    family: 6,
    value: groups.map((group) => group.toString(16)).join(':'),
  }
}

/** Ranges that cannot be a visitor on the public internet. */
const NOT_PUBLIC = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 3],
] as const) {
  NOT_PUBLIC.addSubnet(net, prefix, 'ipv4')
}
for (const [net, prefix] of [
  // Unspecified, loopback and the retired IPv4-compatible form.
  ['::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  NOT_PUBLIC.addSubnet(net, prefix, 'ipv6')
}

export const isPublicAddress = (address: ClientAddress): boolean =>
  !NOT_PUBLIC.check(address.value, address.family === 4 ? 'ipv4' : 'ipv6')

/** The network an address belongs to: /24 for IPv4, /64 for IPv6. */
const network = (address: ClientAddress): string =>
  address.family === 4
    ? `${address.value.split('.').slice(0, 3).join('.')}.0/24`
    : `${address.value.split(':').slice(0, 4).join(':')}::/64`

/**
 * The only form of an address that may be stored: the host part is dropped
 * (the last octet of IPv4, the last 64 bits of IPv6). The same network gives
 * the same text however the address was spelled.
 */
export const maskAddress = (address: ClientAddress): string => network(address)

/* -------------------------------------------------------------------------- */
/* Origin                                                                     */
/* -------------------------------------------------------------------------- */

export type UnknownOriginReason =
  /** The header the contract promises is not there. */
  | 'missing'
  /** More than one value: the proxy appends, or a visitor's value got through. */
  | 'list'
  /** Not an address. */
  | 'invalid'
  /** The two headers name different addresses. */
  | 'conflict'
  /** An internal address: the proxy or the socket, not a visitor. */
  | 'not-public'

export type ClientOrigin =
  | {
      readonly kind: 'address'
      readonly address: ClientAddress
      readonly country: string | null
    }
  /** `development` only. */
  | { readonly kind: 'local'; readonly country: null }
  | {
      readonly kind: 'unknown'
      readonly reason: UnknownOriginReason
      readonly country: null
    }

export type HeaderReader = { get(name: string): string | null }

const unknown = (reason: UnknownOriginReason): ClientOrigin => ({
  kind: 'unknown',
  reason,
  country: null,
})

/** Exactly one public address in a header, or the reason there is none. */
const single = (value: string | null): ClientAddress | UnknownOriginReason => {
  if (value === null || value.trim() === '') return 'missing'
  // Repeated header lines arrive joined with a comma, so this covers them too.
  if (value.includes(',')) return 'list'

  const address = parseClientAddress(value)

  if (address === null) return 'invalid'

  return isPublicAddress(address) ? address : 'not-public'
}

/** Cloudflare sends `XX` for unknown and `T1` for Tor. Neither is a place. */
const countryCode = (value: string | null): string | null => {
  const code = value?.trim().toUpperCase() ?? ''

  return /^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'T1' ? code : null
}

/**
 * Resolve the origin of one request under the configured source.
 *
 * Headers that the source does not name are never read, so no request content
 * can influence the result as long as the deployment keeps the contract.
 */
export const resolveClientOrigin = (
  headers: HeaderReader,
  source: ClientOriginSource,
): ClientOrigin => {
  switch (source) {
    case 'development':
      return { kind: 'local', country: null }

    case 'overwriting-proxy': {
      const real = single(headers.get('x-real-ip'))
      const forwarded = single(headers.get('x-forwarded-for'))

      // Whichever header is wrong, the request is not attributed: believing
      // the other one would let a visitor choose which of the two counts.
      if (typeof real === 'string') return unknown(real)
      if (typeof forwarded === 'string') return unknown(forwarded)
      if (real.value !== forwarded.value) return unknown('conflict')

      return { kind: 'address', address: real, country: null }
    }

    case 'cloudflare': {
      const address = single(headers.get('cf-connecting-ip'))

      if (typeof address === 'string') return unknown(address)

      return {
        kind: 'address',
        address,
        country: countryCode(headers.get('cf-ipcountry')),
      }
    }
  }
}

/**
 * What a request-rate limit counts by, or `null` when there is nothing to
 * count by and the action must be refused.
 *
 * IPv4: the address. IPv6: the /64 network, because one household holds the
 * whole network and could otherwise use a new address for every attempt. The
 * caller hashes the key before it leaves the process; it is never logged.
 */
export const originLimitKey = (origin: ClientOrigin): string | null => {
  switch (origin.kind) {
    case 'address':
      return origin.address.family === 4
        ? `v4:${origin.address.value}`
        : `v6:${network(origin.address)}`
    case 'local':
      return 'local'
    case 'unknown':
      return null
  }
}

/** What a security record may keep about the origin. */
export const originForRecord = (
  origin: ClientOrigin,
): { network: string | null; country: string | null } => ({
  network: origin.kind === 'address' ? maskAddress(origin.address) : null,
  country: origin.country,
})
