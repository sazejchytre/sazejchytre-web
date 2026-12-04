/**
 * The baseline Content-Security-Policy (owner decision R9). PURE.
 *
 * Static: one value per group of paths, sent by `next.config.ts`. A policy
 * with nonces needs a value per request and is SC-012's later work.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHAT IT DOES, AND WHAT IT DOES NOT
 *
 * It decides where a page may load from, send to and be shown. Nothing may be
 * loaded from or sent to another origin. The one exception is pictures from
 * the media domain, in the administration.
 *
 * It does NOT stop a script injected into our own HTML. Next.js streams a page
 * as inline scripts whose content differs per page, so without a nonce
 * `script-src` needs `'unsafe-inline'`. A hash for `THEME_SCRIPT` would not
 * help: a browser that sees a hash ignores `'unsafe-inline'`, and the page
 * would stop working.
 *
 * `'unsafe-eval'` appears only in development, where React needs it.
 */

/** The public media domain (`R2_PUBLIC_BASE_URL` in production). */
export const MEDIA_ORIGIN = 'https://cdn.sazejchytre.cz'

type Policy = Readonly<Record<string, readonly string[]>>

const SELF = "'self'"
const NONE = "'none'"
const INLINE = "'unsafe-inline'"

const shared: Policy = {
  'default-src': [SELF],
  'object-src': [NONE],
  'base-uri': [SELF],
  'frame-ancestors': [NONE],
  'frame-src': [NONE],
  'form-action': [SELF],
  'connect-src': [SELF],
  'font-src': [SELF],
  'manifest-src': [SELF],
  'media-src': [SELF],
  'script-src': [SELF, INLINE],
  // No `onclick="…"` in any HTML.
  'script-src-attr': [NONE],
}

const PUBLIC: Policy = {
  ...shared,
  'img-src': [SELF, 'data:'],
  'worker-src': [NONE],
  // Style attributes set widths of bars. A `<style>` element is refused.
  'style-src': [SELF],
  'style-src-attr': [INLINE],
}

/** Payload writes `<style>` elements and previews a file before upload. */
const ADMIN: Policy = {
  ...shared,
  'img-src': [SELF, 'data:', 'blob:', MEDIA_ORIGIN],
  'worker-src': [SELF, 'blob:'],
  'style-src': [SELF, INLINE],
}

/** Data, not pages: nothing in an answer may load or run. */
const API: Policy = {
  'default-src': [NONE],
  'base-uri': [NONE],
  'form-action': [NONE],
  'frame-ancestors': [NONE],
}

export type PolicyName = 'public' | 'admin' | 'api'

const POLICIES: Readonly<Record<PolicyName, Policy>> = {
  public: PUBLIC,
  admin: ADMIN,
  api: API,
}

/**
 * What `next dev` needs on top: React's `eval`, hot reload over a socket, and
 * the `<style>` elements of the error overlay.
 */
const DEVELOPMENT: Policy = {
  'script-src': ["'unsafe-eval'"],
  'connect-src': ['ws:'],
  'style-src': [INLINE],
}

export const contentSecurityPolicy = (
  name: PolicyName,
  options: { development?: boolean } = {},
): string =>
  Object.entries(POLICIES[name])
    .map(([directive, sources]) =>
      [
        directive,
        ...sources,
        ...(options.development === true && name !== 'api'
          ? (DEVELOPMENT[directive] ?? []).filter(
              (source) => !sources.includes(source),
            )
          : []),
      ].join(' '),
    )
    .join('; ')

/**
 * The header blocks, in the order Next.js needs: when two blocks set the same
 * header for a path, the later one wins.
 */
export const cspHeaderBlocks = (options: { development?: boolean } = {}) =>
  (
    [
      ['/:path*', 'public'],
      ['/admin/:path*', 'admin'],
      ['/api/:path*', 'api'],
    ] as const
  ).map(([source, name]) => ({
    source,
    headers: [
      {
        key: 'Content-Security-Policy',
        value: contentSecurityPolicy(name, options),
      },
    ],
  }))
