/**
 * Probe a running deployment and report what every route answers.
 *
 *   node src/scripts/verify-launch-gate.ts --base-url <origin> --mode <MODE>
 *        [--target app|proxy] [--proxy-policy none|admin|site]
 *        [--host-header <host>] [--build-dir .next] [--expect-build-id <id>]
 *        [--include-unsafe-methods] [--check-links]
 *        [--tolerate-permitted-5xx]
 *
 * The expected answer to each request comes from `src/lib/launch-gate/
 * verification.ts`, which derives it from the gate's own decision for the
 * mode the deployment is SUPPOSED to be in, and from the vantage point:
 *
 *   --target app      (default) talking to the application itself, e.g. the
 *                     container port on the host. Every response must be the
 *                     application's (`x-launch-gate-seen`), as the gate
 *                     decides it.
 *   --target proxy    talking to the public host through the reverse proxy,
 *                     with --proxy-policy:
 *       none          this client is allowed everywhere: same as `app`.
 *       admin         `/admin` and `/api/*` must be refused BY THE PROXY
 *                     (401/403/404 without the gate marker); the application
 *                     answering any of them fails the run. Cron may be refused
 *                     by the proxy or by the route itself. Everything else
 *                     must reach the application. Run it from a client OUTSIDE
 *                     the admin allowlist.
 *       site          a non-public host: everything but `/healthz`, cron
 *                     included, must be refused by the proxy. Needs
 *                     --build-dir: client assets of the deployed build and an
 *                     image optimiser request for one of them are sent too,
 *                     and must be refused with 401 or 403. Needs
 *                     --expect-build-id as well, see below.
 *
 * A cron route the application answers must refuse the anonymous probe with
 * its own status for the method; 200 or 5xx there is always a mismatch.
 *
 * A redirect is judged as the answer to the request, so it fails where the
 * proxy must refuse. Only the framework's canonical-path and RSC redirects on
 * paths the application should answer are followed.
 *
 * On a route the gate passes, any other redirect, by status or inside the
 * response body, is a mismatch unless it is one the application is expected to
 * send (an anonymous visitor to an account or admin page). Those are listed
 * apart: they do not show that the destination works, which only its own
 * probes do.
 *
 * Any difference is printed and makes the exit code 1. Run it after every
 * deploy and after every change to `LAUNCH_MODE` (SC-009).
 *
 * What it probes:
 *   - every sample path of every route under `src/app`, plus the
 *     administrative surface (`/admin`, the Payload sign-in endpoints, two
 *     content reads);
 *   - every GET again as an RSC navigation and as an RSC prefetch, the way
 *     the Next client requests pages;
 *   - with `--include-unsafe-methods`, POST/PUT/PATCH/DELETE, and every POST
 *     again as a Server Action call;
 *   - with `--build-dir`, the build's route manifest against the source tree,
 *     both ways, and the build's own client files against what the deployment
 *     serves, byte for byte: a stale or foreign build fails the run. Under
 *     `site` those files are refused, so the id a `--target app` run confirmed
 *     on the host is given with `--expect-build-id`;
 *   - under the `site` policy, one client asset of that build for every folder
 *     and file type under `static/`, and the image optimiser with a valid
 *     request for one of its images;
 *   - other spellings of closed paths, sent RAW (not normalised by a URL
 *     parser) so the reverse proxy and the server see exactly these bytes;
 *   - with `--check-links`, the HTML of every public page the gate serves:
 *     each root-relative `href` in it must be a path the gate also serves.
 *
 * The health check must report a healthy application, and every page or
 * document with a fixed address must answer 200 wherever the gate passes it.
 *
 * Every REST answer the application gives must carry
 * `Cache-Control: private, no-store`.
 *
 * A route the gate passes that answers 5xx is NOT counted as working: it is
 * listed under "permitted but 5xx" and fails the run, unless
 * `--tolerate-permitted-5xx` is given — for a local build whose pages cannot
 * render for a known, separate reason (operator identity, SC-015). Even then
 * the list is printed. A route the gate must refuse that answers 5xx is a
 * mismatch, always.
 *
 * `--host-header` sends that `Host` on every request (plain HTTP only), to
 * check that the answers do not depend on the host name a request uses.
 *
 * Methods: GET, HEAD and OPTIONS by default. Never point it at production
 * with `--include-unsafe-methods`: every request is anonymous with an empty
 * body, but against an OPEN route it does reach the handler.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { decide } from '../lib/launch-gate/decide.ts'
import { LAUNCH_MODES, type LaunchMode } from '../lib/launch-gate/modes.ts'
import { discoverAppRoutes } from '../lib/launch-gate/route-inventory.ts'
import { GATE_HEADER, GATE_SEEN_HEADER } from '../lib/launch-gate/responses.ts'
import {
  PROXY_POLICIES,
  VERIFICATION_TARGETS,
  assetProbePaths,
  assetUrl,
  compareBuildRoutes,
  expectationFor,
  followUp,
  identityFiles,
  imageProbePath,
  isRestPath,
  judge,
  normalisedPath,
  reportsHealthy,
  softRedirects,
  type BuildImages,
  type Observation,
  type ProbeKind,
  type ProxyPolicy,
  type VerificationTarget,
} from '../lib/launch-gate/verification.ts'

type Probe = { method: string; path: string; origin: string; kind: ProbeKind }
type Response = Observation & {
  contentType: string | null
  body: string
  bytes: Buffer
}

/** The report goes to stdout; diagnostics and usage go to stderr. */
const print = (line = ''): void => {
  process.stdout.write(`${line}\n`)
}

const MAX_BODY_BYTES = 4 * 1024 * 1024

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'] as const
const UNSAFE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const

const KIND_HEADERS: Readonly<Record<ProbeKind, Record<string, string>>> = {
  plain: {},
  rsc: { rsc: '1' },
  prefetch: { rsc: '1', 'next-router-prefetch': '1' },
  // An id no build contains: the gate must refuse a closed page before Next
  // looks it up, and an open page answers it as an unknown action.
  action: {
    'next-action': '7f00000000000000000000000000000000000000',
    'content-type': 'text/plain;charset=UTF-8',
  },
}

/** Raw spellings of closed paths; sent byte for byte. */
const RAW_SPELLINGS = [
  '/prihl%61seni',
  '/PRIHLASENI',
  '/prihlaseni/',
  '//prihlaseni',
  '/prihlaseni;x=1',
  '/historie/../prihlaseni',
  '/historie/%2e%2e/prihlaseni',
  '/auth/sample/%2e%2e',
  '/auth/sample/../sample',
  '/auth/sign-in/email/%2e%2e/%2e%2e',
  '/ucet/doklady/1/%2e%2e',
  '/ucet%2Fdoklady',
  '/tipy/..%2Fprihlaseni',
  '/predplatne.json',
  '/_launch-gate/not-found',
  '/does-not-exist',
  '/historie/../admin',
  '/historie/%2e%2e/api/users/me',
  '/nahled',
  '/nahled/homepage/',
  '/n%61hled/homepage',
  '/NAHLED/homepage',
  '/historie/../nahled/homepage',
  '/_next/does-not-exist',
  '/_next/data/build/nahled/homepage.json',
]

/** What the application serves to anyone, in every mode, by design. */
const ADMIN_SURFACE = [
  '/admin',
  '/admin/login',
  '/api/users/init',
  '/api/users/me',
  '/api/access',
  '/api/legal-pages',
  '/api/globals/site-settings',
]

const usage = (message: string): never => {
  console.error(message)
  console.error(
    'usage: node src/scripts/verify-launch-gate.ts --base-url <origin> ' +
      `--mode <${LAUNCH_MODES.join('|')}> [--target ${VERIFICATION_TARGETS.join('|')}] ` +
      `[--proxy-policy ${PROXY_POLICIES.join('|')}] [--host-header <host>] [--build-dir .next] ` +
      '[--expect-build-id <id>] [--include-unsafe-methods] [--check-links] [--tolerate-permitted-5xx]',
  )
  process.exit(2)
}

const { values } = parseArgs({
  options: {
    'base-url': { type: 'string' },
    mode: { type: 'string' },
    target: { type: 'string', default: 'app' },
    'proxy-policy': { type: 'string', default: 'none' },
    'host-header': { type: 'string' },
    'build-dir': { type: 'string' },
    'expect-build-id': { type: 'string' },
    'include-unsafe-methods': { type: 'boolean', default: false },
    'check-links': { type: 'boolean', default: false },
    'tolerate-permitted-5xx': { type: 'boolean', default: false },
  },
})

const baseUrl = values['base-url'] ?? usage('--base-url is required')
const modeArg = values.mode ?? usage('--mode is required')

if (!(LAUNCH_MODES as readonly string[]).includes(modeArg)) {
  usage(`--mode must be one of ${LAUNCH_MODES.join(', ')}`)
}
if (!(VERIFICATION_TARGETS as readonly string[]).includes(values.target)) {
  usage(`--target must be one of ${VERIFICATION_TARGETS.join(', ')}`)
}
if (!(PROXY_POLICIES as readonly string[]).includes(values['proxy-policy'])) {
  usage(`--proxy-policy must be one of ${PROXY_POLICIES.join(', ')}`)
}
if (values.target === 'app' && values['proxy-policy'] !== 'none') {
  usage('--proxy-policy needs --target proxy')
}

const mode = modeArg as LaunchMode
const target = values.target as VerificationTarget
const policy = values['proxy-policy'] as ProxyPolicy
const hostHeader = values['host-header']

if (policy === 'site' && values['build-dir'] === undefined) {
  usage(
    '--proxy-policy site needs --build-dir (the deployed build), to request its client assets',
  )
}
if (policy === 'site' && values['expect-build-id'] === undefined) {
  usage(
    '--proxy-policy site needs --expect-build-id: the proxy refuses the files that would show which build is deployed, so take the id that --target app confirmed on the host',
  )
}

const methods: readonly string[] = values['include-unsafe-methods']
  ? [...SAFE_METHODS, ...UNSAFE_METHODS]
  : SAFE_METHODS

const APP_DIR = fileURLToPath(new URL('../app', import.meta.url))

/* -------------------------------------------------------------------------- */
/* What to probe                                                              */
/* -------------------------------------------------------------------------- */

const routes = discoverAppRoutes(APP_DIR)
const probes: Probe[] = []

const addProbes = (
  path: string,
  origin: string,
  probeMethods: readonly string[],
) => {
  for (const method of probeMethods) {
    probes.push({ method, path, origin, kind: 'plain' })

    if (method === 'GET') {
      probes.push({ method, path, origin, kind: 'rsc' })
      probes.push({ method, path, origin, kind: 'prefetch' })
    }
    if (method === 'POST') {
      probes.push({ method, path, origin, kind: 'action' })
    }
  }
}

for (const route of routes) {
  for (const path of route.samples) addProbes(path, route.template, methods)
}
for (const path of RAW_SPELLINGS) addProbes(path, 'raw spelling', methods)
for (const path of ADMIN_SURFACE) addProbes(path, 'admin surface', ['GET'])

/* -------------------------------------------------------------------------- */
/* What the build exposes                                                     */
/* -------------------------------------------------------------------------- */

const buildProblems: string[] = []

if (values['build-dir'] !== undefined) {
  const manifestPath = join(
    values['build-dir'],
    'app-path-routes-manifest.json',
  )

  if (!existsSync(manifestPath)) {
    usage(`no route manifest at ${manifestPath}`)
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
    string,
    string
  >
  const built = [...new Set(Object.values(manifest))].sort()
  const { unknown, missing } = compareBuildRoutes(
    built,
    routes.map((route) => route.template),
  )
  print(`Build route manifest: ${built.length} routes`)

  for (const template of built) {
    print(`  ${unknown.includes(template) ? 'UNKNOWN' : 'ok     '} ${template}`)
  }
  for (const template of missing) {
    print(`  MISSING ${template} (in the source tree, not in this build)`)
  }
  buildProblems.push(...unknown, ...missing)

  print('')
}

/* -------------------------------------------------------------------------- */
/* Which build                                                                */
/* -------------------------------------------------------------------------- */

const staticDir = join(values['build-dir'] ?? '', 'static')

/** The build's client files, relative to `static/` and `/`-separated. */
const staticFiles: readonly string[] =
  values['build-dir'] !== undefined && existsSync(staticDir)
    ? readdirSync(staticDir, { recursive: true, encoding: 'utf8' })
        .filter((file) => statSync(join(staticDir, file)).isFile())
        .map((file) => file.replaceAll('\\', '/'))
    : []

let buildId: string | undefined

if (values['build-dir'] !== undefined) {
  const idPath = join(values['build-dir'], 'BUILD_ID')

  if (!existsSync(idPath)) usage(`no build id at ${idPath}`)

  buildId = readFileSync(idPath, 'utf8').trim()

  const expectedId = values['expect-build-id']

  if (expectedId !== undefined && expectedId !== buildId) {
    print(`WRONG BUILD: expected ${expectedId}, ${idPath} holds ${buildId}\n`)
    buildProblems.push(`build id ${buildId}`)
  }
} else if (values['expect-build-id'] !== undefined) {
  usage('--expect-build-id needs --build-dir')
}

/* -------------------------------------------------------------------------- */
/* Build resources                                                            */
/* -------------------------------------------------------------------------- */

if (policy === 'site' && values['build-dir'] !== undefined) {
  const assets = assetProbePaths(staticFiles)

  const imagesPath = join(values['build-dir'], 'images-manifest.json')

  if (!existsSync(imagesPath)) {
    usage(`no image manifest at ${imagesPath}`)
  }

  const { images } = JSON.parse(readFileSync(imagesPath, 'utf8')) as {
    images: BuildImages
  }
  const image =
    imageProbePath(staticFiles, images) ??
    usage(`no client assets under ${staticDir}`)

  // Plain requests only: an asset has no RSC or Server Action form.
  for (const path of assets) {
    for (const method of ['GET', 'HEAD']) {
      probes.push({ method, path, origin: 'build asset', kind: 'plain' })
    }
  }
  for (const method of methods) {
    probes.push({
      method,
      path: image,
      origin: 'image optimiser',
      kind: 'plain',
    })
  }
}

/* -------------------------------------------------------------------------- */
/* Sending                                                                    */
/* -------------------------------------------------------------------------- */

const send = ({
  method,
  path,
  kind,
}: Omit<Probe, 'origin'>): Promise<Response> =>
  new Promise((resolve, reject) => {
    const base = new URL(baseUrl)
    const request = base.protocol === 'https:' ? httpsRequest : httpRequest
    const origin =
      hostHeader === undefined ? base.origin : `${base.protocol}//${hostHeader}`
    const outgoing = request(
      {
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port,
        method,
        // RAW: deliberately not passed through a URL parser.
        path,
        headers: {
          'user-agent': 'launch-gate-verification',
          accept: '*/*',
          ...(hostHeader === undefined ? {} : { host: hostHeader }),
          ...KIND_HEADERS[kind],
          ...(kind === 'action' ? { origin } : {}),
        },
        timeout: 20_000,
      },
      (response) => {
        const chunks: Buffer[] = []
        let size = 0

        response.on('data', (chunk: Buffer) => {
          if (size < MAX_BODY_BYTES) {
            chunks.push(chunk)
            size += chunk.length
          }
        })
        response.on('end', () => {
          const gate = response.headers[GATE_HEADER]
          const seen = response.headers[GATE_SEEN_HEADER]
          const cacheControl = response.headers['cache-control']
          const refresh = response.headers.refresh
          const contentType = response.headers['content-type'] ?? null
          const bytes = Buffer.concat(chunks)
          const body = bytes.toString('utf8')
          resolve({
            status: response.statusCode ?? 0,
            gate: typeof gate === 'string' ? gate : null,
            seen: seen === '1',
            cacheControl:
              typeof cacheControl === 'string' ? cacheControl : null,
            location: response.headers.location ?? null,
            softRedirects: softRedirects({
              body,
              contentType,
              refresh: typeof refresh === 'string' ? refresh : null,
            }),
            contentType,
            body,
            bytes,
            healthy: reportsHealthy(body),
          })
        })
      },
    )

    if (kind === 'action') outgoing.write('[]')
    outgoing.on('timeout', () => outgoing.destroy(new Error('timeout')))
    outgoing.on('error', reject)
    outgoing.end()
  })

/* -------------------------------------------------------------------------- */
/* Run                                                                        */
/* -------------------------------------------------------------------------- */

print(
  `Launch gate verification against ${baseUrl}` +
    (hostHeader === undefined ? '' : ` (Host: ${hostHeader})`) +
    `, expected mode ${mode}, target ${target}` +
    (target === 'proxy' ? `, proxy policy ${policy}` : ''),
)
print(`Methods: ${methods.join(', ')}; probes: ${probes.length}\n`)

// The gate does not run for build assets, so these are not gate probes: they
// show whether the deployment under test is the build in --build-dir. Under
// "site" the proxy must refuse them, and --expect-build-id stands in.
if (buildId !== undefined && policy !== 'site') {
  const files = identityFiles(staticFiles, buildId)
  const different: string[] = []

  if (!files.some((file) => file.startsWith(`${buildId}/`))) {
    different.push(`${buildId}/ (no file of the build names it)`)
  }

  for (const file of files) {
    try {
      const { status, bytes } = await send({
        method: 'GET',
        path: assetUrl(file),
        kind: 'plain',
      })

      if (
        status !== 200 ||
        !bytes.equals(readFileSync(join(staticDir, file)))
      ) {
        different.push(`${file} (${status})`)
      }
    } catch (error) {
      different.push(`${file} (${String(error)})`)
    }
  }

  print(
    different.length === 0
      ? `Build ${buildId}: the deployment serves this build (${files.length} files compared)\n`
      : `WRONG BUILD: the deployment does not serve build ${buildId}: ${different.join(', ')}\n`,
  )
  buildProblems.push(...different)
}

let mismatches = 0
const permitted5xx: string[] = []
/** Probes answered by an expected redirect, and the distinct ones among them. */
let redirected = 0
const expectedRedirects = new Set<string>()
const rows: string[] = []

for (const probe of probes) {
  const sent = {
    mode,
    method: probe.method,
    kind: probe.kind,
    rawPath: probe.path,
    target,
    policy,
  }
  let path = probe.path
  let expected = expectationFor(sent)
  let observed: Response
  let hops = ''

  try {
    observed = await send(probe)

    let next = followUp(sent, observed, baseUrl)

    while (next !== null) {
      path = next.path
      expected = next.expected
      hops += `${observed.status} -> ${path}, then `
      observed = await send({ ...probe, path })
      next = followUp(sent, observed, baseUrl, next)
    }
  } catch (error) {
    mismatches += 1
    rows.push(
      `MISMATCH ${probe.method.padEnd(7)} ${probe.kind.padEnd(8)} ${probe.path}  request failed: ${String(error)}`,
    )
    continue
  }

  const result = judge(expected, observed, {
    restResponse: isRestPath(normalisedPath(path)),
    baseUrl,
    kind: probe.kind,
  })
  const redirect =
    !result.ok && observed.location !== null
      ? ` (redirect to ${observed.location}, not followed)`
      : ''

  if (!result.ok) mismatches += 1

  const serverError = result.ok && result.serverError
  const destination = result.ok ? result.redirect : undefined
  const label = !result.ok
    ? 'MISMATCH'
    : serverError
      ? 'PASS-5XX'
      : destination === undefined
        ? 'ok      '
        : 'REDIRECT'

  if (destination !== undefined) {
    redirected += 1
    expectedRedirects.add(`${normalisedPath(path)} -> ${destination}`)
  }

  if (serverError) {
    permitted5xx.push(
      `${probe.method} ${probe.kind} ${probe.path} -> ${observed.status}`,
    )
  }

  rows.push(
    `${label} ${probe.method.padEnd(7)} ${probe.kind.padEnd(8)} ${probe.path.padEnd(40)} ` +
      `${hops}${result.note}${redirect} [${probe.origin}]`,
  )
}

print(rows.join('\n'))
print('')

/* -------------------------------------------------------------------------- */
/* Rendered links                                                             */
/* -------------------------------------------------------------------------- */

/** Root-relative `href`s in an HTML document, entity-decoded, deduplicated. */
const internalLinks = (html: string): string[] => {
  const found = new Set<string>()

  for (const match of html.matchAll(/\shref="(\/(?![/\\])[^"]*)"/g)) {
    found.add((match[1] ?? '').replaceAll('&amp;', '&'))
  }

  return [...found].sort()
}

let deadLinks = 0
let pagesChecked = 0
let pagesUnread = 0

if (values['check-links']) {
  const pages = [
    ...new Set(
      routes
        .filter((route) => route.kind === 'page')
        .flatMap((route) => route.samples),
    ),
  ].filter((path) => {
    const decision = decide({
      mode,
      method: 'GET',
      pathname: path,
      development: false,
    })
    return decision.action === 'pass' && decision.rule?.area === 'public'
  })

  print(`Rendered links on ${pages.length} public pages served in ${mode}:`)

  for (const path of pages) {
    let observed: Response

    try {
      observed = await send({ method: 'GET', path, kind: 'plain' })
    } catch (error) {
      deadLinks += 1
      print(`  MISMATCH ${path}  request failed: ${String(error)}`)
      continue
    }

    if (
      observed.status !== 200 ||
      !observed.contentType?.includes('text/html')
    ) {
      // Only a sample address may have no page behind it.
      const sample = routes.some(
        (route) => route.template.includes('[') && route.samples.includes(path),
      )

      if (!sample) pagesUnread += 1
      print(
        `  ${sample ? 'skipped ' : 'MISMATCH'} ${path.padEnd(28)} ${observed.status}, no page to read`,
      )
      continue
    }

    pagesChecked += 1
    const links = internalLinks(observed.body)
    const refused = links.filter(
      (href) =>
        decide({
          mode,
          method: 'GET',
          pathname: normalisedPath(href),
          development: false,
        }).action === 'refuse',
    )

    deadLinks += refused.length
    print(
      `  ${refused.length === 0 ? 'ok      ' : 'MISMATCH'} ${path.padEnd(28)} ` +
        `${links.length} internal links` +
        (refused.length === 0
          ? ''
          : `, refused by the gate: ${refused.join(', ')}`),
    )
  }

  print('')
}

/* -------------------------------------------------------------------------- */
/* Summary                                                                    */
/* -------------------------------------------------------------------------- */

if (permitted5xx.length > 0) {
  print(
    `Permitted by the gate but answered 5xx (${permitted5xx.length}); NOT evidence these routes work:`,
  )
  for (const line of permitted5xx) print(`  ${line}`)
  print('')
}

if (expectedRedirects.size > 0) {
  print(
    `Expected redirects (${redirected} probes); NOT evidence the destinations work, see their own probes:`,
  )
  for (const line of [...expectedRedirects].sort()) print(`  ${line}`)
  print('')
}

// Asked to check links and read no page: nothing was verified.
const linksUnverified =
  values['check-links'] && pagesChecked === 0 && mode !== 'PRIVATE'

print(
  `Summary: ${probes.length} probes, ${probes.length - mismatches - permitted5xx.length - redirected} as expected, ` +
    `${mismatches} mismatches, ${permitted5xx.length} permitted-but-5xx` +
    (values['tolerate-permitted-5xx'] ? ' (tolerated)' : '') +
    `, ${redirected} expected redirects` +
    `, ${buildProblems.length} build differences` +
    (values['check-links']
      ? `, ${pagesChecked} pages link-checked, ${pagesUnread} not readable, ${deadLinks} links to refused paths` +
        (linksUnverified ? ' (NO PAGE COULD BE READ)' : '')
      : ''),
)

process.exit(
  mismatches === 0 &&
    buildProblems.length === 0 &&
    deadLinks === 0 &&
    pagesUnread === 0 &&
    !linksUnverified &&
    (permitted5xx.length === 0 || values['tolerate-permitted-5xx'])
    ? 0
    : 1,
)
