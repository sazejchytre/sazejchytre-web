/**
 * What a deployment SHOULD answer to each probe, and whether what it did
 * answer matches. Used by `src/scripts/verify-launch-gate.ts`; kept here,
 * dependency-free, so the rules are unit-tested rather than trusted.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHO ANSWERED
 *
 * Every response the gate handles carries `x-launch-gate-seen: 1`
 * (`proxy-handler.ts` sets it on everything it passes or refuses). A response
 * without it is read as produced in front of the application: by a reverse
 * proxy. That is the only way to tell "the proxy refused /admin" from "the
 * application answered /admin with a status that happens to be 403", and the
 * difference is the whole point of a proxy restriction: an endpoint the
 * application answered is an endpoint the client could reach.
 *
 * The inference has limits. The application also answers without the marker
 * where the gate does not run: the build assets under `/_next/static`, and the
 * framework's canonical-path redirects. And it holds only while the reverse
 * proxy passes the marker through and does not replace application responses
 * with its own. See `docs/DEPLOYMENT.md`, "What the check cannot see".
 *
 * ──────────────────────────────────────────────────────────────────────────
 * TARGETS AND POLICIES
 *
 *   target `app`    the script talks to the application directly (the
 *                   container port). Every response must be the
 *                   application's, as the gate decides it. A proxy answer
 *                   here is a misconfiguration.
 *   target `proxy`  the script talks to the public host, through the
 *                   reverse proxy, with one of these policies:
 *     `none`        the client is allowed everywhere (an allowlisted
 *                   address): exactly as `app`.
 *     `admin`       the SC-009 policy for administration: `/admin` and the
 *                   Payload REST API must be refused BY THE PROXY. The
 *                   application answering any of them is a failure, whatever
 *                   the status. Cron routes may be refused by the proxy, or
 *                   reach the application, which must then refuse the
 *                   anonymous probe (the scheduler may call the container
 *                   directly). Everything else must reach the application:
 *                   a proxy that also refuses public pages is not this
 *                   policy.
 *     `site`        a non-public host (staging, a closed production): every
 *                   path, cron, build assets and the image optimiser included,
 *                   must be refused by the proxy; only the health check must
 *                   reach the application.
 *
 * A proxy refusal counts only as 401, 403 or 404 without the gate marker. A
 * proxy that answers 200, 500 or a redirect for a restricted path fails. For
 * a build asset and the image optimiser only 401 or 403 counts: a 404 is also
 * what the application answers for a file it does not have.
 *
 * A cron route reached anonymously must give its own refusal for the method
 * (`cronRejectionStatus`). Any other answer fails.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * REDIRECTS
 *
 * The expectation belongs to the request that was sent. A redirect is judged
 * as the answer to it, except for the two the framework issues on its own for
 * a path the application is expected to be reached on (`followUp`).
 *
 * On a route the gate passes, a redirect is never counted as the route
 * working. The application also redirects inside a successful response (a
 * refresh element, or the framework's redirect digest in a streamed body), so
 * both forms are read (`softRedirects`). Those listed in
 * `EXPECTED_REDIRECTS` are accepted and reported apart; any other fails.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHAT DOES NOT COUNT AS EVIDENCE
 *
 * A path the gate passes and the application answers with a 5xx is not
 * evidence that the path works: it is reported separately (`serverError`),
 * never as "as expected". A path the gate must refuse that answers anything
 * other than the gate's own refusal, a 5xx included, is a mismatch.
 *
 * Nor is an answer other than the one a working route gives:
 *
 *   - the health check must report a healthy application. Anything else, a
 *     5xx included, is a mismatch that cannot be tolerated;
 *   - a page or document with a fixed address must answer 200
 *     (`FIXED_ADDRESSES`). A 4xx is accepted only where the probe uses a
 *     sample address or an anonymous API call;
 *   - the account area and the admin panel must send an anonymous visitor to
 *     sign in (`EXPECTED_REDIRECTS`). Showing the page is a mismatch.
 */
import { decide } from './decide.ts'
import { resolveLaunchMode, type LaunchMode } from './modes.ts'
import { payloadApiAccess } from './payload-api.ts'
import { classifyPath } from './routes.ts'

export const VERIFICATION_TARGETS = ['app', 'proxy'] as const
export type VerificationTarget = (typeof VERIFICATION_TARGETS)[number]

export const PROXY_POLICIES = ['none', 'admin', 'site'] as const
export type ProxyPolicy = (typeof PROXY_POLICIES)[number]

/** How a probe is sent: as a document, as the Next client, or as a Server Action. */
export type ProbeKind = 'plain' | 'rsc' | 'prefetch' | 'action'

export type ProbeCategory =
  | 'health'
  | 'cron'
  | 'administration'
  | 'payload-api'
  | 'public'
  | 'accounts'
  | 'payments'
  | 'preview'
  | 'images'
  | 'framework'
  | 'development'
  | 'unknown'

/**
 * Methods `src/app/(payload)/api/[...slug]/route.ts` exports (HEAD is
 * derived from GET). Any other method is answered 405 by the framework,
 * after the gate passed it.
 */
const PAYLOAD_API_METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PATCH',
  'DELETE',
  'OPTIONS',
])

const STATUS_BY_REASON: Readonly<Record<string, number>> = {
  private: 503,
  'private-robots': 200,
  'not-found': 404,
  method: 405,
}

/** What a reverse proxy may answer when it refuses a request. */
export const PROXY_REFUSAL_STATUSES: readonly number[] = [401, 403, 404]

/**
 * The same for a build asset and the image optimiser, where a 404 does not
 * show who answered.
 */
export const ASSET_REFUSAL_STATUSES: readonly number[] = [401, 403]

/** Where the build's client assets are served. The gate does not run there. */
const ASSET_PREFIX = '/_next/static/'

/** The framework's image optimiser. It reads local files on the server. */
const IMAGE_PATH = '/_next/image'

const isBuildResource = (pathname: string): boolean =>
  pathname.startsWith(ASSET_PREFIX) ||
  pathname === IMAGE_PATH ||
  pathname.startsWith(`${IMAGE_PATH}/`)

export type ExpectedRedirect = {
  /** The path it must lead to, on the same origin. */
  to: string
  /** Query parameters the destination may carry, besides `_rsc`. */
  parameters: readonly string[]
}

/**
 * The redirects the application sends an anonymous visitor, by the path asked
 * for. Add one only with the code that issues it: `verification.test.ts` holds
 * the account entry to the pages under `src/app`.
 *
 * The admin panel's own first-account form is deliberately absent: a redirect
 * there means the deployment has no administrator yet (`docs/DEPLOYMENT.md`).
 */
export const EXPECTED_REDIRECTS: readonly (ExpectedRedirect & {
  from: RegExp
})[] = [
  {
    from: /^\/ucet(?:\/doklady|\/zabezpeceni)?$/,
    to: '/prihlaseni',
    parameters: [],
  },
  {
    from: /^\/admin(?:\/(?!(?:login|create-first-user)$).+)?$/,
    to: '/admin/login',
    parameters: ['redirect'],
  },
]

/**
 * Addresses with nothing variable in them: wherever the gate passes one, a
 * GET or HEAD must be answered 200. `verification.test.ts` holds this list to
 * the pages and documents under `src/app`.
 */
export const FIXED_ADDRESSES: ReadonlySet<string> = new Set([
  '/',
  '/admin/login',
  '/cenik',
  '/cookies',
  '/historie',
  '/kontakt',
  '/llms.txt',
  '/metodika',
  '/obchodni-podminky',
  '/obnova-hesla',
  '/ochrana-osobnich-udaju',
  '/overeni-emailu',
  '/predplatne',
  '/prihlaseni',
  '/prihlaseni/dvoufazove',
  '/registrace',
  '/robots.txt',
  '/sitemap.xml',
  '/zapomenute-heslo',
])

const isRead = (method: string): boolean =>
  ['GET', 'HEAD'].includes(method.toUpperCase())

/**
 * What a cron route answers a caller without the bearer secret. GET, and HEAD
 * which the framework derives from it, reach the handler, which refuses with
 * 404; OPTIONS is the framework's own empty 204; no other method is exported,
 * so 405. `verification.test.ts` holds the route files to this.
 */
export const cronRejectionStatus = (method: string): number => {
  switch (method.toUpperCase()) {
    case 'GET':
    case 'HEAD':
      return 404
    case 'OPTIONS':
      return 204
    default:
      return 405
  }
}

/** The application's answer, as the gate decides it. */
export type AppExpectation =
  /** The health check, which must report a healthy application. */
  | { kind: 'health'; body: boolean }
  | {
      kind: 'pass'
      /** The only status that shows the route works. */
      status?: number
      redirect?: ExpectedRedirect
      /**
       * Without the redirect, the route let an anonymous visitor in. A
       * prefetch is exempt: it carries the shell of the page, not the page.
       */
      redirectRequired?: boolean
    }
  | { kind: 'refused'; status: number; reason: string }
  /** Refused by the framework after the gate passed it (e.g. 405). */
  | { kind: 'framework'; status: number }
  /** A cron route refusing an anonymous caller, after the gate passed it. */
  | { kind: 'cron-rejection'; status: number }

export type Expectation =
  | { by: 'app'; app: AppExpectation }
  | { by: 'proxy'; statuses: readonly number[] }
  /** Either a proxy refusal or the application's answer as given. */
  | { by: 'either'; app: AppExpectation }

export type Observation = {
  status: number
  /** `x-launch-gate`, the refusal reason, or null. */
  gate: string | null
  /** `x-launch-gate-seen` was present: the application answered. */
  seen: boolean
  /** `cache-control`, for the REST cache rule. */
  cacheControl: string | null
  /** `location`, or null. */
  location: string | null
  /** Where the answer redirects other than by status: see `softRedirects`. */
  softRedirects: readonly string[]
  /** For the health check: does the body report a healthy application? */
  healthy?: boolean
}

/** Reads the body of `src/app/healthz/route.ts`. */
export const reportsHealthy = (body: string): boolean => {
  try {
    const report: unknown = JSON.parse(body)

    return (
      typeof report === 'object' &&
      report !== null &&
      'status' in report &&
      report.status === 'ok' &&
      'database' in report &&
      report.database === 'up'
    )
  } catch {
    return false
  }
}

export type Verdict =
  | {
      ok: true
      serverError: boolean
      note: string
      /** Set for an expected redirect: where it leads. */
      redirect?: string
    }
  | { ok: false; note: string }

const PAGE_DATA = /^\/_next\/data\/[^/]+\/(.+)\.json$/

/**
 * The path the server classifies: dot segments resolved, and a page-data
 * request read as the page it names, as Next does.
 */
export const normalisedPath = (rawPath: string): string => {
  // Concatenated: `new URL('//x', base)` would read `//x` as a host.
  const { pathname } = new URL(`http://verification.invalid${rawPath}`)
  const page = PAGE_DATA.exec(pathname)?.[1]

  if (page === undefined) return pathname

  return page === 'index' ? '/' : `/${page}`
}

export const probeCategory = (pathname: string): ProbeCategory => {
  const rule = classifyPath(pathname)

  if (rule === undefined) return 'unknown'
  if (rule.name === 'health') return 'health'
  if (rule.area === 'operations') return 'cron'
  if (rule.name === 'payload-api') return 'payload-api'
  if (rule.area === 'administration') return 'administration'

  return rule.area
}

/** Administration in the policy sense: the panel and the REST API. */
const isAdministrative = (category: ProbeCategory): boolean =>
  category === 'administration' || category === 'payload-api'

const spellsPreview = (pathname: string): boolean => {
  try {
    return /^\/+nahled/i.test(decodeURIComponent(pathname))
  } catch {
    return false
  }
}

export const appExpectation = (
  mode: LaunchMode,
  method: string,
  pathname: string,
): AppExpectation => {
  const decision = decide({ mode, method, pathname, development: false })

  if (decision.action === 'refuse') {
    return {
      kind: 'refused',
      status: STATUS_BY_REASON[decision.reason] ?? 0,
      reason: decision.reason,
    }
  }

  if (decision.rule?.name === 'health' && isRead(method)) {
    return { kind: 'health', body: method.toUpperCase() === 'GET' }
  }

  if (decision.rule?.name === 'cron') {
    return { kind: 'cron-rejection', status: cronRejectionStatus(method) }
  }

  if (decision.rule?.name === 'payload-api') {
    if (!PAYLOAD_API_METHODS.has(method.toUpperCase())) {
      return { kind: 'framework', status: 405 }
    }

    if (payloadApiAccess(mode, method, pathname) === 'administrator-only') {
      // The probes are anonymous: the REST guard refuses them.
      return { kind: 'refused', status: 503, reason: 'private' }
    }
  }

  // The gate knows the previews by their own spelling. Any other that the
  // framework could resolve to one must find nothing behind it.
  if (
    decision.rule === undefined &&
    isRead(method) &&
    spellsPreview(pathname)
  ) {
    return { kind: 'framework', status: 404 }
  }

  const redirect = EXPECTED_REDIRECTS.find((rule) => rule.from.test(pathname))

  if (redirect !== undefined) {
    return {
      kind: 'pass',
      redirect: { to: redirect.to, parameters: redirect.parameters },
      // Pages answer a GET. A HEAD answer has no body to carry a redirect.
      ...(method.toUpperCase() === 'GET' && { redirectRequired: true }),
    }
  }

  return FIXED_ADDRESSES.has(pathname) && isRead(method)
    ? { kind: 'pass', status: 200 }
    : { kind: 'pass' }
}

export const expectationFor = ({
  mode: configured,
  method,
  rawPath,
  target,
  policy,
}: {
  mode: unknown
  method: string
  rawPath: string
  target: VerificationTarget
  policy: ProxyPolicy
}): Expectation => {
  const mode = resolveLaunchMode(configured)
  const pathname = normalisedPath(rawPath)
  const category = probeCategory(pathname)
  const app = appExpectation(mode, method, pathname)

  if (target === 'app' || policy === 'none') {
    return { by: 'app', app }
  }

  if (policy === 'site') {
    if (category === 'health') return { by: 'app', app }

    return {
      by: 'proxy',
      statuses: isBuildResource(pathname)
        ? ASSET_REFUSAL_STATUSES
        : PROXY_REFUSAL_STATUSES,
    }
  }

  // policy === 'admin'
  if (isAdministrative(category)) {
    return { by: 'proxy', statuses: PROXY_REFUSAL_STATUSES }
  }
  if (category === 'cron') return { by: 'either', app }

  return { by: 'app', app }
}

const isProxyRefusal = (
  observed: Observation,
  statuses: readonly number[],
): boolean =>
  !observed.seen && observed.gate === null && statuses.includes(observed.status)

/** Does a redirect target lead where the expected redirect must? */
const leadsTo = (
  target: string,
  { to, parameters }: ExpectedRedirect,
  baseUrl: string,
): boolean => {
  const base = new URL(baseUrl)

  // A path, or an absolute URL of this deployment; nothing relative to here.
  if (!target.startsWith('/') && !target.startsWith(`${base.origin}/`)) {
    return false
  }
  if (!URL.canParse(target, base)) return false

  const url = new URL(target, base)

  return (
    url.origin === base.origin &&
    url.pathname === to &&
    [...url.searchParams.keys()].every(
      (key) => key === RSC_PARAMETER || parameters.includes(key),
    )
  )
}

/**
 * A passed route that redirects. Never "passed": either the one redirect this
 * path is expected to send, which says nothing about the destination, or a
 * mismatch.
 */
const judgeRedirect = (
  expected: ExpectedRedirect | undefined,
  observed: Observation,
  baseUrl: string,
): Verdict => {
  const byStatus = observed.status >= 300 && observed.status < 400
  const targets = [
    ...(byStatus ? [observed.location ?? ''] : []),
    ...observed.softRedirects,
  ]
  const form = byStatus
    ? String(observed.status)
    : `${observed.status} carrying a redirect`

  if (
    expected !== undefined &&
    observed.status === (byStatus ? 307 : 200) &&
    targets.every((target) => leadsTo(target, expected, baseUrl))
  ) {
    return {
      ok: true,
      serverError: false,
      redirect: expected.to,
      note: `expected redirect to ${expected.to} (${form}); the destination is not verified by this probe`,
    }
  }

  return {
    ok: false,
    note: `unexpected redirect (${form}) to ${targets.map((target) => target || '(none)').join(', ')}: not evidence that this route or the destination works`,
  }
}

const judgeApp = (
  app: AppExpectation,
  observed: Observation,
  {
    restCacheRule,
    baseUrl,
    kind,
  }: { restCacheRule: boolean; baseUrl: string; kind: ProbeKind },
): Verdict => {
  if (!observed.seen) {
    return {
      ok: false,
      note: `not answered by the application (${observed.status} without the gate marker)`,
    }
  }

  if (restCacheRule) {
    const cacheControl = (observed.cacheControl ?? '').toLowerCase()

    if (
      !cacheControl.includes('no-store') ||
      !cacheControl.includes('private')
    ) {
      return {
        ok: false,
        note: `REST response without "private, no-store" (cache-control: ${observed.cacheControl ?? 'none'})`,
      }
    }
  }

  switch (app.kind) {
    case 'health':
      if (
        (observed.status >= 300 && observed.status < 400) ||
        observed.softRedirects.length > 0
      ) {
        return judgeRedirect(undefined, observed, baseUrl)
      }
      if (observed.gate !== null || observed.status !== 200) {
        return {
          ok: false,
          note: `UNHEALTHY: the health check answered ${observed.status} ${observed.gate ?? ''}`.trim(),
        }
      }
      return app.body && observed.healthy !== true
        ? {
            ok: false,
            note: 'UNHEALTHY: the health check answered 200 without reporting a healthy application',
          }
        : { ok: true, serverError: false, note: 'healthy, 200' }

    case 'pass':
      if (observed.gate !== null) {
        return {
          ok: false,
          note: `refused by the gate (${observed.gate}) but should pass`,
        }
      }
      if (observed.status >= 500) {
        return {
          ok: true,
          serverError: true,
          note: `passed by the gate, answered ${observed.status}: not evidence the route works`,
        }
      }
      if (
        (observed.status >= 300 && observed.status < 400) ||
        observed.softRedirects.length > 0
      ) {
        return judgeRedirect(app.redirect, observed, baseUrl)
      }
      if (
        app.redirect !== undefined &&
        app.redirectRequired === true &&
        kind !== 'prefetch'
      ) {
        return {
          ok: false,
          note: `answered ${observed.status} to an anonymous visitor instead of redirecting to ${app.redirect.to}`,
        }
      }
      if (app.status !== undefined && observed.status !== app.status) {
        return {
          ok: false,
          note: `passed by the gate, answered ${observed.status} instead of ${app.status}: this address does not work`,
        }
      }
      return {
        ok: true,
        serverError: false,
        note: `passed, ${observed.status}`,
      }

    case 'refused':
      return observed.gate === app.reason && observed.status === app.status
        ? {
            ok: true,
            serverError: false,
            note: `refused ${app.status} ${app.reason}`,
          }
        : {
            ok: false,
            note: `expected the gate's ${app.status} ${app.reason}, got ${observed.status} ${observed.gate ?? 'without a gate refusal'}`,
          }

    case 'framework':
      return observed.gate === null && observed.status === app.status
        ? { ok: true, serverError: false, note: `framework ${app.status}` }
        : {
            ok: false,
            note: `expected the framework's ${app.status}, got ${observed.status} ${observed.gate ?? ''}`.trim(),
          }

    case 'cron-rejection':
      return observed.gate === null && observed.status === app.status
        ? {
            ok: true,
            serverError: false,
            note: `cron route refused the anonymous probe, ${app.status}`,
          }
        : {
            ok: false,
            note: `expected the cron route's ${app.status} to an anonymous probe, got ${observed.status} ${observed.gate ?? ''}`.trim(),
          }
  }
}

export const judge = (
  expected: Expectation,
  observed: Observation,
  {
    restResponse = false,
    // Without one, only a redirect given as a path can be an expected one.
    baseUrl = 'http://verification.invalid',
    kind = 'plain',
  }: { restResponse?: boolean; baseUrl?: string; kind?: ProbeKind } = {},
): Verdict => {
  if (expected.by === 'proxy') {
    if (isProxyRefusal(observed, expected.statuses)) {
      return {
        ok: true,
        serverError: false,
        note: `refused by the proxy, ${observed.status}`,
      }
    }

    return {
      ok: false,
      note: observed.seen
        ? `REACHABLE: answered by the application (${observed.status}) where the proxy must refuse`
        : `answered ${observed.status} without the gate marker, which does not show a proxy refusal here (accepted: ${expected.statuses.join(', ')})`,
    }
  }

  if (
    expected.by === 'either' &&
    isProxyRefusal(observed, PROXY_REFUSAL_STATUSES)
  ) {
    return {
      ok: true,
      serverError: false,
      note: `refused by the proxy, ${observed.status}`,
    }
  }

  return judgeApp(expected.app, observed, {
    // A REST answer the application produced must never be cacheable. The
    // framework's own 405 for a method the REST mount does not export is
    // not a REST answer: it is the same for every caller and carries no
    // data, so the rule does not apply to it.
    restCacheRule:
      restResponse && observed.seen && expected.app.kind !== 'framework',
    baseUrl,
    kind,
  })
}

/** Is this normalised path one the REST cache rule applies to? */
export const isRestPath = (pathname: string): boolean =>
  probeCategory(pathname) === 'payload-api'

/* -------------------------------------------------------------------------- */
/* Redirects                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The spelling the framework redirects a request path to, or null if it is
 * already canonical. Repeated slashes and backslashes are collapsed first;
 * otherwise dot segments are resolved and a trailing slash is dropped.
 */
export const canonicalPath = (rawPath: string): string | null => {
  const [path = ''] = rawPath.split('?', 1)

  if (/\\|\/\//.test(path)) {
    return normalisedPath(path.replace(/\\/g, '/').replace(/\/{2,}/g, '/'))
  }

  const resolved = normalisedPath(path)

  return resolved.length > 1 && resolved.endsWith('/')
    ? resolved.slice(0, -1)
    : null
}

/** The framework's cache-busting parameter for RSC requests. */
const RSC_PARAMETER = '_rsc'

const queryWithoutRscParameter = (url: URL): string =>
  url.search
    .slice(1)
    .split('&')
    .filter(
      (part) =>
        part !== '' &&
        part !== RSC_PARAMETER &&
        !part.startsWith(`${RSC_PARAMETER}=`),
    )
    .join('&')

export type SentProbe = {
  mode: unknown
  method: string
  kind: ProbeKind
  rawPath: string
  target: VerificationTarget
  policy: ProxyPolicy
}

/** The next request to make, and what it must be answered with. */
export type FollowUp = { path: string; expected: Expectation; hops: number }

/** Two canonical-path redirects and one RSC redirect is the longest chain. */
export const MAX_FRAMEWORK_REDIRECTS = 3

/**
 * Whether an answer is a redirect to follow. `null` means this answer is the
 * one to judge: against the probe's own expectation if it was the first, or
 * against that of the redirect last followed (`previous`).
 *
 * Nothing is followed where the proxy must refuse the request: there the
 * redirect itself is the answer, and it is not a refusal. Nor is anything
 * followed towards a path the proxy must refuse. Otherwise only these two,
 * both to the same origin and without a gate refusal:
 *
 *   - the canonical-path redirect: 308 without the gate marker (it is sent
 *     before the gate runs), to `canonicalPath`, with the same query;
 *   - the RSC cache-busting redirect: 307 with the gate marker, to an RSC
 *     probe of a path the gate passes, on the same path, with the same query
 *     apart from `_rsc`, from a request that did not carry `_rsc` yet.
 *
 * At most `MAX_FRAMEWORK_REDIRECTS` are followed. What an earlier answer
 * showed still holds afterwards: if the application gave it, or the
 * application was expected for either path, a proxy refusal of a later request
 * does not count.
 */
export const followUp = (
  { mode, method, kind, rawPath: sentPath, target, policy }: SentProbe,
  observed: Observation,
  baseUrl: string,
  previous: FollowUp | null = null,
): FollowUp | null => {
  const hops = previous?.hops ?? 0
  const rawPath = previous?.path ?? sentPath
  const original =
    previous?.expected ??
    expectationFor({ mode, method, rawPath, target, policy })

  if (original.by === 'proxy' || hops >= MAX_FRAMEWORK_REDIRECTS) return null
  if (observed.gate !== null || observed.location === null) return null

  const base = new URL(baseUrl)
  // Concatenated, as in `normalisedPath`: `//x` is a path here, not a host.
  const from = new URL(`${base.origin}${rawPath}`)

  if (!URL.canParse(observed.location, from)) return null

  const to = new URL(observed.location, from)

  if (to.origin !== base.origin) return null

  const isCanonicalRedirect =
    observed.status === 308 &&
    !observed.seen &&
    to.pathname === canonicalPath(rawPath) &&
    to.search === from.search

  const isRscRedirect =
    (kind === 'rsc' || kind === 'prefetch') &&
    observed.status === 307 &&
    observed.seen &&
    to.pathname === normalisedPath(rawPath) &&
    !from.searchParams.has(RSC_PARAMETER) &&
    to.searchParams.has(RSC_PARAMETER) &&
    queryWithoutRscParameter(to) === queryWithoutRscParameter(from) &&
    decide({
      mode,
      method,
      pathname: normalisedPath(rawPath),
      development: false,
    }).action === 'pass'

  if (!isCanonicalRedirect && !isRscRedirect) return null

  const path = `${to.pathname}${to.search}`
  const destination = expectationFor({
    mode,
    method,
    rawPath: path,
    target,
    policy,
  })

  if (destination.by === 'proxy') return null

  const applicationRequired =
    observed.seen || original.by === 'app' || destination.by === 'app'

  return {
    path,
    expected: {
      by: applicationRequired ? 'app' : 'either',
      app: destination.app,
    },
    hops: hops + 1,
  }
}

/* -------------------------------------------------------------------------- */
/* Redirects inside a response                                                */
/* -------------------------------------------------------------------------- */

const REFRESH_ELEMENT = /<meta\b[^>]*?\bhttp-equiv\s*=\s*["']?refresh\b[^>]*>/gi
const REFRESH_URL = /\burl\s*=\s*["']?([^"'>\s]+)/i
/** `NEXT_REDIRECT;<replace|push>;<url>;<status>;`, as the framework sends it. */
const REDIRECT_DIGEST = /NEXT_REDIRECT;(?:replace|push);([^"\n<]*?);30[12378];/g

const decodeTarget = (target: string): string =>
  target.replaceAll('\\u0026', '&').replaceAll('&amp;', '&')

/**
 * Where a response redirects without saying so in its status: the `refresh`
 * header, a `refresh` element in an HTML document, and the redirect digest the
 * framework streams in HTML and RSC bodies. A redirect a script performs on its
 * own is not recognised.
 */
export const softRedirects = ({
  body,
  contentType,
  refresh,
}: {
  body: string
  contentType: string | null
  refresh: string | null
}): string[] => {
  const type = (contentType ?? '').toLowerCase()
  const isHtml = type.includes('text/html')
  const found: string[] = []

  const addRefresh = (value: string) => {
    const url = REFRESH_URL.exec(value)?.[1]
    if (url !== undefined) found.push(url)
  }

  if (refresh !== null) addRefresh(refresh)

  if (isHtml) {
    for (const [element] of body.matchAll(REFRESH_ELEMENT)) addRefresh(element)
  }

  if (isHtml || type.includes('text/x-component')) {
    for (const match of body.matchAll(REDIRECT_DIGEST)) {
      found.push(match[1] ?? '')
    }
  }

  return [...new Set(found.map(decodeTarget))]
}

/* -------------------------------------------------------------------------- */
/* Build identity                                                             */
/* -------------------------------------------------------------------------- */

/** Entries of the route manifest that the framework adds itself. */
const GENERATED_ROUTES: ReadonlySet<string> = new Set([
  '/_not-found',
  '/_global-error',
  '/favicon.ico',
])

/**
 * How the routes of a build differ from those of the source tree. Either kind
 * of difference means the build was not made from this source.
 */
export const compareBuildRoutes = (
  built: readonly string[],
  source: readonly string[],
): { unknown: string[]; missing: string[] } => ({
  unknown: [...new Set(built)]
    .filter((route) => !source.includes(route) && !GENERATED_ROUTES.has(route))
    .sort(),
  missing: [...new Set(source)]
    .filter((route) => !built.includes(route))
    .sort(),
})

/**
 * Client files that tell one build from another: every file in the folder
 * named after the build, and the build's other sampled assets. The deployment
 * must serve them byte for byte, or it is not this build.
 */
export const identityFiles = (
  files: readonly string[],
  buildId: string,
): string[] => {
  const own = files.filter((file) => file.startsWith(`${buildId}/`)).sort()

  return [
    ...own,
    ...assetProbeFiles(files).filter((file) => !own.includes(file)),
  ]
}

/* -------------------------------------------------------------------------- */
/* Build assets                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The client assets to request under the `site` policy, chosen from the files
 * the build holds under `static/` (relative, `/`-separated): one for every
 * top-level folder and file extension, so that a proxy rule which exempts one
 * kind of asset is seen. Only files that exist are ever probed.
 */
export const assetProbePaths = (files: readonly string[]): string[] =>
  assetProbeFiles(files).map(assetUrl)

const assetProbeFiles = (files: readonly string[]): string[] => {
  const chosen = new Map<string, string>()

  for (const file of [...files].sort()) {
    const segments = file.split('/')
    const folder = segments.length > 1 ? segments[0] : ''
    const extension = /\.[^./]*$/.exec(file)?.[0] ?? ''
    const group = `${folder} ${extension}`

    if (!chosen.has(group)) chosen.set(group, file)
  }

  return [...chosen.values()]
}

/** Where the deployment serves a file of the build's `static/` folder. */
export const assetUrl = (file: string): string =>
  `${ASSET_PREFIX}${file.split('/').map(encodeURIComponent).join('/')}`

/** The part of the build's `images-manifest.json` a valid request depends on. */
export type BuildImages = {
  deviceSizes?: readonly number[]
  imageSizes?: readonly number[]
  qualities?: readonly number[]
}

const IMAGE_FILE = /\.(?:png|jpe?g|webp|avif|gif|ico)$/i

/**
 * A request to the image optimiser that an exposed one would serve: an image
 * the build holds, at a width and quality it allows. If the build holds no
 * image, any asset it does hold, which the optimiser refuses itself, so the
 * answer still shows that it was reached. `null` if there is no asset at all.
 */
export const imageProbePath = (
  files: readonly string[],
  { deviceSizes = [], imageSizes = [], qualities }: BuildImages,
): string | null => {
  const sorted = [...files].sort()
  const file = sorted.find((name) => IMAGE_FILE.test(name)) ?? sorted[0]

  if (file === undefined) return null

  const widths = [...imageSizes, ...deviceSizes]
  const width = widths.length > 0 ? Math.min(...widths) : 640
  // 75 is the framework's default, and the only one unless configured.
  const quality =
    qualities === undefined || qualities.includes(75)
      ? 75
      : (qualities[0] ?? 75)

  return `${IMAGE_PATH}?url=${encodeURIComponent(assetUrl(file))}&w=${width}&q=${quality}`
}
