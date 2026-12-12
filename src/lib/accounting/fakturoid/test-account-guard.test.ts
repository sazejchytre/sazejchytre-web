/**
 * The safeguard in front of `pnpm test:fakturoid`, without a network.
 *
 * Every Fakturoid response here comes from the in-memory stub through
 * `fetchImpl`, and every file is handed over through `readFile`, so nothing is
 * read from disk and nothing leaves the process. All values are synthetic.
 *
 * T6-1 to T6-12 are the acceptance tests of the safeguard; T6-13 to T6-15
 * cover L2a, the owner's confirmation outside the repository.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { FAKTUROID_BASE_URL } from './config.ts'
import { createFakturoidStub, type StubOptions } from './stub-server.ts'
import {
  CREDENTIALS_FILE_NAME,
  type EnvironmentSource,
  type ParseEnv,
  type PreparedLiveRun,
  REPOSITORY_ROOT,
  type Refusal,
  TEST_ACCOUNT_MARKER,
  checkAccountIdentity,
  checkOwnerConfirmation,
  gateLiveRun,
  normalizeAccountName,
  ownerConfirmationPath,
  prepareLiveFakturoidRun,
  readFileIfPresent,
  readTestCredentials,
} from './test-account-guard.ts'

/* -------------------------------------------------------------------------- */
/* Synthetic fixtures                                                          */
/* -------------------------------------------------------------------------- */

const CLIENT_ID = 'synthetic-client-id-7f3a9c'
const CLIENT_SECRET = 'synthetic-client-secret-91bd4e'
const TEST_SLUG = 'synthetic-test-account'
const OTHER_SLUG = 'synthetic-other-account'
const LIVE_SLUG = 'synthetic-live-account'
const USER_AGENT = 'sazejchytre.cz-test (test@example.com)'

const ROOT = path.resolve(path.sep, 'sc034-synthetic')
const REPO = path.join(ROOT, 'repo')
const HOME = path.join(ROOT, 'home')
const CREDENTIALS_PATH = path.join(REPO, CREDENTIALS_FILE_NAME)
const CONFIRMATION_PATH = ownerConfirmationPath(HOME)

/** No file system: a path is its own real path. */
const sameRealpath = (filePath: string): string => path.resolve(filePath)

const dotenv = (values: Record<string, string>): string =>
  Object.entries(values)
    .map(([key, value]) => `${key}="${value}"`)
    .join('\n') + '\n'

const credentialsFile = (
  overrides: Record<string, string | null> = {},
): string => {
  const values: Record<string, string | null> = {
    FAKTUROID_CLIENT_ID: CLIENT_ID,
    FAKTUROID_CLIENT_SECRET: CLIENT_SECRET,
    FAKTUROID_SLUG: TEST_SLUG,
    FAKTUROID_USER_AGENT: USER_AGENT,
    FAKTUROID_TEST_ACCOUNT_SLUG: TEST_SLUG,
    ...overrides,
  }

  return dotenv(
    Object.fromEntries(
      Object.entries(values).filter(
        (entry): entry is [string, string] => entry[1] !== null,
      ),
    ),
  )
}

const confirmationFile = (slug: string = TEST_SLUG): string =>
  `FAKTUROID_TEST_ACCOUNT_SLUG=${slug}\n`

type Scenario = {
  /** `null` = the file does not exist. Omitted = a valid file. */
  credentials?: string | null
  confirmation?: string | null
  confirmationPath?: string
  processEnv?: EnvironmentSource
  stub?: StubOptions
  parseEnv?: ParseEnv | undefined
  realpath?: (filePath: string) => string
}

const MARKED: StubOptions = { accountName: 'Testovací účet' }

const runScenario = async (scenario: Scenario = {}) => {
  const stub = createFakturoidStub({ slug: TEST_SLUG }, scenario.stub ?? MARKED)
  const confirmationPath = scenario.confirmationPath ?? CONFIRMATION_PATH
  const files = new Map<string, string>()
  const credentials =
    scenario.credentials === undefined
      ? credentialsFile()
      : scenario.credentials
  const confirmation =
    scenario.confirmation === undefined
      ? confirmationFile()
      : scenario.confirmation

  if (credentials !== null) files.set(CREDENTIALS_PATH, credentials)
  if (confirmation !== null) files.set(confirmationPath, confirmation)

  const reads: string[] = []
  const result = await prepareLiveFakturoidRun({
    processEnv: scenario.processEnv ?? {},
    readFile: (filePath) => {
      reads.push(filePath)

      return files.get(filePath)
    },
    fetchImpl: stub.fetchImpl,
    repositoryRoot: REPO,
    credentialsPath: CREDENTIALS_PATH,
    confirmationPath,
    realpath: scenario.realpath ?? sameRealpath,
    ...('parseEnv' in scenario ? { parseEnv: scenario.parseEnv } : {}),
  })

  return { result, stub, reads }
}

const refused = (result: PreparedLiveRun | Refusal): string[] => {
  assert.equal(result.ok, false, 'expected a refusal')

  return result.ok ? [] : result.reasons
}

const accepted = (result: PreparedLiveRun | Refusal): PreparedLiveRun => {
  assert.equal(
    result.ok,
    true,
    `expected acceptance, got: ${result.ok ? '' : result.reasons.join(' | ')}`,
  )

  if (!result.ok) throw new Error('unreachable')

  return result
}

/** Requests that could create or change anything: every write except the token. */
const writes = (stub: ReturnType<typeof createFakturoidStub>): string[] =>
  stub.calls
    .filter(
      (call) =>
        call.method !== 'GET' &&
        !new URL(call.url).pathname.endsWith('/oauth/token'),
    )
    .map((call) => `${call.method} ${new URL(call.url).pathname}`)

const assertNothingCreated = (stub: ReturnType<typeof createFakturoidStub>) => {
  assert.deepEqual(writes(stub), [], 'no POST or PATCH beyond the token')
  assert.equal(stub.invoices().length, 0, 'no document exists')
  assert.equal(stub.subjects().length, 0, 'no subject exists')
}

const hasLayer = (reasons: string[], layer: string): boolean =>
  reasons.some((reason) => reason.startsWith(`${layer}:`))

const identity = (name: string | null | undefined) =>
  checkAccountIdentity({ name, vat_mode: 'non_vat_payer', currency: 'CZK' })

/* -------------------------------------------------------------------------- */
/* T6-1 to T6-12                                                               */
/* -------------------------------------------------------------------------- */

describe('Fakturoid test-account safeguard', () => {
  it('T6-1: accepts the test account only when every layer agrees, the owner confirmation included', async () => {
    const { result, stub } = await runScenario()
    const ready = accepted(result)

    assert.equal(ready.config.clientId, CLIENT_ID)
    assert.equal(ready.config.clientSecret, CLIENT_SECRET)
    assert.equal(ready.config.slug, TEST_SLUG)
    assert.equal(ready.account.slug, TEST_SLUG)
    assert.equal(ready.account.normalizedName, 'TESTOVACI UCET')
    assert.equal(ready.account.vatMode, 'non_vat_payer')
    assert.equal(ready.account.currency, 'CZK')

    // One token request and one read. Nothing else.
    assert.deepEqual(
      stub.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`),
      [
        'POST /api/v3/oauth/token',
        `GET /api/v3/accounts/${TEST_SLUG}/account.json`,
      ],
    )
    assertNothingCreated(stub)
  })

  it('T6-1: the same account without the owner confirmation is refused', async () => {
    const { result, stub } = await runScenario({ confirmation: null })

    assert.ok(hasLayer(refused(result), 'L2a'))
    assert.equal(stub.calls.length, 0)
  })

  it('T6-2: a missing credentials file is refused before any request', async () => {
    const { result, stub, reads } = await runScenario({ credentials: null })
    const reasons = refused(result)

    assert.ok(hasLayer(reasons, 'L1'))
    assert.match(reasons.join('\n'), /\.env\.fakturoid-test was not found/)
    assert.equal(stub.calls.length, 0)
    assert.equal(stub.tokenRequests(), 0)
    assert.deepEqual(reads, [CREDENTIALS_PATH])
  })

  it('T6-3: valid credentials in the process environment (.env) are not used', async () => {
    const processEnv: EnvironmentSource = {
      ACCOUNTING_PROVIDER: 'FAKE',
      FAKTUROID_CLIENT_ID: 'synthetic-env-client-id',
      FAKTUROID_CLIENT_SECRET: 'synthetic-env-client-secret',
      FAKTUROID_SLUG: TEST_SLUG,
      FAKTUROID_TEST_ACCOUNT_SLUG: TEST_SLUG,
      FAKTUROID_USER_AGENT: USER_AGENT,
    }

    const missing = await runScenario({ credentials: null, processEnv })

    assert.ok(hasLayer(refused(missing.result), 'L1'))
    assert.equal(missing.stub.calls.length, 0)

    // With the file present, the file wins, every value of it.
    const present = await runScenario({
      processEnv: {
        ...processEnv,
        FAKTUROID_BASE_URL: 'https://synthetic.invalid/api/v3',
      },
    })
    const ready = accepted(present.result)

    assert.equal(ready.config.clientId, CLIENT_ID)
    assert.equal(ready.config.clientSecret, CLIENT_SECRET)
    assert.equal(ready.config.baseUrl, FAKTUROID_BASE_URL)
    assert.ok(
      present.stub.calls.every((call) =>
        call.url.startsWith('https://app.fakturoid.cz/'),
      ),
    )
  })

  it('T6-4: a file without FAKTUROID_TEST_ACCOUNT_SLUG, or with a different one, is refused', async () => {
    for (const credentials of [
      credentialsFile({ FAKTUROID_TEST_ACCOUNT_SLUG: null }),
      credentialsFile({ FAKTUROID_TEST_ACCOUNT_SLUG: '' }),
      credentialsFile({ FAKTUROID_TEST_ACCOUNT_SLUG: OTHER_SLUG }),
      credentialsFile({ FAKTUROID_SLUG: OTHER_SLUG }),
    ]) {
      const { result, stub } = await runScenario({ credentials })

      assert.ok(hasLayer(refused(result), 'L2'))
      assert.equal(stub.calls.length, 0)
    }
  })

  it('T6-5: the account this environment issues real documents into is refused', async () => {
    for (const appSlug of [
      TEST_SLUG,
      TEST_SLUG.toUpperCase(),
      ` ${TEST_SLUG} `,
    ]) {
      const { result, stub } = await runScenario({
        processEnv: {
          ACCOUNTING_PROVIDER: 'FAKTUROID',
          FAKTUROID_SLUG: appSlug,
        },
      })

      assert.ok(hasLayer(refused(result), 'L2'))
      assert.equal(stub.calls.length, 0)
    }

    // A real-provider environment pointing at a DIFFERENT account is no
    // obstacle by itself; the other layers still decide.
    const other = await runScenario({
      processEnv: {
        ACCOUNTING_PROVIDER: 'FAKTUROID',
        FAKTUROID_SLUG: LIVE_SLUG,
      },
    })

    accepted(other.result)
  })

  it('T6-6: without util.parseEnv nothing is parsed and nothing is requested', async () => {
    const { result, stub } = await runScenario({ parseEnv: undefined })
    const reasons = refused(result)

    assert.ok(hasLayer(reasons, 'L1'))
    assert.match(reasons.join('\n'), /util\.parseEnv is not available/)
    assert.equal(stub.calls.length, 0)

    const direct = readTestCredentials({
      fileText: credentialsFile(),
      processEnv: {},
      parseEnv: undefined,
    })

    assert.equal(direct.ok, false)
  })

  it('T6-7: an account name without the marker, empty or missing is refused', async () => {
    for (const accountName of [
      'Účetnictví provozovatele',
      '',
      '   ',
      null,
      undefined,
    ]) {
      const { result, stub } = await runScenario({ stub: { accountName } })

      assert.ok(hasLayer(refused(result), 'L3'), `name ${String(accountName)}`)
      assertNothingCreated(stub)
    }
  })

  it('T6-8: the default stub account "Stub Operator" is refused (the old preflight accepted it)', async () => {
    const { result, stub } = await runScenario({ stub: {} })
    const reasons = refused(result)

    assert.ok(hasLayer(reasons, 'L3'))
    assert.match(reasons.join('\n'), new RegExp(TEST_ACCOUNT_MARKER))
    assertNothingCreated(stub)
  })

  it('T6-9: a refused account creates nothing and the contract is never registered', async () => {
    let registered = 0
    const refusals: string[][] = []
    const handlers = {
      run: () => {
        registered += 1
      },
      refuse: (reasons: string[]) => {
        refusals.push(reasons)
      },
    }

    // An account without the marker: L1 to L2a pass, L3 refuses.
    const unmarked = await runScenario({ stub: {} })

    gateLiveRun(unmarked.result, handlers)
    assert.equal(registered, 0, 'the contract was registered')
    assert.equal(refusals.length, 1)
    assertNothingCreated(unmarked.stub)

    // Everything valid except the owner's confirmation: not a single request.
    const unconfirmed = await runScenario({ confirmation: null })

    gateLiveRun(unconfirmed.result, handlers)
    assert.equal(registered, 0, 'the contract was registered')
    assert.equal(refusals.length, 2)
    assert.equal(unconfirmed.stub.calls.length, 0)

    // Positive control: the gate does open for a verified account.
    const verified = await runScenario()

    gateLiveRun(verified.result, handlers)
    assert.equal(registered, 1)
    assert.equal(refusals.length, 2)
  })

  it('T6-10: a VAT payer or a non-CZK account is refused', async () => {
    const vatPayer = await runScenario({
      stub: { accountName: TEST_ACCOUNT_MARKER, vatMode: 'vat_payer' },
    })

    assert.match(
      refused(vatPayer.result).join('\n'),
      /L3: vat_mode is vat_payer/,
    )
    assertNothingCreated(vatPayer.stub)

    const euro = createFakturoidStub({ slug: TEST_SLUG }, MARKED)

    euro.script({
      status: 200,
      method: 'GET',
      pathContains: '/account.json',
      body: {
        name: TEST_ACCOUNT_MARKER,
        vat_mode: 'non_vat_payer',
        currency: 'EUR',
      },
    })

    const result = await prepareLiveFakturoidRun({
      processEnv: {},
      readFile: (filePath) =>
        ({
          [CREDENTIALS_PATH]: credentialsFile(),
          [CONFIRMATION_PATH]: confirmationFile(),
        })[filePath],
      fetchImpl: euro.fetchImpl,
      repositoryRoot: REPO,
      credentialsPath: CREDENTIALS_PATH,
      confirmationPath: CONFIRMATION_PATH,
      realpath: sameRealpath,
    })

    assert.match(refused(result).join('\n'), /L3: currency is EUR/)
    assertNothingCreated(euro)

    assert.equal(
      checkAccountIdentity({
        name: TEST_ACCOUNT_MARKER,
        vat_mode: 'non_vat_payer',
        currency: 'EUR',
      }).ok,
      false,
    )
  })

  it('T6-11: the marker is matched normalised, as whole words', () => {
    assert.equal(
      normalizeAccountName('TESTOVACÍ  ÚČET – sazejchytre'),
      'TESTOVACI UCET – SAZEJCHYTRE',
    )

    for (const name of [
      'TESTOVACÍ  ÚČET – sazejchytre',
      'testovaci ucet',
      '  Testovací\tÚčet ',
      'Sazejchytre (TESTOVACI UCET)',
    ]) {
      assert.equal(identity(name).ok, true, name)
    }

    for (const name of [
      'TESTOVACIUCET',
      'UCET TESTOVACI',
      'NETESTOVACÍ ÚČET',
      'TESTOVACÍ ÚČETNICTVÍ',
      'TESTOVACI',
    ]) {
      assert.equal(identity(name).ok, false, name)
    }
  })

  it('T6-12: no refusal reason contains a credential, a token or a file value', async () => {
    const failing = (overrides: Record<string, string | null>) =>
      credentialsFile(overrides)
    const throwingFetch: typeof fetch = async () => {
      throw new TypeError(`synthetic failure ${CLIENT_SECRET} ${CLIENT_ID}`)
    }
    const unreachable = await prepareLiveFakturoidRun({
      processEnv: {},
      readFile: (filePath) =>
        ({
          [CREDENTIALS_PATH]: credentialsFile(),
          [CONFIRMATION_PATH]: confirmationFile(),
        })[filePath],
      fetchImpl: throwingFetch,
      repositoryRoot: REPO,
      credentialsPath: CREDENTIALS_PATH,
      confirmationPath: CONFIRMATION_PATH,
      realpath: sameRealpath,
    })

    const serverError = createFakturoidStub({ slug: TEST_SLUG }, MARKED)

    serverError.script({
      status: 500,
      method: 'GET',
      pathContains: '/account.json',
      body: { error: `synthetic ${CLIENT_SECRET}` },
    })

    const failedRead = await prepareLiveFakturoidRun({
      processEnv: {},
      readFile: (filePath) =>
        ({
          [CREDENTIALS_PATH]: credentialsFile(),
          [CONFIRMATION_PATH]: confirmationFile(),
        })[filePath],
      fetchImpl: serverError.fetchImpl,
      repositoryRoot: REPO,
      credentialsPath: CREDENTIALS_PATH,
      confirmationPath: CONFIRMATION_PATH,
      realpath: sameRealpath,
    })

    const outcomes = [
      (await runScenario({ credentials: null })).result,
      (await runScenario({ parseEnv: undefined })).result,
      (
        await runScenario({
          credentials: failing({ FAKTUROID_TEST_ACCOUNT_SLUG: OTHER_SLUG }),
        })
      ).result,
      (
        await runScenario({
          credentials: failing({ FAKTUROID_USER_AGENT: 'no contact address' }),
        })
      ).result,
      (
        await runScenario({
          credentials: failing({
            FAKTUROID_SLUG: 'bad/slug',
            FAKTUROID_TEST_ACCOUNT_SLUG: 'bad/slug',
          }),
        })
      ).result,
      (
        await runScenario({
          credentials: failing({ FAKTUROID_CLIENT_SECRET: null }),
        })
      ).result,
      (
        await runScenario({
          processEnv: {
            ACCOUNTING_PROVIDER: 'FAKTUROID',
            FAKTUROID_SLUG: TEST_SLUG,
          },
        })
      ).result,
      (await runScenario({ confirmation: null })).result,
      (await runScenario({ confirmation: confirmationFile(OTHER_SLUG) }))
        .result,
      (await runScenario({ confirmation: credentialsFile() })).result,
      (await runScenario({ confirmationPath: path.join(REPO, 'confirmed') }))
        .result,
      (await runScenario({ stub: {} })).result,
      (
        await runScenario({
          stub: { accountName: TEST_ACCOUNT_MARKER, vatMode: 'vat_payer' },
        })
      ).result,
      unreachable,
      failedRead,
    ]

    const forbidden = [
      CLIENT_ID,
      CLIENT_SECRET,
      'stub-token',
      'Bearer',
      TEST_SLUG,
      OTHER_SLUG,
      'bad/slug',
      'test@example.com',
      'no contact address',
      'FAKTUROID_CLIENT_SECRET=',
    ]

    for (const outcome of outcomes) {
      const reasons = refused(outcome)

      assert.ok(reasons.length > 0)

      for (const reason of reasons) {
        for (const value of forbidden) {
          assert.ok(!reason.includes(value), `"${reason}" contains ${value}`)
        }
      }
    }
  })

  /* ------------------------------------------------------------------------ */
  /* T6-13 to T6-15: L2a, the owner's confirmation                             */
  /* ------------------------------------------------------------------------ */

  it('T6-13: without the owner confirmation the run is refused before any request', async () => {
    const { result, stub, reads } = await runScenario({ confirmation: null })
    const reasons = refused(result)

    assert.ok(hasLayer(reasons, 'L2a'))
    assert.match(reasons.join('\n'), /Only the owner creates it/)
    assert.equal(stub.calls.length, 0)
    assert.deepEqual(reads, [CREDENTIALS_PATH, CONFIRMATION_PATH])
  })

  it('T6-14: a confirmation that is not exactly the same slug is refused', async () => {
    for (const confirmation of [
      confirmationFile(OTHER_SLUG),
      confirmationFile(TEST_SLUG.toUpperCase()),
      confirmationFile(''),
      confirmationFile('bad/slug'),
      '',
      '# only a comment\n',
      `FAKTUROID_SLUG=${TEST_SLUG}\n`,
      // A copy of the credentials file carries the same slug. Not accepted.
      credentialsFile(),
      `${confirmationFile()}FAKTUROID_CLIENT_SECRET=${CLIENT_SECRET}\n`,
      // Ambiguous, even when both lines agree.
      `${confirmationFile()}${confirmationFile()}`,
      `${confirmationFile(OTHER_SLUG)}${confirmationFile()}`,
    ]) {
      const { result, stub } = await runScenario({ confirmation })

      assert.ok(hasLayer(refused(result), 'L2a'), JSON.stringify(confirmation))
      assert.equal(stub.calls.length, 0)
    }

    // Tolerated: a byte order mark, an export prefix, a comment, CRLF.
    for (const confirmation of [
      `﻿${confirmationFile()}`,
      `export ${confirmationFile()}`,
      `# confirmed by the owner\r\n${confirmationFile().trimEnd()}\r\n`,
    ]) {
      const { result } = await runScenario({ confirmation })

      accepted(result)
    }
  })

  it('T6-15: a confirmation inside the repository is refused, also through a link', async () => {
    const inside = await runScenario({
      confirmationPath: path.join(REPO, '.sazejchytre', 'confirmed'),
    })

    assert.ok(hasLayer(refused(inside.result), 'L2a'))
    assert.equal(inside.stub.calls.length, 0)

    // Outside by name, inside once resolved.
    const linked = path.join(HOME, 'link-into-repo', 'confirmed')
    const through = await runScenario({
      confirmationPath: linked,
      realpath: (filePath) =>
        filePath === linked
          ? path.join(REPO, 'confirmed')
          : sameRealpath(filePath),
    })

    assert.ok(hasLayer(refused(through.result), 'L2a'))
    assert.equal(through.stub.calls.length, 0)

    assert.equal(
      checkOwnerConfirmation({
        fileText: confirmationFile(),
        confirmationPath: REPO,
        repositoryRoot: REPO,
        testAccountSlug: TEST_SLUG,
        realpath: sameRealpath,
      }).ok,
      false,
    )
  })
})

/* -------------------------------------------------------------------------- */
/* The real paths and the real suite                                           */
/* -------------------------------------------------------------------------- */

describe('Fakturoid test-account safeguard: wiring', () => {
  it('reads the credentials from the repository root and the confirmation from the home directory', async () => {
    assert.ok(existsSync(path.join(REPOSITORY_ROOT, 'package.json')))
    assert.equal(
      ownerConfirmationPath(HOME),
      path.join(HOME, '.sazejchytre', 'fakturoid-test-account.confirmed'),
    )
    assert.equal(
      ownerConfirmationPath(),
      path.join(
        os.homedir(),
        '.sazejchytre',
        'fakturoid-test-account.confirmed',
      ),
    )

    // Default paths, but files and network still injected: nothing real is
    // read and nothing is sent.
    const fetched: string[] = []
    const noNetwork: typeof fetch = async (input) => {
      fetched.push(String(input))
      throw new TypeError('no network in this test')
    }
    const defaultCredentials = path.join(REPOSITORY_ROOT, CREDENTIALS_FILE_NAME)
    const reads: string[] = []
    const result = await prepareLiveFakturoidRun({
      processEnv: {},
      fetchImpl: noNetwork,
      readFile: (filePath) => {
        reads.push(filePath)

        return filePath === defaultCredentials ? credentialsFile() : undefined
      },
    })

    assert.ok(hasLayer(refused(result), 'L2a'))
    assert.deepEqual(reads, [defaultCredentials, ownerConfirmationPath()])
    assert.deepEqual(fetched, [])
  })

  it('treats a missing file as missing, without creating anything', () => {
    const missing = path.join(
      os.tmpdir(),
      `sc034-missing-${String(process.pid)}-${String(Date.now())}`,
      'nothing-here',
    )

    assert.equal(readFileIfPresent(missing), undefined)
    assert.equal(existsSync(missing), false)
  })

  it('the live suite takes its configuration only from the safeguard', () => {
    const source = readFileSync(
      new URL('./adapter.fakturoid-test.ts', import.meta.url),
      'utf8',
    )

    assert.match(source, /await prepareLiveFakturoidRun\(/)
    assert.match(source, /gateLiveRun\(/)
    assert.doesNotMatch(source, /readFakturoidConfig/)
    assert.deepEqual(
      [...source.matchAll(/process\.env\.(\w+)/g)].map((match) => match[1]),
      ['FAKTUROID_LIVE_TEST'],
    )
    assert.equal(source.match(/runAccountingPortContract\(/g)?.length, 1)
  })
})
