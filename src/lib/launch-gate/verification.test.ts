import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { before, describe, it } from 'node:test'

import { LAUNCH_MODES } from './modes.ts'
import { discoverAppRoutes } from './route-inventory.ts'
import { HTTP_METHODS } from './routes.ts'
import { PLACEHOLDER_ENV } from './test-fixtures.ts'
import {
  assetProbePaths,
  canonicalPath,
  cronRejectionStatus,
  expectationFor,
  followUp,
  isRestPath,
  judge,
  normalisedPath,
  probeCategory,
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
})

const proxy = (status: number): Observation => ({
  status,
  gate: null,
  seen: false,
  cacheControl: null,
})

const REST_OK = 'private, no-store'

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
      verdict(app(200), { mode: 'PRIVATE', path: '/healthz' }).ok,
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
      verdict(app(200), {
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
/* Cron routes                                                                */
/* -------------------------------------------------------------------------- */

const APP_DIR = fileURLToPath(new URL('../../app', import.meta.url))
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
) => ({ status, location, seen, gate, cacheControl: null })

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

describe('the verification script', () => {
  it('refuses to run the "site" policy without the build', () => {
    const run = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL('../../scripts/verify-launch-gate.ts', import.meta.url),
        ),
        ...['--base-url', 'http://127.0.0.1:9', '--mode', 'PRIVATE'],
        ...['--target', 'proxy', '--proxy-policy', 'site'],
      ],
      { encoding: 'utf8', timeout: 60_000 },
    )

    assert.equal(run.status, 2)
    assert.match(run.stderr, /--build-dir/)
  })
})
