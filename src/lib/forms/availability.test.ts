/**
 * Both public forms are closed, on the server and on the page.
 *
 * The server actions are the real ones. They cannot be imported as they are
 * (they pull in Next, Payload and a validated environment), so a module hook
 * replaces exactly those imports with stubs that record every use. Nothing
 * here can reach a network: the stubs do no work and `fetch` is replaced too.
 *
 * Each action is loaded twice: as shipped, and once more with the switch
 * forced on. The second load is the control — it proves the recorder would
 * have seen a provider call, so "nothing was recorded" means something.
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'

import { type PublicForm, isPublicFormEnabled } from './availability.ts'
import type { FormState } from './state.ts'

/* -------------------------------------------------------------------------- */
/* Recorder and stubs                                                         */
/* -------------------------------------------------------------------------- */

const calls: string[] = []
const recorder = globalThis as unknown as Record<string, unknown>

recorder.__formCall = (name: string): void => {
  calls.push(name)
}

const realFetch = globalThis.fetch

globalThis.fetch = (async () => {
  calls.push('fetch')
  throw new Error('network is closed in this test')
}) as typeof fetch

const rec = (name: string): string => `globalThis.__formCall('${name}');`

/** Import specifier in the action → replacement module source. */
const STUBS: Readonly<Record<string, string>> = {
  'next/headers': `export const headers = async () => { ${rec('headers')} return new Headers() }`,
  // Local text lookup, not a side effect: returns the key, records nothing.
  'next-intl/server': `export const getTranslations = async () => (key) => key`,
  payload: `export const getPayload = async () => { ${rec('database')} return {
    create: async () => { ${rec('database.create')} return { id: 1 } },
    update: async () => { ${rec('database.update')} return {} },
  } }`,
  '../../payload.config.ts': `export default {}`,
  '../env.ts': `export const isProduction = true
    export const env = new Proxy({}, { get: (_, key) => { globalThis.__formCall('env.' + String(key)); return 'synthetic' } })`,
  '../auth/client-identity.ts': `export const truncateIpAddress = () => null`,
  '../auth/email.ts': `export const sendEmail = async () => { ${rec('resend')} }`,
  '../content/loaders.ts': `export const loadSiteSettings = async () => { ${rec('settings')} return { contactEmail: 'a@example.com', notificationEmail: 'a@example.com' } }`,
  './consent.ts': `export const MARKETING_CONSENT_VERSION = 'v'
    export const marketingConsentText = () => 'text'`,
  './ecomail.ts': `export const subscribeToEcomail = async () => { ${rec('ecomail')} return { ok: true, alreadySubscribed: false } }`,
  './email-templates.ts': `export const contactNotificationTemplate = () => ({})`,
  './logging.ts': `const log = () => {}
    export const emailHandle = () => 'handle'
    export const formLog = { info: log, warn: log, error: log }`,
  './rate-limit.ts': `export const enforceFormRateLimit = async () => { ${rec('upstash')} return { allowed: true } }`,
  './turnstile.ts': `export const verifyTurnstileToken = async () => { ${rec('turnstile')} return { outcome: 'passed' } }
    export const turnstileAllows = () => ({ allowed: true, degraded: false })`,
}

const FORCED_ON = '?forced-on'

/** Loads the real `operator.ts` with its data made unusable. */
const BROKEN_OPERATOR = '?broken-operator'

const breakOperator = (source: string): string =>
  source
    .replace(
      /(export const OPERATOR_DETAILS_CONFIRMED[^=]*=) *(true|false)/,
      '$1 false',
    )
    .replace(/^( {2}ico:).*$/m, "$1 '',")
    .replace(/^( {2}email:).*$/m, "$1 '',")

const asModule = (source: string): string =>
  `data:text/javascript,${encodeURIComponent(source)}`

const hooks = registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? ''
    const fromAction = /\/forms\/(contact|newsletter)\.ts(\?|$)/.test(parent)

    if (fromAction && specifier in STUBS) {
      return {
        url: asModule(STUBS[specifier] ?? ''),
        shortCircuit: true,
      }
    }

    if (
      fromAction &&
      parent.endsWith(FORCED_ON) &&
      specifier === './availability.ts'
    ) {
      return {
        url: asModule('export const isPublicFormEnabled = () => true'),
        shortCircuit: true,
      }
    }

    const resolved = next(specifier, context)

    // Carry the marker down to operator.ts through whatever imports it.
    return parent.endsWith(BROKEN_OPERATOR) && specifier.startsWith('.')
      ? { ...resolved, url: `${resolved.url}${BROKEN_OPERATOR}` }
      : resolved
  },
  load(url, context, next) {
    const loaded = next(url, context)

    return url.endsWith(`/legal/operator.ts${BROKEN_OPERATOR}`)
      ? { ...loaded, source: breakOperator(String(loaded.source)) }
      : loaded
  },
})

after(() => {
  hooks.deregister()
  globalThis.fetch = realFetch
})

beforeEach(() => {
  calls.length = 0
})

type Action = (
  previous: unknown,
  formData: FormData,
) => Promise<FormState<string>>

const ACTIONS: Readonly<
  Record<
    PublicForm,
    { file: string; exportName: string; provider: string; refusal: string }
  >
> = {
  contact: {
    file: './contact.ts',
    exportName: 'submitContactForm',
    provider: 'resend',
    refusal: 'body',
  },
  newsletter: {
    file: './newsletter.ts',
    exportName: 'submitNewsletterForm',
    provider: 'ecomail',
    refusal: 'failure',
  },
}

const FORMS = Object.keys(ACTIONS) as PublicForm[]

const loadAction = async (form: PublicForm, query = ''): Promise<Action> => {
  const { file, exportName } = ACTIONS[form]
  const loaded = (await import(`${file}${query}`)) as Record<string, Action>
  const action = loaded[exportName]

  assert.ok(action, `${file} does not export ${exportName}`)

  return action
}

const formData = (fields: Record<string, string>): FormData => {
  const data = new FormData()

  for (const [name, value] of Object.entries(fields)) data.set(name, value)

  return data
}

/** Synthetic, and valid for both forms. */
const VALID = {
  name: 'Jan Testovací',
  email: 'jan@example.com',
  subject: 'Dotaz',
  message: 'Dobrý den, tohle je zkušební zpráva.',
  consent: 'on',
  'cf-turnstile-response': 'synthetic-token',
}

/* -------------------------------------------------------------------------- */
/* The switch                                                                 */
/* -------------------------------------------------------------------------- */

describe('the public form switch', () => {
  it('is off for both forms', () => {
    assert.equal(isPublicFormEnabled('contact'), false)
    assert.equal(isPublicFormEnabled('newsletter'), false)
  })

  it('opens a form only for the exact value true', () => {
    for (const value of [undefined, null, false, 0, 1, 'true', 'TRUE', {}]) {
      assert.equal(isPublicFormEnabled('contact', { contact: value }), false)
    }

    assert.equal(isPublicFormEnabled('contact', {}), false)
    assert.equal(
      isPublicFormEnabled('contact', Object.create({ contact: true })),
      false,
    )
    assert.equal(isPublicFormEnabled('contact', { newsletter: true }), false)
    assert.equal(isPublicFormEnabled('contact', { contact: true }), true)
  })

  it('cannot be opened by an environment variable', () => {
    const source = readFileSync(
      new URL('./availability.ts', import.meta.url),
      'utf8',
    )

    assert.doesNotMatch(source, /process\.env|^import /m)
  })
})

/* -------------------------------------------------------------------------- */
/* The server actions                                                         */
/* -------------------------------------------------------------------------- */

describe('direct submissions to a closed form', () => {
  const submissions: readonly [string, unknown][] = [
    ['a valid submission', formData(VALID)],
    ['an empty submission', new FormData()],
    ['a filled honeypot', formData({ ...VALID, website: 'x', url: 'x' })],
    ['an unparsable body', null],
  ]

  for (const form of FORMS) {
    for (const [name, data] of submissions) {
      it(`${form}: ${name} is refused and nothing is touched`, async () => {
        const action = await loadAction(form)
        const state = await action(null, data as FormData)

        assert.equal(state.status, 'error')
        assert.equal(state.message, ACTIONS[form].refusal)
        // No provider, no database, no header or settings read, no secret.
        assert.deepEqual(calls, [])
      })
    }

    it(`${form}: the recorder sees the provider when the switch is on`, async () => {
      const action = await loadAction(form, FORCED_ON)
      const state = await action(null, formData(VALID))

      assert.equal(state.status, 'success')

      for (const expected of [
        'upstash',
        'turnstile',
        'database.create',
        ACTIONS[form].provider,
      ]) {
        assert.ok(calls.includes(expected), `${expected} was not recorded`)
      }
    })
  }

  describe('while the operator identity is incomplete, in production', () => {
    const previous = process.env.NODE_ENV
    const setNodeEnv = (value: string | undefined): void => {
      if (value === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV')
      else Reflect.set(process.env, 'NODE_ENV', value)
    }

    before(() => setNodeEnv('production'))
    after(() => setNodeEnv(previous))

    it('the identity really is refused, or these tests prove nothing', async () => {
      const file = '../legal/operator-display.ts'
      const { operatorForDisplay } = (await import(
        `${file}${BROKEN_OPERATOR}`
      )) as { operatorForDisplay: () => unknown }

      assert.throws(operatorForDisplay, /Operator identity is not configured/)
    })

    for (const form of FORMS) {
      it(`${form}: still refused, and nothing is touched`, async () => {
        const action = await loadAction(form, BROKEN_OPERATOR)
        const state = await action(null, formData(VALID))

        assert.equal(state.status, 'error')
        assert.equal(state.message, ACTIONS[form].refusal)
        assert.deepEqual(calls, [])
      })
    }
  })

  it('every server action in this folder asks the switch', () => {
    const folder = path.join(process.cwd(), 'src', 'lib', 'forms')
    const actionFiles = readdirSync(folder).filter((file) =>
      /^\s*['"]use server['"]/.test(
        readFileSync(path.join(folder, file), 'utf8'),
      ),
    )

    assert.deepEqual(actionFiles.sort(), ['contact.ts', 'newsletter.ts'])

    for (const file of actionFiles) {
      const source = readFileSync(path.join(folder, file), 'utf8')
      const actions = source.match(/^export (const|async function)/gm) ?? []

      assert.equal(actions.length, 1, `${file} exports more than one action`)
      assert.match(source, /if \(!isPublicFormEnabled\(/)
    }
  })
})

/* -------------------------------------------------------------------------- */
/* The pages                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Source-level, like the launch gate's link guard: components cannot be
 * rendered under Node's type stripping. The rendered pages were checked on a
 * production build.
 */
describe('the pages', () => {
  const SRC = path.join(process.cwd(), 'src')

  const tsxFiles = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.tsx'))
    .map((file) => file.replaceAll('\\', '/'))

  const read = (file: string): string =>
    readFileSync(path.join(SRC, file), 'utf8')

  it('render a form, or a link to one, only behind the switch', () => {
    const guarded: readonly [RegExp, RegExp, string[]][] = [
      [
        /<NewsletterForm /,
        /isPublicFormEnabled\('newsletter'\) \?[\s\S]*<NewsletterForm/,
        ['app/(frontend)/page.tsx'],
      ],
      [
        /<ContactForm /,
        /formOpen = isPublicFormEnabled\('contact'\)[\s\S]*formOpen \?[\s\S]*<ContactForm/,
        ['app/(frontend)/kontakt/page.tsx'],
      ],
      [
        /#novinky/,
        /isPublicFormEnabled\('newsletter'\) \?[\s\S]*#novinky/,
        ['components/layout/Footer.tsx'],
      ],
    ]

    for (const [use, guard, expectedFiles] of guarded) {
      const files = tsxFiles.filter((file) => use.test(read(file)))

      assert.deepEqual(files, expectedFiles, String(use))

      for (const file of files) assert.match(read(file), guard, file)
    }
  })

  it('show the operator address, as a link, on the contact page', () => {
    const source = read('app/(frontend)/kontakt/page.tsx')

    assert.match(source, /href=\{`mailto:\$\{operator\.operator\.email\}`\}/)
    assert.match(source, /<Card>\{emailLink\}<\/Card>/)
  })

  it('never print the editable settings address', () => {
    for (const file of tsxFiles) {
      assert.doesNotMatch(read(file), /settings\.contactEmail/, file)
    }
  })
})
