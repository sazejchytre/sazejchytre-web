/**
 * The safeguard in front of `pnpm test:fakturoid`.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHY IT EXISTS
 *
 * There is no Fakturoid sandbox. The live contract suite creates real,
 * permanently numbered documents in whichever account it is pointed at. It
 * used to take whatever credentials it found in the process environment
 * (which `node --env-file-if-exists=.env` fills from the ordinary `.env`), and
 * its account check was a separate suite: when that check failed, `node:test`
 * still ran the contract and the documents were still created.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE LAYERS: ALL REQUIRED, IN THIS ORDER
 *
 *   L0   FAKTUROID_LIVE_TEST=1. Checked by the suite itself.
 *   L1   Credentials come ONLY from `.env.fakturoid-test` in the repository
 *        root, parsed with `util.parseEnv`. FAKTUROID_* in the process
 *        environment (so also in `.env` or `app.env`) is ignored. A missing
 *        file, or a Node.js without `parseEnv`, is a refusal.
 *   L2   That file declares FAKTUROID_TEST_ACCOUNT_SLUG, equal to its own
 *        FAKTUROID_SLUG. When the process is configured to issue real
 *        documents (ACCOUNTING_PROVIDER=FAKTUROID), the file's slug must also
 *        differ from the process's FAKTUROID_SLUG.
 *   L2a  The owner confirms the account independently: a file OUTSIDE the
 *        repository, `~/.sazejchytre/fakturoid-test-account.confirmed`,
 *        holding exactly one entry, FAKTUROID_TEST_ACCOUNT_SLUG=<slug>, equal
 *        to the slug in `.env.fakturoid-test`. Only the owner writes it, after
 *        checking the account in Fakturoid. No agent and no script creates it.
 *   L3   One read-only GET /account.json before anything else: the account
 *        name, normalised, contains TESTOVACI UCET as whole words; vat_mode
 *        is non_vat_payer; currency is CZK. A missing name is a refusal.
 *   L4   All of the above finish BEFORE the contract suite is registered. On
 *        a refusal it is never registered at all (`gateLiveRun`).
 *   L5   The verified slug and normalised name are printed first. A refusal
 *        reason never contains a credential, a token or a file's contents.
 *
 * No single layer identifies the account. A name is something anyone can type
 * into an account's settings, and two values in one file are one copy-paste
 * away from a production block. L2a is the confirmation that comes from
 * neither, and the name check still has to agree with it.
 *
 * L1, L2 and L2a make no network request at all, so a refusal there means
 * Fakturoid was never contacted. L3 only reads. Nothing in this file writes.
 */
import { readFileSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import util from 'node:util'

import { AccountingConfigurationError } from '../port.ts'
import { type FakturoidConfig, readFakturoidConfig } from './config.ts'
import { createFakturoidHttp, type RateLimitState } from './http.ts'
import {
  type FakturoidAccount,
  fakturoidAccountSchema,
  parseFakturoid,
} from './schemas.ts'
import { createTokenSource } from './token.ts'

/** What the owner puts in the test account's name. Compared normalised. */
export const TEST_ACCOUNT_MARKER = 'TESTOVACI UCET'

/** The only place `test:fakturoid` reads credentials from (L1). */
export const CREDENTIALS_FILE_NAME = '.env.fakturoid-test'

/** Declared in the credentials file (L2) and in the confirmation (L2a). */
export const TEST_ACCOUNT_SLUG_KEY = 'FAKTUROID_TEST_ACCOUNT_SLUG'

/** The repository root. This file lives in src/lib/accounting/fakturoid/. */
export const REPOSITORY_ROOT = fileURLToPath(
  new URL('../../../../', import.meta.url),
)

/**
 * Where the owner's confirmation lives (L2a): in the home directory, outside
 * every checkout, so neither a copied repository nor a copied `.env` brings it
 * along, and work inside a worktree cannot create it as a side effect.
 */
export const ownerConfirmationPath = (home: string = os.homedir()): string =>
  path.join(home, '.sazejchytre', 'fakturoid-test-account.confirmed')

export type ParseEnv = (content: string) => Record<string, string | undefined>

/** `process.env`, or any plain record of variables (tests). */
export type EnvironmentSource = Readonly<Record<string, string | undefined>>

/** `undefined` when the file does not exist. Any other error is thrown. */
export type ReadFile = (filePath: string) => string | undefined

export type Refusal = { ok: false; reasons: string[] }

export type TestCredentials = {
  ok: true
  config: FakturoidConfig
  testAccountSlug: string
}

export type AccountIdentity = {
  ok: true
  normalizedName: string
  vatMode: string
  currency: string
}

export type PreparedLiveRun = {
  ok: true
  config: FakturoidConfig
  account: {
    slug: string
    normalizedName: string
    vatMode: string
    currency: string
  }
  rateLimit: RateLimitState
}

/*
 * `util.parseEnv` exists from Node.js 20.12, and `engines` still allows
 * 20.9. Looked up at run time so an older Node is a refusal (L1), never a
 * crash and never a fallback to some other parser.
 */
const builtinParseEnv: unknown = Reflect.get(util, 'parseEnv')
const defaultParseEnv: ParseEnv | undefined =
  typeof builtinParseEnv === 'function'
    ? (builtinParseEnv as ParseEnv)
    : undefined

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/i

const refuse = (...reasons: string[]): Refusal => ({ ok: false, reasons })

/** An editor on Windows may save a byte order mark that parseEnv keeps. */
const stripByteOrderMark = (text: string): string =>
  text.startsWith('﻿') ? text.slice(1) : text

export const readFileIfPresent: ReadFile = (filePath) => {
  try {
    return readFileSync(filePath, 'utf8')
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return undefined
    }

    throw error
  }
}

const realpathOrResolved = (filePath: string): string => {
  try {
    return realpathSync.native(filePath)
  } catch {
    return path.resolve(filePath)
  }
}

const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target)

  return (
    relative === '' ||
    (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative))
  )
}

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : 'unknown error'

type Parsed = { ok: true; values: Record<string, string | undefined> }

const parseDotenv = (
  text: string,
  parseEnv: ParseEnv | undefined,
  layer: string,
  what: string,
): Parsed | Refusal => {
  if (!parseEnv) {
    return refuse(
      `${layer}: util.parseEnv is not available in this Node.js (it needs ` +
        `20.12 or later), so ${what} is not parsed at all. Refusing rather ` +
        'than reading it any other way.',
    )
  }

  try {
    return { ok: true, values: parseEnv(stripByteOrderMark(text)) }
  } catch {
    return refuse(`${layer}: ${what} could not be parsed as a dotenv file.`)
  }
}

/**
 * Which variable a config error is about, without the value it complained
 * of: the slug error quotes the value, and a refusal must not echo a file.
 */
const configProblem = (error: unknown): string => {
  if (error instanceof AccountingConfigurationError) {
    const variable = /^(FAKTUROID_[A-Z_]+)/.exec(error.message)?.[1]

    if (variable) return `${variable} is missing or invalid`
  }

  return 'the configuration could not be read'
}

/**
 * L1 and L2. Pure: the caller reads the file.
 *
 * `processEnv` is consulted for exactly one thing, the production comparison
 * in L2. Credentials never come from it.
 */
export const readTestCredentials = (input: {
  fileText: string | undefined
  processEnv: EnvironmentSource
  parseEnv?: ParseEnv | undefined
}): TestCredentials | Refusal => {
  const parseEnv = 'parseEnv' in input ? input.parseEnv : defaultParseEnv

  if (input.fileText === undefined) {
    return refuse(
      `L1: ${CREDENTIALS_FILE_NAME} was not found in the repository root. ` +
        'test:fakturoid reads Fakturoid credentials only from that file. ' +
        'FAKTUROID_* values in the environment, and so in .env, are ignored.',
    )
  }

  const parsed = parseDotenv(
    input.fileText,
    parseEnv,
    'L1',
    CREDENTIALS_FILE_NAME,
  )

  if (!parsed.ok) return parsed

  const file = parsed.values
  const reasons: string[] = []
  const slug = file.FAKTUROID_SLUG?.trim() ?? ''
  const testAccountSlug = file[TEST_ACCOUNT_SLUG_KEY]?.trim() ?? ''

  if (testAccountSlug === '') {
    reasons.push(
      `L2: ${CREDENTIALS_FILE_NAME} does not declare ` +
        `${TEST_ACCOUNT_SLUG_KEY}. It must, with the same value as ` +
        'FAKTUROID_SLUG, so that a block of credentials pasted from ' +
        'elsewhere is not enough on its own.',
    )
  } else if (testAccountSlug !== slug) {
    reasons.push(
      `L2: ${TEST_ACCOUNT_SLUG_KEY} and FAKTUROID_SLUG in ` +
        `${CREDENTIALS_FILE_NAME} differ. Both must name the same test account.`,
    )
  }

  const provider = input.processEnv.ACCOUNTING_PROVIDER?.trim().toUpperCase()
  const appSlug = input.processEnv.FAKTUROID_SLUG?.trim() ?? ''

  if (
    provider === 'FAKTUROID' &&
    slug !== '' &&
    appSlug.toLowerCase() === slug.toLowerCase()
  ) {
    reasons.push(
      `L2: the slug in ${CREDENTIALS_FILE_NAME} is the account this ` +
        'environment issues real documents into (ACCOUNTING_PROVIDER=' +
        'FAKTUROID with the same FAKTUROID_SLUG). The test account must be a ' +
        'different account.',
    )
  }

  let config: FakturoidConfig | undefined

  try {
    // The file's variables only. The cast is the one `adapter.test.ts` uses:
    // ProcessEnv is declared with a NODE_ENV a dotenv file need not have,
    // and readFakturoidConfig reads nothing but FAKTUROID_*.
    config = readFakturoidConfig(file as unknown as NodeJS.ProcessEnv)
  } catch (error) {
    reasons.push(
      `L1: ${CREDENTIALS_FILE_NAME} is not a complete Fakturoid ` +
        `configuration (${configProblem(error)}).`,
    )
  }

  if (reasons.length > 0 || config === undefined) {
    return refuse(...reasons)
  }

  return { ok: true, config, testAccountSlug }
}

/**
 * L2a. Pure: the caller reads the file.
 *
 * The confirmation must be exactly one entry. A copy of the credentials file
 * would carry the same slug, so anything beyond that one entry is a refusal:
 * the confirmation is not allowed to be the credentials file in disguise.
 */
export const checkOwnerConfirmation = (input: {
  fileText: string | undefined
  confirmationPath: string
  repositoryRoot: string
  testAccountSlug: string
  parseEnv?: ParseEnv | undefined
  realpath?: (filePath: string) => string
}): { ok: true } | Refusal => {
  const parseEnv = 'parseEnv' in input ? input.parseEnv : defaultParseEnv
  const realpath = input.realpath ?? realpathOrResolved

  if (
    isInside(realpath(input.repositoryRoot), realpath(input.confirmationPath))
  ) {
    return refuse(
      `L2a: the owner's confirmation ${input.confirmationPath} is inside the ` +
        'repository. It must live outside every checkout, so that copying ' +
        'the repository or its .env files cannot bring it along.',
    )
  }

  if (input.fileText === undefined) {
    return refuse(
      `L2a: the owner's confirmation ${input.confirmationPath} does not ` +
        'exist. Only the owner creates it, after checking the test account ' +
        'in Fakturoid. An agent or a script never creates it.',
    )
  }

  const parsed = parseDotenv(
    input.fileText,
    parseEnv,
    'L2a',
    "the owner's confirmation",
  )

  if (!parsed.ok) return parsed

  const keys = Object.keys(parsed.values)
  const declarations = stripByteOrderMark(input.fileText).match(
    new RegExp(`^\\s*(?:export\\s+)?${TEST_ACCOUNT_SLUG_KEY}\\s*=`, 'gm'),
  )

  if (keys.length !== 1 || keys[0] !== TEST_ACCOUNT_SLUG_KEY) {
    return refuse(
      "L2a: the owner's confirmation must contain exactly one entry, " +
        `${TEST_ACCOUNT_SLUG_KEY}=<slug>, and nothing else (no credentials).`,
    )
  }

  if ((declarations?.length ?? 0) !== 1) {
    return refuse(
      "L2a: the owner's confirmation declares the slug more than once, so " +
        'it does not say which account it confirms.',
    )
  }

  const confirmed = parsed.values[TEST_ACCOUNT_SLUG_KEY]?.trim() ?? ''

  if (!SLUG_PATTERN.test(confirmed)) {
    return refuse(
      "L2a: the owner's confirmation does not hold a bare account slug.",
    )
  }

  if (confirmed !== input.testAccountSlug) {
    return refuse(
      "L2a: the owner's confirmation names a different account than " +
        `${CREDENTIALS_FILE_NAME}. The owner has not confirmed this account.`,
    )
  }

  return { ok: true }
}

/**
 * NFD without combining marks, upper case, whitespace collapsed. So
 * "Testovací  účet" and "TESTOVACI UCET" compare equal.
 */
export const normalizeAccountName = (name: string): string =>
  name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/\s+/gu, ' ')
    .trim()

/*
 * Whole words: "NETESTOVACI UCET" means "not a test account" in Czech, and
 * "TESTOVACI UCETNICTVI" is a different phrase. A bare substring match would
 * accept both.
 */
const MARKER_PATTERN = new RegExp(
  `(?:^|[^\\p{L}\\p{N}])${TEST_ACCOUNT_MARKER}(?:$|[^\\p{L}\\p{N}])`,
  'u',
)

export const hasTestAccountMarker = (normalizedName: string): boolean =>
  MARKER_PATTERN.test(normalizedName)

/** L3, on the account settings already read. Pure. */
export const checkAccountIdentity = (
  account: FakturoidAccount,
): AccountIdentity | Refusal => {
  const reasons: string[] = []
  const normalizedName =
    typeof account.name === 'string' ? normalizeAccountName(account.name) : ''

  if (normalizedName === '') {
    reasons.push('L3: the account has no name, so it carries no test marker.')
  } else if (!hasTestAccountMarker(normalizedName)) {
    reasons.push(
      `L3: the account name does not contain "${TEST_ACCOUNT_MARKER}" as ` +
        'whole words. Only an account the owner named as a test account is ' +
        'accepted.',
    )
  }

  // The operator is a Czech sole trader who is NOT VAT registered, and the
  // test account mirrors that. Kept from the original preflight: our
  // documents and our export both assume no VAT, so any other mode would
  // test something production never does.
  if (account.vat_mode !== 'non_vat_payer') {
    reasons.push(
      `L3: vat_mode is ${String(account.vat_mode)}, expected non_vat_payer.`,
    )
  }

  if (account.currency !== 'CZK') {
    reasons.push(`L3: currency is ${String(account.currency)}, expected CZK.`)
  }

  if (reasons.length > 0) return refuse(...reasons)

  return {
    ok: true,
    normalizedName,
    vatMode: 'non_vat_payer',
    currency: 'CZK',
  }
}

export type PrepareLiveRunOptions = {
  processEnv: EnvironmentSource
  readFile?: ReadFile
  fetchImpl?: typeof fetch
  parseEnv?: ParseEnv | undefined
  repositoryRoot?: string
  credentialsPath?: string
  confirmationPath?: string
  realpath?: (filePath: string) => string
}

const readOrRefuse = (
  readFile: ReadFile,
  filePath: string,
  layer: string,
  what: string,
): { ok: true; text: string | undefined } | Refusal => {
  try {
    return { ok: true, text: readFile(filePath) }
  } catch (error) {
    return refuse(
      `${layer}: ${what} exists but could not be read (${errorName(error)}).`,
    )
  }
}

const prepare = async (
  options: PrepareLiveRunOptions,
): Promise<PreparedLiveRun | Refusal> => {
  const readFile = options.readFile ?? readFileIfPresent
  const parseEnvOption =
    'parseEnv' in options ? { parseEnv: options.parseEnv } : {}
  const repositoryRoot = options.repositoryRoot ?? REPOSITORY_ROOT
  const credentialsPath =
    options.credentialsPath ?? path.join(repositoryRoot, CREDENTIALS_FILE_NAME)
  const confirmationPath = options.confirmationPath ?? ownerConfirmationPath()

  /* --- L1, L2: no network ----------------------------------------------- */

  const credentialsFile = readOrRefuse(
    readFile,
    credentialsPath,
    'L1',
    CREDENTIALS_FILE_NAME,
  )

  if (!credentialsFile.ok) return credentialsFile

  const credentials = readTestCredentials({
    fileText: credentialsFile.text,
    processEnv: options.processEnv,
    ...parseEnvOption,
  })

  if (!credentials.ok) return credentials

  /* --- L2a: no network -------------------------------------------------- */

  const confirmationFile = readOrRefuse(
    readFile,
    confirmationPath,
    'L2a',
    "the owner's confirmation",
  )

  if (!confirmationFile.ok) return confirmationFile

  const confirmation = checkOwnerConfirmation({
    fileText: confirmationFile.text,
    confirmationPath,
    repositoryRoot,
    testAccountSlug: credentials.testAccountSlug,
    ...parseEnvOption,
    ...(options.realpath ? { realpath: options.realpath } : {}),
  })

  if (!confirmation.ok) return confirmation

  /* --- L3: the first network request, read-only ------------------------- */

  const { config } = credentials
  const fetchOption = options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}
  const tokens = createTokenSource({ config, ...fetchOption })
  const http = createFakturoidHttp({ config, tokens, ...fetchOption })

  let outcome: Awaited<ReturnType<typeof http.request>>

  try {
    outcome = await http.request({ method: 'GET', path: '/account.json' })
  } catch (error) {
    return refuse(`L3: the account could not be read (${errorName(error)}).`)
  }

  if (outcome.kind !== 'json') {
    return refuse(
      'L3: the account could not be read (' +
        `${outcome.kind === 'failure' ? outcome.failure.code : outcome.kind}).`,
    )
  }

  const parsed = parseFakturoid(fakturoidAccountSchema, outcome.body, 'account')

  if (!parsed.ok) {
    return refuse('L3: the account settings could not be parsed.')
  }

  const identity = checkAccountIdentity(parsed.value)

  if (!identity.ok) return identity

  return {
    ok: true,
    config,
    account: {
      slug: config.slug,
      normalizedName: identity.normalizedName,
      vatMode: identity.vatMode,
      currency: identity.currency,
    },
    rateLimit: http.rateLimit(),
  }
}

/**
 * L1 to L3 in order. Never throws: anything unexpected is a refusal too, so
 * a bug in the guard cannot turn into a run.
 */
export const prepareLiveFakturoidRun = async (
  options: PrepareLiveRunOptions,
): Promise<PreparedLiveRun | Refusal> => {
  try {
    return await prepare(options)
  } catch (error) {
    return refuse(
      `the safeguard failed unexpectedly (${errorName(error)}). Refusing.`,
    )
  }
}

/**
 * L4. Exactly one handler runs: `run` only for a fully verified account. The
 * live suite registers the contract inside `run` and nowhere else, so a
 * refusal leaves nothing registered that could create a document.
 */
export const gateLiveRun = (
  prepared: PreparedLiveRun | Refusal,
  handlers: {
    refuse: (reasons: string[]) => void
    run: (ready: PreparedLiveRun) => void
  },
): void => {
  if (prepared.ok === true) {
    handlers.run(prepared)

    return
  }

  handlers.refuse(
    prepared.reasons.length > 0
      ? prepared.reasons
      : ['refused without a reason, which is itself a refusal'],
  )
}
