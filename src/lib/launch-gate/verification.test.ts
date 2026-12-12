import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'

import { LAUNCH_MODES } from './modes.ts'
import { discoverAppRoutes } from './route-inventory.ts'
import { HTTP_METHODS, classifyPath } from './routes.ts'
import { PLACEHOLDER_ENV } from './test-fixtures.ts'
import {
  EXPECTED_REDIRECTS,
  MAX_FRAMEWORK_REDIRECTS,
  appExpectation,
  assetProbePaths,
  canonicalPath,
  FIXED_ADDRESSES,
  assetUrl,
  compareBuildRoutes,
  cronRejectionStatus,
  expectationFor,
  identityFiles,
  reportsHealthy,
  followUp,
  imageProbePath,
  isRestPath,
  judge,
  normalisedPath,
  probeCategory,
  softRedirects,
  type FollowUp,
  type Observation,
  type ProbeKind,
  type ProxyPolicy,
  type VerificationTarget,
} from './verification.ts'

/**
 * The deployment check's rules, without a network: given what a probe
 * should get and what a server answered, is that a pass?
 *
 * Observations are written as a real server would send them. `seen` is the
 * application's marker; a reverse proxy's own refusal has no marker.
 */

const app = (
  status: number,
  gate: string | null = null,
  cacheControl: string | null = null,
): Observation => ({
  status,
  gate,
  seen: true,
  cacheControl,
  location: null,
  softRedirects: [],
})

const proxy = (status: number): Observation => ({
  status,
  gate: null,
  seen: false,
  cacheControl: null,
  location: null,
  softRedirects: [],
})

const REST_OK = 'private, no-store'

/** The health check of a healthy application. */
const HEALTHY_ANSWER: Observation = { ...app(200), healthy: true }

const APP_DIR = fileURLToPath(new URL('../../app', import.meta.url))

const verdict = (
  observed: Observation,
  {
    mode,
    method = 'GET',
    path,
    target = 'proxy',
    policy = 'admin',
  }: {
    mode: string
    method?: string
    path: string
    target?: VerificationTarget
    policy?: ProxyPolicy
  },
) =>
  judge(
    expectationFor({ mode, method, rawPath: path, target, policy }),
    observed,
    {
      restResponse: isRestPath(normalisedPath(path)),
    },
  )

const ADMIN_PATHS = [
  '/admin',
  '/admin/login',
  '/admin/collections/users',
  '/api/users/init',
  '/api/users/me',
  '/api/access',
  '/api/legal-pages',
  '/api/globals/site-settings',
  '/api/users/login',
]

describe('categories', () => {
  it('puts each path where the policy expects it', () => {
    assert.equal(probeCategory('/healthz'), 'health')
    assert.equal(probeCategory('/api/cron/sweep-lockouts'), 'cron')
    assert.equal(probeCategory('/api/users/me'), 'payload-api')
    assert.equal(probeCategory('/admin/login'), 'administration')
    assert.equal(probeCategory('/cenik'), 'public')
    assert.equal(probeCategory('/prihlaseni'), 'accounts')
    assert.equal(probeCategory('/webhooks/stripe'), 'payments')
    assert.equal(probeCategory('/_next/static/x.js'), 'framework')
    assert.equal(probeCategory('/does-not-exist'), 'unknown')
    // `/api/cron` itself is not a cron route; it is the REST API.
    assert.equal(probeCategory('/api/cron'), 'payload-api')
  })
})

describe('proxy policy "admin": a correctly restricted proxy passes', () => {
  it('accepts a proxy 401, 403 or 404 for every administrative path, in every mode', () => {
    for (const mode of ['PRIVATE', 'INFORMATIONAL', 'FULL']) {
      for (const path of ADMIN_PATHS) {
        for (const status of [401, 403, 404]) {
          const result = verdict(proxy(status), { mode, path })
          assert.equal(
            result.ok,
            true,
            `${mode} ${path} ${status}: ${result.note}`,
          )
        }
      }
    }
  })

  it('also accepts the raw spellings that normalise to an administrative path', () => {
    for (const path of [
      '/historie/../admin',
      '/historie/%2e%2e/api/users/me',
    ]) {
      assert.equal(
        verdict(proxy(403), { mode: 'PRIVATE', path }).ok,
        true,
        path,
      )
    }
  })

  it('still requires the application to answer the public site as the gate decides', () => {
    assert.equal(
      verdict(app(200), { mode: 'INFORMATIONAL', path: '/cenik' }).ok,
      true,
    )
    assert.equal(
      verdict(app(404, 'not-found'), {
        mode: 'INFORMATIONAL',
        path: '/prihlaseni',
      }).ok,
      true,
    )
    assert.equal(
      verdict(app(503, 'private'), { mode: 'PRIVATE', path: '/cenik' }).ok,
      true,
    )
  })

  it('accepts cron either refused by the proxy or refused by the route', () => {
    const path = '/api/cron/sweep-lockouts'
    assert.equal(verdict(proxy(403), { mode: 'PRIVATE', path }).ok, true)
    assert.equal(verdict(app(404), { mode: 'PRIVATE', path }).ok, true)
  })

  it('requires the health check to reach the application', () => {
    assert.equal(
      verdict(HEALTHY_ANSWER, { mode: 'PRIVATE', path: '/healthz' }).ok,
      true,
    )
    assert.equal(
      verdict(proxy(403), { mode: 'PRIVATE', path: '/healthz' }).ok,
      false,
    )
  })
})

describe('proxy policy "admin": an exposed administrative endpoint fails', () => {
  it('fails when the application answered, whatever the status', () => {
    for (const mode of ['PRIVATE', 'INFORMATIONAL', 'FULL']) {
      for (const path of ADMIN_PATHS) {
        // 200 (reachable), 503 (the REST guard's refusal), and 401/403
        // produced by the application itself all mean the client reached it.
        for (const observed of [
          app(200, null, REST_OK),
          app(503, 'private', REST_OK),
          app(403, null, REST_OK),
          app(401, null, REST_OK),
          app(307),
        ]) {
          const result = verdict(observed, { mode, path })
          assert.equal(result.ok, false, `${mode} ${path} ${observed.status}`)
          assert.match(result.note, /REACHABLE/)
        }
      }
    }
  })

  it('fails when the proxy answers something that is not a refusal', () => {
    for (const status of [200, 302, 500, 502]) {
      const result = verdict(proxy(status), { mode: 'PRIVATE', path: '/admin' })
      assert.equal(result.ok, false, String(status))
    }
  })

  it('fails when the proxy also refuses the public site', () => {
    assert.equal(
      verdict(proxy(403), { mode: 'INFORMATIONAL', path: '/cenik' }).ok,
      false,
    )
    assert.equal(
      verdict(proxy(403), { mode: 'INFORMATIONAL', path: '/prihlaseni' }).ok,
      false,
    )
  })
})

describe('target "app": talking to the application directly', () => {
  it('requires the application to answer everything, administration included', () => {
    for (const path of ['/admin', '/api/users/me', '/cenik', '/healthz']) {
      const result = verdict(proxy(403), {
        mode: 'PRIVATE',
        path,
        target: 'app',
      })
      assert.equal(result.ok, false, path)
      assert.match(result.note, /not answered by the application/)
    }
  })

  it('expects the REST guard in PRIVATE, and an open REST API otherwise', () => {
    const path = '/api/legal-pages'
    assert.equal(
      verdict(app(503, 'private', REST_OK), {
        mode: 'PRIVATE',
        path,
        target: 'app',
      }).ok,
      true,
    )
    assert.equal(
      verdict(app(200, null, REST_OK), { mode: 'PRIVATE', path, target: 'app' })
        .ok,
      false,
    )
    assert.equal(
      verdict(app(200, null, REST_OK), {
        mode: 'INFORMATIONAL',
        path,
        target: 'app',
      }).ok,
      true,
    )
  })

  it('behaves the same with proxy policy "none"', () => {
    for (const [observed, path] of [
      [app(200), '/admin'],
      [proxy(403), '/admin'],
    ] as const) {
      assert.equal(
        verdict(observed, { mode: 'PRIVATE', path, policy: 'none' }).ok,
        verdict(observed, { mode: 'PRIVATE', path, target: 'app' }).ok,
      )
    }
  })
})

describe('proxy policy "site": a non-public host', () => {
  it('requires a proxy refusal everywhere but the health check', () => {
    for (const path of [
      '/',
      '/cenik',
      '/prihlaseni',
      '/admin',
      '/api/users/me',
      '/does-not-exist',
    ]) {
      assert.equal(
        verdict(proxy(401), { mode: 'INFORMATIONAL', path, policy: 'site' }).ok,
        true,
        path,
      )
      assert.equal(
        verdict(app(200, null, REST_OK), {
          mode: 'INFORMATIONAL',
          path,
          policy: 'site',
        }).ok,
        false,
        path,
      )
    }

    assert.equal(
      verdict(HEALTHY_ANSWER, {
        mode: 'INFORMATIONAL',
        path: '/healthz',
        policy: 'site',
      }).ok,
      true,
    )
    assert.equal(
      verdict(proxy(401), {
        mode: 'INFORMATIONAL',
        path: '/healthz',
        policy: 'site',
      }).ok,
      false,
    )
  })
})

describe('server errors are not evidence', () => {
  it('flags a 5xx on a passed route instead of counting it as expected', () => {
    const result = verdict(app(500), {
      mode: 'INFORMATIONAL',
      path: '/cenik',
      target: 'app',
    })
    assert.equal(result.ok, true)
    assert.equal(result.ok && result.serverError, true)
  })

  it('fails a route the gate must refuse that answered 500', () => {
    for (const [mode, path] of [
      ['INFORMATIONAL', '/prihlaseni'],
      ['INFORMATIONAL', '/ucet'],
      ['PRIVATE', '/'],
    ] as const) {
      assert.equal(
        verdict(app(500), { mode, path, target: 'app' }).ok,
        false,
        path,
      )
    }
  })

  it('fails a route the gate must refuse that the application passed', () => {
    assert.equal(
      verdict(app(200), {
        mode: 'INFORMATIONAL',
        path: '/registrace',
        target: 'app',
      }).ok,
      false,
    )
  })
})

describe('the REST cache rule', () => {
  it('fails an application REST response without private, no-store', () => {
    for (const cacheControl of [
      null,
      'no-store',
      'private',
      'public, max-age=60',
    ]) {
      const result = verdict(app(200, null, cacheControl), {
        mode: 'INFORMATIONAL',
        path: '/api/globals/site-settings',
        target: 'app',
      })
      assert.equal(result.ok, false, String(cacheControl))
    }
  })

  it("does not apply to the framework's own 405 for a method the REST mount does not export", () => {
    assert.equal(
      verdict(app(405), {
        mode: 'INFORMATIONAL',
        method: 'PUT',
        path: '/api/users/me',
        target: 'app',
      }).ok,
      true,
    )
    // But the 405 must still be the framework's, not a pass.
    assert.equal(
      verdict(app(200, null, REST_OK), {
        mode: 'INFORMATIONAL',
        method: 'PUT',
        path: '/api/users/me',
        target: 'app',
      }).ok,
      false,
    )
  })

  it('applies to REST refusals too, and not to pages', () => {
    assert.equal(
      verdict(app(503, 'private', 'no-store'), {
        mode: 'PRIVATE',
        path: '/api/users/me/x',
        target: 'app',
      }).ok,
      false,
    )
    assert.equal(
      verdict(app(200), {
        mode: 'INFORMATIONAL',
        path: '/cenik',
        target: 'app',
      }).ok,
      true,
    )
  })
})

/* -------------------------------------------------------------------------- */
/* Answers that do not show a working route                                   */
/* -------------------------------------------------------------------------- */

const direct = (
  observed: Observation,
  mode: string,
  path: string,
  method = 'GET',
  kind: ProbeKind = 'plain',
) =>
  judge(
    expectationFor({
      mode,
      method,
      rawPath: path,
      target: 'app',
      policy: 'none',
    }),
    observed,
    { restResponse: isRestPath(normalisedPath(path)), kind },
  )

describe('the health check', () => {
  const healthy = (status: number): Observation => ({
    ...app(status),
    healthy: true,
  })

  it('passes only when it reports a healthy application', () => {
    for (const mode of LAUNCH_MODES) {
      for (const status of [200, ...STATUSES, 204, 304, 504]) {
        for (const method of ['GET', 'HEAD']) {
          const result = direct(healthy(status), mode, '/healthz', method)

          assert.equal(result.ok, status === 200, `${method} ${status}`)
          // Never "passed, but 5xx": that could be tolerated.
          assert.equal(result.ok && result.serverError, false)
        }
      }
      assert.equal(direct(app(200), mode, '/healthz').ok, false)
      assert.equal(
        direct({ ...healthy(200), softRedirects: ['/'] }, mode, '/healthz').ok,
        false,
      )
    }
  })

  it('is judged the same through a proxy that restricts the rest', () => {
    for (const policy of ['none', 'admin', 'site'] as const) {
      for (const [observed, ok] of [
        [healthy(200), true],
        [healthy(404), false],
        [healthy(503), false],
        [app(200), false],
        [proxy(200), false],
      ] as const) {
        assert.equal(
          verdict(observed, { mode: 'PRIVATE', path: '/healthz', policy }).ok,
          ok,
          `${policy} ${observed.status}`,
        )
      }
    }
  })

  it('reads the body of the real route', () => {
    assert.equal(
      reportsHealthy('{"status":"ok","version":"0.1.0","database":"up"}'),
      true,
    )
    for (const body of [
      '',
      'ok',
      'null',
      '"ok"',
      '{}',
      '{"status":"ok"}',
      '{"status":"degraded","database":"down"}',
      '{"status":"ok","database":"down"}',
      '{"status":"degraded","database":"up"}',
    ]) {
      assert.equal(reportsHealthy(body), false, body)
    }

    const route = readFileSync(`${APP_DIR}/healthz/route.ts`, 'utf8')
    assert.match(route, /status: databaseUp \? 'ok' : 'degraded'/)
    assert.match(route, /database: databaseUp \? 'up' : 'down'/)
    assert.match(route, /status: databaseUp \? 200 : 503/)
  })
})

describe('addresses that must work', () => {
  const PAGES = discoverAppRoutes(APP_DIR).filter(
    (route) => route.kind !== 'route' || route.template.endsWith('.txt'),
  )

  it('are every page and document without a variable part', () => {
    const redirecting = (path: string) =>
      EXPECTED_REDIRECTS.some((rule) => rule.from.test(path))

    const fixed = PAGES.map((route) => route.template).filter(
      (template) =>
        !template.includes('[') &&
        !redirecting(template) &&
        // Never served by a production build.
        classifyPath(template)?.area !== 'preview',
    )

    // The sign-in page of the admin panel has no route file of its own.
    assert.deepEqual(
      [...FIXED_ADDRESSES].sort(),
      [...fixed, '/admin/login'].sort(),
    )
  })

  it('must answer 200 to GET and HEAD wherever the gate passes them', () => {
    for (const mode of LAUNCH_MODES) {
      for (const path of FIXED_ADDRESSES) {
        if (appExpectation(mode, 'GET', path).kind !== 'pass') continue

        for (const method of ['GET', 'HEAD']) {
          for (const kind of ['plain', 'rsc', 'prefetch'] as const) {
            for (const status of [200, 204, 400, 401, 403, 404, 410, 429]) {
              assert.equal(
                direct(app(status), mode, path, method, kind).ok,
                status === 200,
                `${mode} ${method} ${kind} ${path} ${status}`,
              )
            }
          }
        }
      }
    }
  })

  it('leave a 4xx to sample addresses and anonymous API calls', () => {
    for (const path of ['/tipy/sample-slug', '/ucet/doklady/sample-id']) {
      assert.equal(direct(app(404), 'FULL', path).ok, true, path)
    }
    assert.equal(direct(app(403, null, REST_OK), 'FULL', '/api/users').ok, true)
  })
})

describe('a page for signed-in visitors', () => {
  const GUARDED = [
    ['FULL', '/ucet'],
    ['FULL', '/ucet/doklady'],
    ['FULL', '/ucet/zabezpeceni'],
    ['PRIVATE', '/admin'],
    ['INFORMATIONAL', '/admin/collections/users'],
    ['FULL', '/admin/account'],
  ] as const

  it('must not be shown to an anonymous one', () => {
    for (const [mode, path] of GUARDED) {
      for (const kind of ['plain', 'rsc'] as const) {
        for (const status of [200, 204, 401, 403, 404]) {
          const result = direct(app(status), mode, path, 'GET', kind)

          assert.equal(result.ok, false, `${mode} ${path} ${kind} ${status}`)
          assert.match(result.note, /to an anonymous visitor/)
        }
      }
    }
  })

  it('may answer a prefetch with its shell, and HEAD without a body', () => {
    for (const [mode, path] of GUARDED) {
      assert.equal(direct(app(200), mode, path, 'GET', 'prefetch').ok, true)
      assert.equal(direct(app(200), mode, path, 'HEAD').ok, true)
    }
  })
})

describe('design previews', () => {
  it('must be refused by the gate in every mode', () => {
    for (const mode of LAUNCH_MODES) {
      for (const path of [
        '/nahled',
        '/nahled/homepage',
        '/historie/../nahled/homepage',
        '/_next/data/build/nahled/homepage.json',
      ]) {
        for (const method of HTTP_METHODS) {
          for (const observed of [app(200), app(404), app(500)]) {
            assert.equal(direct(observed, mode, path, method).ok, false)
          }
          assert.equal(
            direct(
              mode === 'PRIVATE' ? app(503, 'private') : app(404, 'not-found'),
              mode,
              path,
              method,
            ).ok,
            true,
            `${mode} ${method} ${path}`,
          )
        }
      }
    }
  })

  it('must not be found under another spelling either', () => {
    for (const path of ['/n%61hled/homepage', '/NAHLED/homepage', '//nahled']) {
      for (const method of ['GET', 'HEAD']) {
        assert.equal(direct(app(404), 'FULL', path, method).ok, true, path)
        for (const observed of [app(200), app(500), app(403)]) {
          assert.equal(direct(observed, 'FULL', path, method).ok, false, path)
        }
      }
    }
  })
})

describe('build identity', () => {
  it('names the files that belong to one build only', () => {
    assert.deepEqual(
      identityFiles(
        [
          'chunks/a.js',
          'chunks/b.js',
          'id/_ssgManifest.js',
          'id/_buildManifest.js',
        ],
        'id',
      ),
      ['id/_buildManifest.js', 'id/_ssgManifest.js', 'chunks/a.js'],
    )
    assert.deepEqual(identityFiles([], 'id'), [])
    assert.equal(assetUrl('a b/c.js'), '/_next/static/a%20b/c.js')
  })

  it('finds routes that only one of build and source has', () => {
    assert.deepEqual(
      compareBuildRoutes(['/', '/old', '/_not-found'], ['/', '/new']),
      { unknown: ['/old'], missing: ['/new'] },
    )
  })
})

/* -------------------------------------------------------------------------- */
/* Cron routes                                                                */
/* -------------------------------------------------------------------------- */

const CRON_ROUTES = discoverAppRoutes(APP_DIR).filter((route) =>
  route.template.startsWith('/api/cron/'),
)
const CRON_PATHS = CRON_ROUTES.flatMap((route) => route.samples)

/** Every way an anonymous cron probe could be answered. */
const STATUSES = [
  200, 201, 204, 301, 302, 303, 307, 308, 400, 401, 403, 404, 405, 429, 500,
  502, 503,
]
const PROXY_REFUSALS = [401, 403, 404]

describe('the cron routes the expectations describe', () => {
  it('finds them', () => {
    assert.ok(CRON_PATHS.length >= 2, CRON_PATHS.join(', '))
    for (const path of CRON_PATHS) assert.equal(probeCategory(path), 'cron')
  })

  it('export GET only, behind the bearer check', () => {
    for (const route of CRON_ROUTES) {
      const source = readFileSync(`${APP_DIR}/${route.file}`, 'utf8')
      const exported = [
        ...source.matchAll(
          /^export\s+(?:async\s+)?(?:function|const)\s+(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b/gm,
        ),
      ].map((match) => match[1])

      assert.deepEqual(exported, ['GET'], route.file)
      assert.doesNotMatch(source, /^export\s*\{/m, route.file)
      assert.match(source, /authorizeCronRequest\(request\.headers\)/)
      assert.match(source, /return cronForbiddenResponse\(\)/)
    }
  })

  describe('the refusal itself', () => {
    let status: number

    before(async () => {
      Object.assign(process.env, PLACEHOLDER_ENV)
      const { cronForbiddenResponse } = await import('../cron/authorize.ts')
      status = cronForbiddenResponse().status
    })

    it('is the status expected of GET and HEAD', () => {
      assert.equal(cronRejectionStatus('GET'), status)
      assert.equal(cronRejectionStatus('HEAD'), status)
    })
  })
})

describe('anonymous cron, answered by the application', () => {
  const vantages = [
    { target: 'app', policy: 'none' },
    { target: 'proxy', policy: 'none' },
    { target: 'proxy', policy: 'admin' },
  ] as const

  it("passes only with the route's own refusal for the method", () => {
    for (const mode of LAUNCH_MODES) {
      for (const vantage of vantages) {
        for (const path of CRON_PATHS) {
          for (const method of HTTP_METHODS) {
            for (const status of STATUSES) {
              const result = verdict(app(status), {
                mode,
                method,
                path,
                ...vantage,
              })
              assert.equal(
                result.ok,
                status === cronRejectionStatus(method),
                `${mode} ${vantage.policy} ${method} ${path} ${status}`,
              )
              // Never "passed, but 5xx": that could be tolerated.
              assert.equal(result.ok && result.serverError, false)
            }
          }
        }
      }
    }
  })

  it('never expects 200 or a server error', () => {
    for (const method of HTTP_METHODS) {
      const status = cronRejectionStatus(method)
      assert.ok(status !== 200 && status < 500, `${method} ${status}`)
    }
  })

  it('fails a gate refusal, which is not the route answering', () => {
    for (const vantage of vantages) {
      assert.equal(
        verdict(app(404, 'not-found'), {
          mode: 'INFORMATIONAL',
          path: '/api/cron/sweep-lockouts',
          ...vantage,
        }).ok,
        false,
      )
    }
  })

  it('accepts a proxy refusal under "admin" only', () => {
    for (const mode of LAUNCH_MODES) {
      for (const path of CRON_PATHS) {
        for (const method of HTTP_METHODS) {
          for (const status of STATUSES) {
            assert.equal(
              verdict(proxy(status), { mode, method, path }).ok,
              PROXY_REFUSALS.includes(status),
              `admin ${mode} ${method} ${path} ${status}`,
            )

            for (const direct of [
              { target: 'app', policy: 'none' },
              { target: 'proxy', policy: 'none' },
            ] as const) {
              assert.equal(
                verdict(proxy(status), { mode, method, path, ...direct }).ok,
                false,
                `${direct.target} ${mode} ${method} ${path} ${status}`,
              )
            }
          }
        }
      }
    }
  })
})

describe('anonymous cron under "site"', () => {
  it('passes with a proxy 401, 403 or 404 and nothing else', () => {
    for (const mode of LAUNCH_MODES) {
      for (const path of CRON_PATHS) {
        for (const method of HTTP_METHODS) {
          for (const status of STATUSES) {
            assert.equal(
              verdict(proxy(status), { mode, method, path, policy: 'site' }).ok,
              PROXY_REFUSALS.includes(status),
              `${mode} ${method} ${path} ${status}`,
            )
          }
        }
      }
    }
  })

  it('fails every application answer, whatever its status', () => {
    for (const mode of LAUNCH_MODES) {
      for (const path of CRON_PATHS) {
        for (const method of HTTP_METHODS) {
          for (const status of STATUSES) {
            for (const gate of [null, 'private', 'not-found']) {
              const result = verdict(app(status, gate), {
                mode,
                method,
                path,
                policy: 'site',
              })
              assert.equal(
                result.ok,
                false,
                `${mode} ${method} ${path} ${status} ${gate}`,
              )
              assert.match(result.note, /REACHABLE/)
            }
          }
        }
      }
    }
  })
})

/* -------------------------------------------------------------------------- */
/* Redirects                                                                  */
/* -------------------------------------------------------------------------- */

const BASE = 'https://host.example:8443'
const REDIRECT_STATUSES = [301, 302, 303, 307, 308]

/** The same target as a path and as an absolute same-origin URL. */
const bothForms = (path: string) => [path, `${BASE}${path}`]

const answer = (
  status: number,
  location: string | null,
  { seen = false, gate = null as string | null } = {},
): Observation => ({
  status,
  location,
  seen,
  gate,
  cacheControl: null,
  softRedirects: [],
})

type Sent = {
  mode?: string
  method?: string
  kind?: ProbeKind
  path: string
  target?: VerificationTarget
  policy?: ProxyPolicy
}

const follow = (
  observed: ReturnType<typeof answer>,
  {
    mode = 'PRIVATE',
    method = 'GET',
    kind = 'plain',
    path,
    target = 'proxy',
    policy = 'admin',
  }: Sent,
) =>
  followUp(
    { mode, method, kind, rawPath: path, target, policy },
    observed,
    BASE,
  )

const DIRECT = [
  { target: 'app', policy: 'none' },
  { target: 'proxy', policy: 'none' },
  { target: 'proxy', policy: 'admin' },
] as const

describe('a redirect where the proxy must refuse', () => {
  const restricted = [
    ...ADMIN_PATHS.map((path) => ({ policy: 'admin', path }) as const),
    { policy: 'admin', path: '/admin/' } as const,
    { policy: 'admin', path: '/historie/../admin' } as const,
    ...[
      '/',
      '/cenik',
      '/cenik/',
      '//prihlaseni',
      '/admin',
      '/api/users/me',
      '/api/cron/sweep-lockouts',
      '/does-not-exist',
    ].map((path) => ({ policy: 'site', path }) as const),
  ]
  const destinations = ['/', '/healthz', '/cenik', '/admin']

  it('is never followed, and fails as the answer', () => {
    for (const mode of LAUNCH_MODES) {
      for (const { policy, path } of restricted) {
        for (const status of REDIRECT_STATUSES) {
          const targets = [
            ...destinations,
            canonicalPath(path) ?? path,
            `${path}?_rsc`,
          ].flatMap(bothForms)

          for (const location of targets) {
            for (const seen of [false, true]) {
              for (const kind of ['plain', 'rsc', 'prefetch'] as const) {
                const observed = answer(status, location, { seen })
                const label = `${mode} ${policy} ${kind} ${path} ${status} ${location} ${seen}`

                assert.equal(
                  follow(observed, { mode, kind, path, policy }),
                  null,
                  label,
                )

                const result = verdict(observed, { mode, path, policy })
                assert.equal(result.ok, false, label)
                if (seen) assert.match(result.note, /REACHABLE/)
              }
            }
          }
        }
      }
    }
  })

  it('is not followed from a restricted spelling to a less restricted one', () => {
    // Each of these must be refused by the proxy; its canonical form need not.
    for (const [policy, path, canonical] of [
      ['site', '/healthz/', '/healthz'],
      ['site', '//healthz', '/healthz'],
      ['admin', '/api/cron/sweep-lockouts/', '/api/cron/sweep-lockouts'],
    ] as const) {
      assert.equal(canonicalPath(path), canonical)

      for (const location of bothForms(canonical)) {
        assert.equal(
          follow(answer(308, location), { path, policy }),
          null,
          `${policy} ${path} ${location}`,
        )
      }
    }
  })

  it('is not followed towards such a path either', () => {
    // `//admin` is not itself an administrative path; its canonical form is.
    for (const location of bothForms('/admin')) {
      const observed = answer(308, location)
      assert.equal(follow(observed, { path: '//admin' }), null)
      assert.equal(
        verdict(observed, { mode: 'PRIVATE', path: '//admin' }).ok,
        false,
      )
    }
  })
})

describe('canonical spellings', () => {
  it('are those the framework redirects to', () => {
    for (const [raw, canonical] of [
      ['/cenik/', '/cenik'],
      ['/cenik/?q=1', '/cenik'],
      ['//cenik', '/cenik'],
      ['//cenik//', '/cenik/'],
      ['/historie//', '/historie/'],
      ['/\\cenik', '/cenik'],
      ['/auth/sample/%2e%2e', '/auth'],
      ['/ucet/doklady/1/%2e%2e', '/ucet/doklady'],
    ] as const) {
      assert.equal(canonicalPath(raw), canonical, raw)
    }

    for (const path of [
      '/',
      '/cenik',
      '/historie/../cenik',
      '/ucet%2Fdoklady',
    ]) {
      assert.equal(canonicalPath(path), null, path)
    }
  })
})

describe('the canonical-path redirect', () => {
  const cases = [
    ['/prihlaseni/', '/prihlaseni'],
    ['//prihlaseni', '/prihlaseni'],
    ['/auth/sample/%2e%2e', '/auth'],
    ['/cenik/?a=1&b=%20', '/cenik?a=1&b=%20'],
  ] as const

  it('is followed, relative or absolute, to the expectation of the target', () => {
    for (const mode of LAUNCH_MODES) {
      for (const vantage of DIRECT) {
        for (const [path, canonical] of cases) {
          for (const location of bothForms(canonical)) {
            assert.deepEqual(
              follow(answer(308, location), { mode, path, ...vantage }),
              {
                path: canonical,
                expected: expectationFor({
                  mode,
                  method: 'GET',
                  rawPath: canonical,
                  ...vantage,
                }),
                hops: 1,
              },
              `${mode} ${vantage.policy} ${path} ${location}`,
            )
          }
        }
      }
    }
  })

  it('is followed for any method', () => {
    for (const method of HTTP_METHODS) {
      assert.ok(
        follow(answer(308, '/prihlaseni'), { method, path: '/prihlaseni/' }),
        method,
      )
    }
  })

  it('still requires the application at the target when it was expected first', () => {
    // The first spelling is no cron route, so the application was expected.
    const next = follow(answer(308, '/api/cron/sweep-lockouts'), {
      path: '//api/cron/sweep-lockouts',
    })

    assert.ok(next)
    assert.equal(judge(next.expected, proxy(403)).ok, false)
    assert.equal(judge(next.expected, app(404)).ok, true)
    assert.equal(judge(next.expected, app(200)).ok, false)
  })

  it('is not recognised in any other shape', () => {
    const path = '/prihlaseni/'
    const refused = [
      // Another status, or none to go to.
      ...[301, 302, 303, 307].map((status) => answer(status, '/prihlaseni')),
      answer(308, null),
      answer(200, '/prihlaseni'),
      // Answered after the gate ran, or refused by it.
      answer(308, '/prihlaseni', { seen: true }),
      answer(308, '/prihlaseni', { gate: 'not-found' }),
      // Another target or query.
      ...[
        '/',
        '/cenik',
        '/prihlaseni/',
        '/prihlaseni?next=1',
        'prihlaseni',
      ].map((location) => answer(308, location)),
      // Another origin: host, scheme or port; or not a URL.
      ...[
        'https://other.example:8443/prihlaseni',
        'http://host.example:8443/prihlaseni',
        'https://host.example/prihlaseni',
        '//other.example/prihlaseni',
        'https://[',
      ].map((location) => answer(308, location)),
    ]

    for (const observed of refused) {
      assert.equal(
        follow(observed, { path }),
        null,
        `${observed.status} ${observed.location} ${observed.seen} ${observed.gate}`,
      )
    }

    assert.equal(
      follow(answer(308, '/cenik'), { path: '/cenik' }),
      null,
      'a canonical path has nothing to be redirected to',
    )
  })

  it('fails as the answer when it is not followed', () => {
    for (const status of REDIRECT_STATUSES) {
      assert.equal(
        verdict(answer(status, '/'), {
          mode: 'INFORMATIONAL',
          path: '/cenik',
        }).ok,
        false,
        `from the proxy, ${status}`,
      )
      assert.equal(
        verdict(answer(status, '/', { seen: true }), {
          mode: 'INFORMATIONAL',
          path: '/ucet',
        }).ok,
        false,
        `from the application on a closed path, ${status}`,
      )
    }
  })
})

describe('the RSC cache-busting redirect', () => {
  const marked = (location: string) => answer(307, location, { seen: true })

  const cases = [
    ['INFORMATIONAL', '/cenik', '/cenik?_rsc'],
    ['INFORMATIONAL', '/cenik?q=1', '/cenik?q=1&_rsc=HEAvJdHAQJrUAe2K'],
    ['PRIVATE', '/healthz', '/healthz?_rsc'],
    // Passed by the gate, then refused by the REST guard.
    ['PRIVATE', '/api/legal-pages', '/api/legal-pages?_rsc'],
    ['PRIVATE', '/api/cron/sweep-lockouts', '/api/cron/sweep-lockouts?_rsc'],
  ] as const

  it('is followed for RSC requests, relative or absolute', () => {
    for (const [mode, path, target] of cases) {
      for (const kind of ['rsc', 'prefetch'] as const) {
        for (const location of bothForms(target)) {
          const next = follow(marked(location), {
            mode,
            kind,
            path,
            policy: 'none',
          })
          assert.equal(next?.path, target, `${mode} ${path} ${location}`)
          assert.equal(next?.expected.by, 'app')
        }
      }
    }
  })

  it('resolves dot segments, as the framework does', () => {
    assert.equal(
      follow(marked('/cenik?_rsc'), {
        mode: 'INFORMATIONAL',
        kind: 'rsc',
        path: '/historie/../cenik',
      })?.path,
      '/cenik?_rsc',
    )
  })

  it('does not let a proxy refusal count once the application has answered', () => {
    const next = follow(marked('/api/cron/sweep-lockouts?_rsc'), {
      kind: 'rsc',
      path: '/api/cron/sweep-lockouts',
    })

    assert.ok(next)
    assert.equal(next.expected.by, 'app')
    assert.equal(judge(next.expected, proxy(403)).ok, false)
    assert.equal(judge(next.expected, app(404)).ok, true)
    assert.equal(judge(next.expected, app(200)).ok, false)
  })

  it('is not recognised in any other shape', () => {
    const sent = {
      mode: 'INFORMATIONAL',
      kind: 'rsc',
      path: '/cenik?q=1',
    } as const
    const target = '/cenik?q=1&_rsc'

    assert.ok(follow(marked(target), sent))

    for (const kind of ['plain', 'action'] as const) {
      assert.equal(follow(marked(target), { ...sent, kind }), null, kind)
    }
    // Without the marker, with a gate refusal, or another status.
    assert.equal(follow(answer(307, target), sent), null)
    assert.equal(
      follow(answer(307, target, { seen: true, gate: 'not-found' }), sent),
      null,
    )
    for (const status of [301, 302, 303, 308]) {
      assert.equal(
        follow(answer(status, target, { seen: true }), sent),
        null,
        String(status),
      )
    }
    for (const location of [
      '/cenik?q=1',
      '/cenik?_rsc',
      '/cenik?q=2&_rsc',
      '/cenik?q=1&x=1&_rsc',
      '/?q=1&_rsc',
      '/historie?q=1&_rsc',
      'https://other.example/cenik?q=1&_rsc',
    ]) {
      assert.equal(follow(marked(location), sent), null, location)
    }
    // A path the gate refuses: it should have been refused, not redirected.
    for (const mode of ['PRIVATE', 'INFORMATIONAL']) {
      assert.equal(
        follow(marked('/ucet?_rsc'), { mode, kind: 'rsc', path: '/ucet' }),
        null,
        mode,
      )
    }
  })
})

/* -------------------------------------------------------------------------- */
/* Build assets                                                               */
/* -------------------------------------------------------------------------- */

describe('build assets under "site"', () => {
  const path = '/_next/static/chunks/main.js'

  it('must be refused with 401 or 403', () => {
    for (const mode of LAUNCH_MODES) {
      for (const status of [...STATUSES, 206, 304]) {
        assert.equal(
          verdict(proxy(status), { mode, path, policy: 'site' }).ok,
          status === 401 || status === 403,
          `${mode} ${status}`,
        )
      }
    }
  })

  it('fails the application answering, with or without the marker', () => {
    for (const observed of [proxy(200), proxy(404), app(403)]) {
      assert.equal(
        verdict(observed, { mode: 'PRIVATE', path, policy: 'site' }).ok,
        false,
      )
    }
  })

  it('probes only files the build has, one per folder and file type', () => {
    assert.deepEqual(
      assetProbePaths([
        'chunks/b.js',
        'chunks/a.js',
        'chunks/a.css',
        'media/font.woff2',
        'media/image.png',
        'build-id/_buildManifest.js',
        'chunks/nested/c.js',
        'media/a b#.png',
      ]),
      [
        '/_next/static/build-id/_buildManifest.js',
        '/_next/static/chunks/a.css',
        '/_next/static/chunks/a.js',
        '/_next/static/media/a%20b%23.png',
        '/_next/static/media/font.woff2',
      ],
    )
    assert.deepEqual(assetProbePaths([]), [])
  })
})

/* -------------------------------------------------------------------------- */
/* The image optimiser                                                        */
/* -------------------------------------------------------------------------- */

const IMAGE_REQUEST =
  '/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Fpixel.png&w=32&q=75'

describe('the image optimiser under "site"', () => {
  const paths = ['/_next/image', IMAGE_REQUEST, '/_next/image/x']

  it('is the route the gate knows by that name', () => {
    assert.equal(classifyPath('/_next/image')?.name, 'image-optimizer')
  })

  it('must be refused with 401 or 403', () => {
    for (const mode of LAUNCH_MODES) {
      for (const path of paths) {
        for (const method of HTTP_METHODS) {
          for (const status of STATUSES) {
            assert.equal(
              verdict(proxy(status), { mode, method, path, policy: 'site' }).ok,
              status === 401 || status === 403,
              `${mode} ${method} ${path} ${status}`,
            )
          }
        }
      }
    }
  })

  it('fails an exposed optimiser, with or without the marker', () => {
    for (const mode of LAUNCH_MODES) {
      // Served, refused by the optimiser, missing file, closed by the gate.
      for (const observed of [
        app(200),
        app(400),
        app(404),
        app(405, 'method'),
        app(503, 'private'),
        app(403),
        proxy(200),
        proxy(400),
        proxy(404),
        proxy(500),
      ]) {
        assert.equal(
          verdict(observed, { mode, path: IMAGE_REQUEST, policy: 'site' }).ok,
          false,
          `${mode} ${observed.status} ${observed.seen}`,
        )
      }
    }
  })

  it('belongs to the application at every other vantage point', () => {
    for (const mode of LAUNCH_MODES) {
      for (const vantage of DIRECT) {
        assert.equal(
          expectationFor({
            mode,
            method: 'GET',
            rawPath: IMAGE_REQUEST,
            ...vantage,
          }).by,
          'app',
        )
      }
    }
  })

  it('is probed with an image the build holds, at an allowed size', () => {
    const files = ['chunks/a.js', 'media/font.woff2', 'media/pixel.png']

    assert.equal(
      imageProbePath(files, {
        deviceSizes: [640, 1080],
        imageSizes: [64, 32],
        qualities: [50, 75],
      }),
      IMAGE_REQUEST,
    )
    // No configuration: the framework's defaults.
    assert.match(imageProbePath(files, {}) ?? '', /&w=640&q=75$/)
    assert.match(imageProbePath(files, { qualities: [60] }) ?? '', /&q=60$/)
    // The name is encoded once for the asset URL and once as a parameter.
    assert.equal(
      new URL(
        imageProbePath(['media/a b&c.png'], {}) ?? '',
        BASE,
      ).searchParams.get('url'),
      '/_next/static/media/a%20b%26c.png',
    )
    // Never a file the build does not have.
    assert.match(
      imageProbePath(['chunks/a.js'], {}) ?? '',
      /url=%2F_next%2Fstatic%2Fchunks%2Fa\.js&/,
    )
    assert.equal(imageProbePath([], {}), null)
  })
})

/* -------------------------------------------------------------------------- */
/* Redirects inside a response                                                */
/* -------------------------------------------------------------------------- */

describe('redirects a response carries outside its status', () => {
  const read = (
    body: string,
    contentType: string | null = 'text/html; charset=utf-8',
    refresh: string | null = null,
  ) => softRedirects({ body, contentType, refresh })

  // As the framework writes them in a streamed document and an RSC payload.
  const element =
    '<meta id="__next-page-redirect" http-equiv="refresh" content="1;url=/prihlaseni"/>'
  const inScript = String.raw`<script>self.__next_f.push([1,"3:E{\"digest\":\"NEXT_REDIRECT;replace;/admin/login?redirect=%2Fadmin%2Fx;307;\"}\n"])</script>`
  const payload = '1:E{"digest":"NEXT_REDIRECT;replace;/prihlaseni;307;"}\n'

  it('reads the refresh element and the redirect digest', () => {
    assert.deepEqual(read(`<html>${element}</html>`), ['/prihlaseni'])
    assert.deepEqual(read(inScript), ['/admin/login?redirect=%2Fadmin%2Fx'])
    assert.deepEqual(read(payload, 'text/x-component'), ['/prihlaseni'])
    assert.deepEqual(read(`${element}${payload}`), ['/prihlaseni'])
    assert.deepEqual(read(`${element}${inScript}`), [
      '/prihlaseni',
      '/admin/login?redirect=%2Fadmin%2Fx',
    ])
    for (const status of [303, 308]) {
      assert.deepEqual(
        read(`NEXT_REDIRECT;push;/x;${status};`, 'text/x-component'),
        ['/x'],
      )
    }
  })

  it('reads other spellings of the element, and the header', () => {
    assert.deepEqual(
      read(`<META content="0; URL='/a?x=1&amp;y=2'" HTTP-EQUIV=Refresh>`),
      ['/a?x=1&y=2'],
    )
    assert.deepEqual(
      read(
        String.raw`NEXT_REDIRECT;replace;/a?x=1&y=2;307;`,
        'text/x-component',
      ),
      ['/a?x=1&y=2'],
    )
    assert.deepEqual(read('', 'text/plain', '0; url=/elsewhere'), [
      '/elsewhere',
    ])
  })

  it('finds none where there is none', () => {
    for (const body of [
      '<html><meta charset="utf-8"/><a href="/prihlaseni">x</a></html>',
      // Reloads the same page; names no destination.
      '<meta http-equiv="refresh" content="30">',
      'NEXT_HTTP_ERROR_FALLBACK;404',
    ]) {
      assert.deepEqual(read(body), [], body)
    }
    // Not a document a browser or the client router would act on.
    for (const type of ['text/plain', 'application/json', null]) {
      assert.deepEqual(read(`${element}${payload}`, type), [], String(type))
    }
    assert.deepEqual(read(element, 'text/x-component'), [])
  })
})

/* -------------------------------------------------------------------------- */
/* Redirects on routes the gate passes                                        */
/* -------------------------------------------------------------------------- */

describe('a redirect on a passed route', () => {
  const soft = (
    targets: string[],
    status = 200,
    cacheControl: string | null = null,
  ): Observation => ({
    ...app(status, null, cacheControl),
    softRedirects: targets,
  })
  const byStatus = (status: number, location: string | null) =>
    answer(status, location, { seen: true })

  const judged = (observed: Observation, mode: string, path: string) =>
    judge(
      expectationFor({
        mode,
        method: 'GET',
        rawPath: path,
        target: 'app',
        policy: 'none',
      }),
      observed,
      { restResponse: isRestPath(normalisedPath(path)), baseUrl: BASE },
    )

  const ACCOUNT_PAGES = ['/ucet', '/ucet/doklady', '/ucet/zabezpeceni']
  const ADMIN_PAGES = ['/admin', '/admin/account', '/admin/collections/users']

  it('is never counted as the route working', () => {
    for (const [mode, path] of [
      ['INFORMATIONAL', '/'],
      ['INFORMATIONAL', '/cenik'],
      ['FULL', '/prihlaseni'],
      ['PRIVATE', '/healthz'],
      ['FULL', '/api/legal-pages'],
      ['FULL', '/ucet/doklady/sample-id'],
    ] as const) {
      const observations = [
        ...REDIRECT_STATUSES.flatMap((status) =>
          ['/', '/prihlaseni', '/admin/login', null].map((location) => ({
            ...byStatus(status, location),
            cacheControl: REST_OK,
          })),
        ),
        { ...byStatus(304, null), cacheControl: REST_OK },
        soft(['/'], 200, REST_OK),
        soft(['/prihlaseni'], 200, REST_OK),
        soft(['/admin/login'], 404, REST_OK),
      ]

      for (const observed of observations) {
        const result = judged(observed, mode, path)
        assert.equal(
          result.ok,
          false,
          `${path} ${observed.status} ${observed.location}`,
        )
        assert.match(result.note, /unexpected redirect/)
      }
    }
  })

  it('is accepted apart where the application is expected to send it', () => {
    const cases = [
      ...ACCOUNT_PAGES.map((path) => ['FULL', path, '/prihlaseni'] as const),
      ...LAUNCH_MODES.flatMap((mode) =>
        ADMIN_PAGES.map((path) => [mode, path, '/admin/login'] as const),
      ),
    ]

    for (const [mode, path, to] of cases) {
      for (const observed of [
        soft([to]),
        soft([to, `${BASE}${to}`]),
        soft([`${to}?_rsc=x`]),
        byStatus(307, to),
        byStatus(307, `${BASE}${to}`),
      ]) {
        const result = judged(observed, mode, path)
        assert.ok(result.ok, `${mode} ${path}: ${result.note}`)
        assert.equal(result.redirect, to)
        assert.equal(result.serverError, false)
        assert.match(result.note, /destination is not verified/)
      }
    }

    // The admin panel names the page to return to.
    assert.equal(
      judged(
        soft(['/admin/login?redirect=%2Fadmin%2Faccount']),
        'FULL',
        '/admin/account',
      ).ok,
      true,
    )
  })

  it('fails when it differs from the expected one in any way', () => {
    const to = '/prihlaseni'
    const observations = [
      ...[
        '/',
        '/cenik',
        '/prihlaseni/x',
        '/prihlaseni?next=1',
        '/prihlaseni?redirect=%2F',
        'prihlaseni',
        '',
        'https://other.example/prihlaseni',
        'http://host.example:8443/prihlaseni',
        '//other.example/prihlaseni',
        'https://[',
      ].flatMap((target) => [soft([target]), byStatus(307, target)]),
      // One of several destinations is another.
      soft([to, '/cenik']),
      { ...byStatus(307, to), softRedirects: ['/cenik'] },
      { ...byStatus(307, '/cenik'), softRedirects: [to] },
      byStatus(307, null),
      ...[301, 302, 303, 308].map((status) => byStatus(status, to)),
      ...[201, 401, 404].map((status) => soft([to], status)),
    ]

    for (const observed of observations) {
      assert.equal(
        judged(observed, 'FULL', '/ucet').ok,
        false,
        `${observed.status} ${observed.location} ${observed.softRedirects.join(' ')}`,
      )
    }
  })

  it('fails the admin panel asking for its first account', () => {
    for (const path of ['/admin', '/admin/login', '/admin/account']) {
      assert.equal(
        judged(soft(['/admin/create-first-user']), 'FULL', path).ok,
        false,
        path,
      )
    }
    for (const path of ['/admin/login', '/admin/create-first-user']) {
      assert.equal(judged(soft(['/admin/login']), 'FULL', path).ok, false, path)
    }
  })

  it('does not change how a server error or a closed route is judged', () => {
    const error = judged(soft(['/prihlaseni'], 500), 'FULL', '/ucet')
    assert.ok(error.ok)
    assert.equal(error.serverError, true)
    assert.equal(error.redirect, undefined)

    for (const mode of ['PRIVATE', 'INFORMATIONAL']) {
      for (const path of ACCOUNT_PAGES) {
        assert.equal(judged(soft(['/prihlaseni']), mode, path).ok, false)
        assert.equal(judged(byStatus(307, '/prihlaseni'), mode, path).ok, false)
      }
    }
  })

  it('does not help where the proxy must refuse', () => {
    for (const [policy, path, to] of [
      ['admin', '/admin', '/admin/login'],
      ['site', '/admin', '/admin/login'],
      ['site', '/ucet', '/prihlaseni'],
    ] as const) {
      for (const observed of [soft([to]), byStatus(307, to)]) {
        const result = verdict(observed, { mode: 'FULL', path, policy })
        assert.equal(result.ok, false, `${policy} ${path}`)
        assert.match(result.note, /REACHABLE/)
      }
    }
  })

  it('is expected only of the account pages that issue one', () => {
    const calls = readdirSync(APP_DIR, { recursive: true, encoding: 'utf8' })
      .map((file) => file.replaceAll('\\', '/'))
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('.test.'))
      .flatMap((file) =>
        [
          ...readFileSync(`${APP_DIR}/${file}`, 'utf8').matchAll(
            /^\s*(?:return\s+)?(?:permanentRedirect|redirect)\(([^)]*)\)/gm,
          ),
        ].map((match) => `${file} ${match[1]}`),
      )
      .sort()

    assert.deepEqual(calls, [
      "(frontend)/ucet/doklady/page.tsx '/prihlaseni'",
      "(frontend)/ucet/page.tsx '/prihlaseni'",
      "(frontend)/ucet/zabezpeceni/page.tsx '/prihlaseni'",
    ])

    // A destination is served wherever the page that points to it is.
    for (const mode of LAUNCH_MODES) {
      for (const path of [...ACCOUNT_PAGES, ...ADMIN_PAGES]) {
        const expected = appExpectation(mode, 'GET', path)
        if (expected.kind !== 'pass' || !expected.redirect) continue
        assert.equal(
          appExpectation(mode, 'GET', expected.redirect.to).kind,
          'pass',
          `${mode} ${path}`,
        )
      }
    }

    for (const path of ACCOUNT_PAGES) {
      assert.deepEqual(appExpectation('FULL', 'GET', path), {
        kind: 'pass',
        redirect: { to: '/prihlaseni', parameters: [] },
        redirectRequired: true,
      })
    }
    assert.deepEqual(
      EXPECTED_REDIRECTS.map((rule) => rule.to),
      ['/prihlaseni', '/admin/login'],
    )
  })
})

describe('a chain of framework redirects', () => {
  const sent = {
    mode: 'INFORMATIONAL',
    method: 'GET',
    kind: 'rsc',
    rawPath: '//cenik/',
    target: 'app',
    policy: 'none',
  } as const
  const canonical = (location: string) => answer(308, location)
  const rsc = (location: string) => answer(307, location, { seen: true })

  const walk = () => {
    const first = followUp(sent, canonical('/cenik/'), BASE)
    const second = followUp(sent, canonical('/cenik'), BASE, first)
    const third = followUp(sent, rsc('/cenik?_rsc'), BASE, second)

    return [first, second, third]
  }

  it('is followed to the page, keeping what was required of it', () => {
    assert.deepEqual(
      walk().map((step) => [step?.path, step?.hops, step?.expected.by]),
      [
        ['/cenik/', 1, 'app'],
        ['/cenik', 2, 'app'],
        ['/cenik?_rsc', 3, 'app'],
      ],
    )
  })

  it('stops after the longest chain the framework produces', () => {
    const third = walk()[2] as FollowUp

    assert.equal(third.hops, MAX_FRAMEWORK_REDIRECTS)
    assert.equal(
      followUp(sent, rsc('/cenik?_rsc=other'), BASE, third),
      null,
      'a second RSC redirect',
    )
    assert.equal(
      followUp(sent, canonical('/cenik'), BASE, {
        ...third,
        path: '/cenik/',
      }),
      null,
      'beyond the limit',
    )
  })

  it('does not follow an RSC redirect from an RSC redirect', () => {
    assert.equal(
      followUp(sent, rsc('/cenik?_rsc=other'), BASE, {
        path: '/cenik?_rsc',
        expected: { by: 'app', app: { kind: 'pass' } },
        hops: 1,
      }),
      null,
    )
  })

  it('does not let a later hop relax what an earlier one required', () => {
    const next = followUp(
      { ...sent, kind: 'plain', target: 'proxy', policy: 'admin' },
      canonical('/api/cron/sweep-lockouts'),
      BASE,
      {
        path: '/api/cron/sweep-lockouts/',
        expected: { by: 'app', app: { kind: 'pass' } },
        hops: 1,
      },
    )

    assert.equal(next?.expected.by, 'app')
  })
})

/* -------------------------------------------------------------------------- */
/* The script                                                                 */
/* -------------------------------------------------------------------------- */

const SCRIPT = fileURLToPath(
  new URL('../../scripts/verify-launch-gate.ts', import.meta.url),
)

describe('the verification script', () => {
  it('refuses to run the "site" policy without the build', () => {
    const run = spawnSync(
      process.execPath,
      [
        SCRIPT,
        ...['--base-url', 'http://127.0.0.1:9', '--mode', 'PRIVATE'],
        ...['--target', 'proxy', '--proxy-policy', 'site'],
      ],
      { encoding: 'utf8', timeout: 60_000 },
    )

    assert.equal(run.status, 2)
    assert.match(run.stderr, /--build-dir/)
  })

  it('refuses to run the "site" policy without knowing the deployed build', () => {
    const run = spawnSync(
      process.execPath,
      [
        SCRIPT,
        ...['--base-url', 'http://127.0.0.1:9', '--mode', 'PRIVATE'],
        ...['--target', 'proxy', '--proxy-policy', 'site'],
        ...['--build-dir', '.next'],
      ],
      { encoding: 'utf8', timeout: 60_000 },
    )

    assert.equal(run.status, 2)
    assert.match(run.stderr, /--expect-build-id/)
  })

  // The rules above, wired up: the script against a local stand-in server.
  describe('against a server', () => {
    let build: string

    const BUILD_ID = 'synthetic-build-id'

    /** What the script reads of a build of this source tree. */
    const writeBuild = (dir: string) => {
      mkdirSync(join(dir, 'static', BUILD_ID), { recursive: true })
      writeFileSync(join(dir, 'BUILD_ID'), BUILD_ID)
      writeFileSync(
        join(dir, 'static', BUILD_ID, '_buildManifest.js'),
        `self.__BUILD_MANIFEST="${dir.replaceAll('\\', '/')}"`,
      )
      writeFileSync(
        join(dir, 'app-path-routes-manifest.json'),
        JSON.stringify(
          Object.fromEntries(
            discoverAppRoutes(APP_DIR).map(({ file, template }) => [
              file,
              template,
            ]),
          ),
        ),
      )
      writeFileSync(
        join(dir, 'images-manifest.json'),
        JSON.stringify({ images: { imageSizes: [32], qualities: [75] } }),
      )
    }

    before(() => {
      build = mkdtempSync(join(tmpdir(), 'launch-gate-build-'))
      mkdirSync(join(build, 'static', 'media'), { recursive: true })
      writeFileSync(join(build, 'static', 'media', 'pixel.png'), '')
      writeBuild(build)
    })

    after(() => rmSync(build, { recursive: true, force: true }))

    const verify = async (listener: RequestListener, args: string[]) => {
      const server = createServer(listener)
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      const { port } = server.address() as AddressInfo

      try {
        // Not synchronous: the server answers from this process.
        return await new Promise<{ status: unknown; output: string }>(
          (resolve) => {
            execFile(
              process.execPath,
              [SCRIPT, '--base-url', `http://127.0.0.1:${port}`, ...args],
              { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
              (error, stdout, stderr) =>
                resolve({
                  status: error === null ? 0 : error.code,
                  output: `${stdout}${stderr}`,
                }),
            )
          },
        )
      } finally {
        server.closeAllConnections()
        server.close()
      }
    }

    const SEEN = { 'x-launch-gate-seen': '1' }
    const HEALTHY = JSON.stringify({ status: 'ok', database: 'up' })

    /** A proxy refusing all but the health check, and what it lets through. */
    const restricted =
      (image?: { status: number; headers?: typeof SEEN }): RequestListener =>
      (request, response) => {
        if (request.url === '/healthz') {
          if (request.method === 'GET' || request.method === 'HEAD') {
            response.writeHead(200, SEEN).end(HEALTHY)
          } else {
            response
              .writeHead(405, { ...SEEN, 'x-launch-gate': 'method' })
              .end()
          }
        } else if (image && request.url?.startsWith('/_next/image?')) {
          response.writeHead(image.status, image.headers).end()
        } else {
          response.writeHead(403).end()
        }
      }

    const SITE = ['--mode', 'PRIVATE', '--target', 'proxy']

    const verifySite = (listener: RequestListener) =>
      verify(listener, [
        ...SITE,
        ...['--proxy-policy', 'site', '--build-dir', build],
        ...['--expect-build-id', BUILD_ID],
      ])

    it('passes a "site" proxy that refuses the image optimiser too', async () => {
      const run = await verifySite(restricted())

      assert.equal(run.status, 0, run.output)
      assert.match(
        run.output,
        /ok +GET +plain +\/_next\/image\?url=%2F_next%2Fstatic%2Fmedia%2Fpixel\.png&w=32&q=75 .*\[image optimiser\]/,
      )
    })

    it('fails a "site" proxy that lets the image optimiser through', async () => {
      for (const image of [
        { status: 200, headers: SEEN },
        // With the marker lost on the way.
        { status: 200 },
        { status: 400 },
        { status: 404 },
      ]) {
        const run = await verifySite(restricted(image))

        assert.equal(run.status, 1, run.output)
        // GET, HEAD and OPTIONS of that one request, and nothing else.
        assert.match(run.output, /, 3 mismatches,/, run.output)
      }
    })

    it('refuses a build without an image manifest', async () => {
      const incomplete = mkdtempSync(join(tmpdir(), 'launch-gate-build-'))

      try {
        writeBuild(incomplete)
        rmSync(join(incomplete, 'images-manifest.json'))

        const run = await verify(restricted(), [
          ...SITE,
          ...['--proxy-policy', 'site', '--build-dir', incomplete],
          ...['--expect-build-id', BUILD_ID],
        ])

        assert.equal(run.status, 2, run.output)
        assert.match(run.output, /no image manifest/)
      } finally {
        rmSync(incomplete, { recursive: true, force: true })
      }
    })

    /**
     * Answers as the gate decides, behind the framework's own canonical-path
     * and RSC redirects, with one answer replaced if asked.
     */
    const application =
      (replaced?: {
        path: string
        status: number
        headers?: Record<string, string>
        body?: string
      }): RequestListener =>
      (request, response) => {
        const method = request.method ?? 'GET'
        const pathname = normalisedPath(request.url ?? '/')
        const headers = {
          ...SEEN,
          'cache-control': REST_OK,
          'content-type': 'text/html; charset=utf-8',
        }

        if (request.url?.startsWith('/_next/static/')) {
          const file = join(
            build,
            decodeURIComponent(request.url.slice('/_next/'.length)),
          )
          // As the framework serves them: without the gate marker.
          if (existsSync(file)) response.writeHead(200).end(readFileSync(file))
          else response.writeHead(404).end()
          return
        }

        if (method === 'GET' && pathname === replaced?.path) {
          response.writeHead(replaced.status, {
            ...headers,
            ...replaced.headers,
          })
          response.end(replaced.body)
          return
        }

        const url = request.url ?? '/'
        const canonical = canonicalPath(url)

        // Sent before the gate: no marker.
        if (canonical !== null) {
          const query = url.includes('?') ? url.slice(url.indexOf('?')) : ''
          response.writeHead(308, { location: `${canonical}${query}` }).end()
          return
        }

        const expected = appExpectation('FULL', method, pathname)

        if (
          request.headers.rsc === '1' &&
          expected.kind !== 'refused' &&
          !url.includes('_rsc')
        ) {
          const separator = url.includes('?') ? '&' : '?'
          response.writeHead(307, {
            ...SEEN,
            location: `${pathname}${separator}_rsc`,
          })
          response.end()
          return
        }

        if (expected.kind === 'health') {
          response.writeHead(200, headers).end(HEALTHY)
          return
        }

        if (expected.kind !== 'pass') {
          response.writeHead(expected.status, {
            ...headers,
            ...(expected.kind === 'refused'
              ? { 'x-launch-gate': expected.reason }
              : {}),
          })
          response.end()
          return
        }

        response.writeHead(200, headers)
        response.end(
          expected.redirect &&
            `<meta http-equiv="refresh" content="1;url=${expected.redirect.to}"/>`,
        )
      }

    const verifyApplication = (
      listener: RequestListener,
      args: readonly string[] = [],
    ) => verify(listener, ['--mode', 'FULL', ...args])

    it('fails an unhealthy application, and cannot be told to tolerate it', async () => {
      for (const health of [
        { status: 503, body: '{"status":"degraded","database":"down"}' },
        { status: 500 },
        { status: 404, body: HEALTHY },
        { status: 200, body: '{"status":"degraded","database":"down"}' },
        { status: 200, body: '<html>ok</html>' },
      ]) {
        const run = await verifyApplication(
          application({ path: '/healthz', ...health }),
          ['--tolerate-permitted-5xx'],
        )

        assert.equal(run.status, 1, run.output)
        assert.match(run.output, /^MISMATCH GET +plain +\/healthz .*UNHEALTHY/m)
      }
    })

    it('fails a fixed page or document that does not answer 200', async () => {
      for (const path of ['/cenik', '/prihlaseni', '/sitemap.xml']) {
        for (const status of [400, 401, 403, 404, 410, 204]) {
          const run = await verifyApplication(application({ path, status }), [
            '--tolerate-permitted-5xx',
          ])

          assert.equal(run.status, 1, `${path} ${status}`)
          assert.match(
            run.output,
            new RegExp(`^MISMATCH GET +plain +${path} .*does not work`, 'm'),
          )
        }
      }
    })

    it('fails an account or admin page shown to an anonymous visitor', async () => {
      for (const path of ['/ucet', '/ucet/doklady', '/admin']) {
        for (const status of [200, 404]) {
          const run = await verifyApplication(application({ path, status }))

          assert.equal(run.status, 1, run.output)
          assert.match(
            run.output,
            new RegExp(
              `^MISMATCH GET +plain +${path} .*to an anonymous visitor instead of redirecting`,
              'm',
            ),
          )
        }
      }
    })

    it('fails a page whose links it could not read', async () => {
      const run = await verifyApplication(
        application({
          path: '/cenik',
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
        ['--check-links'],
      )

      assert.equal(run.status, 1, run.output)
      assert.match(run.output, /, 1 not readable, /)
    })

    it('passes the build the deployment serves', async () => {
      const run = await verifyApplication(application(), [
        ...['--build-dir', build, '--expect-build-id', BUILD_ID],
      ])

      assert.equal(run.status, 0, run.output)
      assert.match(
        run.output,
        /^Build synthetic-build-id: the deployment serves this build \(\d+ files compared\)$/m,
      )
    })

    it('fails any other build', async () => {
      const other = mkdtempSync(join(tmpdir(), 'launch-gate-build-'))

      try {
        // The same id, with other contents.
        writeBuild(other)
        const contents = await verifyApplication(application(), [
          ...['--build-dir', other],
        ])
        assert.equal(contents.status, 1, contents.output)
        assert.match(contents.output, /^WRONG BUILD: the deployment does not/m)

        // Another id, which the deployment has no files for.
        renameSync(
          join(other, 'static', BUILD_ID),
          join(other, 'static', 'stale-build-id'),
        )
        writeFileSync(join(other, 'BUILD_ID'), 'stale-build-id')
        const id = await verifyApplication(application(), [
          ...['--build-dir', other],
        ])
        assert.equal(id.status, 1, id.output)
        assert.match(id.output, /stale-build-id\/_buildManifest\.js \(404\)/)

        // Not the one that was announced, wherever it is run from.
        for (const args of [
          ['--mode', 'FULL'],
          [...SITE, '--proxy-policy', 'site'],
        ]) {
          const run = await verify(
            args.includes('site') ? restricted() : application(),
            [...args, ...['--build-dir', other, '--expect-build-id', BUILD_ID]],
          )
          assert.equal(run.status, 1, run.output)
          assert.match(run.output, /^WRONG BUILD: expected synthetic-build-id/m)
        }
      } finally {
        rmSync(other, { recursive: true, force: true })
      }
    })

    it('fails a build made from another source tree', async () => {
      const other = mkdtempSync(join(tmpdir(), 'launch-gate-build-'))

      try {
        writeBuild(other)
        writeFileSync(
          join(other, 'app-path-routes-manifest.json'),
          JSON.stringify({ 'page.tsx': '/', 'x/page.tsx': '/removed' }),
        )
        const run = await verifyApplication(application(), [
          ...['--build-dir', other],
        ])

        assert.equal(run.status, 1, run.output)
        assert.match(run.output, /^ {2}UNKNOWN \/removed$/m)
        assert.match(run.output, /^ {2}MISSING \/nahled\/homepage /m)
      } finally {
        rmSync(other, { recursive: true, force: true })
      }
    })

    it('refuses a build without an id', async () => {
      const other = mkdtempSync(join(tmpdir(), 'launch-gate-build-'))

      try {
        writeBuild(other)
        rmSync(join(other, 'BUILD_ID'))
        const run = await verifyApplication(application(), [
          ...['--build-dir', other],
        ])
        assert.equal(run.status, 2, run.output)
        assert.match(run.output, /no build id/)
      } finally {
        rmSync(other, { recursive: true, force: true })
      }
    })

    it('reports expected redirects apart from what it verified', async () => {
      const run = await verifyApplication(application())

      assert.equal(run.status, 0, run.output)
      assert.match(run.output, /REDIRECT +GET +plain +\/ucet /)
      assert.match(
        run.output,
        /Expected redirects \(\d+ probes\); NOT evidence/,
      )
      assert.match(run.output, /^ {2}\/ucet -> \/prihlaseni$/m)
      assert.match(run.output, /^ {2}\/admin -> \/admin\/login$/m)
      // A canonical-path redirect, then an RSC one, then the answer.
      assert.match(
        run.output,
        /^REDIRECT +GET +rsc +\/ucet\/doklady\/1\/%2e%2e +308 -> \/ucet\/doklady, then 307 -> \/ucet\/doklady\?_rsc, then expected redirect/m,
      )
      // Each destination has probes of its own.
      assert.match(run.output, /^ok +GET +plain +\/prihlaseni /m)
      assert.match(run.output, /^ok +GET +plain +\/admin\/login /m)

      const [, probes, ok, redirects] =
        /Summary: (\d+) probes, (\d+) as expected, 0 mismatches, 0 permitted-but-5xx, (\d+) expected redirects/.exec(
          run.output,
        ) ?? []
      assert.ok(Number(redirects) > 0, run.output)
      assert.equal(Number(ok) + Number(redirects), Number(probes))
    })

    it('fails any other redirect on a passed route', async () => {
      const refresh = '<meta http-equiv="refresh" content="1;url=/historie"/>'

      for (const replaced of [
        { path: '/cenik', status: 307, headers: { location: '/historie' } },
        { path: '/cenik', status: 200, body: refresh },
        {
          path: '/cenik',
          status: 200,
          body: '<script>"NEXT_REDIRECT;replace;/historie;307;"</script>',
        },
        {
          path: '/cenik',
          status: 200,
          headers: { refresh: '0; url=/historie' },
        },
        { path: '/ucet', status: 200, body: refresh },
      ]) {
        const run = await verifyApplication(application(replaced))

        assert.equal(run.status, 1, run.output)
        assert.match(
          run.output,
          new RegExp(
            `^MISMATCH +GET +plain +${replaced.path} .*unexpected redirect`,
            'm',
          ),
        )
      }
    })
  })
})
