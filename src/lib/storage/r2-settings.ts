/**
 * The storage part of the environment, checked as a whole (SC-030).
 *
 * Every rule that needs more than one variable is here: two buckets, two
 * jurisdictions, two separate keys, and whether media has a public address at
 * all. `src/lib/env.ts` will call it at boot, so a wrong combination stops the
 * start instead of failing at the first upload.
 *
 * There is no rule that depends on NODE_ENV. A test that needed one shared key
 * would be testing a set-up that must not exist.
 *
 * Problems carry the NAME of a variable and never its value.
 */
import { assertBucketsDiffer } from '../invoicing/bucket-isolation.ts'

import {
  type R2Credentials,
  type R2Jurisdiction,
  isR2AccountId,
  isR2Jurisdiction,
} from './r2-endpoint.ts'

export type R2Bucket = {
  readonly accountId: string
  readonly name: string
  readonly jurisdiction: R2Jurisdiction
  readonly credentials: R2Credentials
}

export type R2Settings = {
  readonly documents: R2Bucket
  readonly media: R2Bucket &
    (
      | { readonly access: 'public'; readonly publicBaseUrl: string }
      | { readonly access: 'private'; readonly publicBaseUrl: null }
    )
}

export type R2Problem = { readonly variable: string; readonly message: string }

export type R2SettingsResult =
  | { readonly ok: true; readonly settings: R2Settings }
  | { readonly ok: false; readonly problems: readonly R2Problem[] }

/** The old shared key. Present means somebody still relies on it. */
const RENAMED: Readonly<Record<string, string>> = {
  R2_ACCESS_KEY_ID: 'R2_MEDIA_ACCESS_KEY_ID and R2_DOCUMENTS_ACCESS_KEY_ID',
  R2_SECRET_ACCESS_KEY:
    'R2_MEDIA_SECRET_ACCESS_KEY and R2_DOCUMENTS_SECRET_ACCESS_KEY',
}

const PLACEHOLDER = /^(?:changeme|placeholder|todo|xxx+)$/i

/** Hosts of the storage provider itself: never the site's own media domain. */
const PROVIDER_HOST = /(?:^|\.)(?:r2\.dev|cloudflarestorage\.com)\.?$/i

const publicBaseUrlProblem = (value: string): string | null => {
  if (!URL.canParse(value)) return 'must be an absolute https URL'

  const url = new URL(value)

  if (url.protocol !== 'https:') return 'must be an https URL'
  if (url.username !== '' || url.password !== '') {
    return 'must not contain a user name or password'
  }
  if (value.includes('?') || value.includes('#')) {
    return 'must not contain a query or a fragment'
  }
  if (value.endsWith('/')) return 'must not have a trailing slash'
  if (PROVIDER_HOST.test(url.hostname)) {
    return "must be the site's own media domain, not the storage provider's"
  }

  return null
}

/** Read and check the whole storage configuration. */
export const parseR2Settings = (
  source: Readonly<Record<string, string | undefined>>,
): R2SettingsResult => {
  const problems: R2Problem[] = []
  const problem = (variable: string, message: string) => {
    problems.push({ variable, message })
  }

  // An own value only: `toString` is not a setting. A blank line in an env
  // file is "not set".
  const read = (variable: string): string | undefined => {
    const value = Object.hasOwn(source, variable) ? source[variable] : undefined

    return value === undefined || value.trim() === '' ? undefined : value
  }

  const required = (variable: string): string => {
    const value = read(variable)

    if (value === undefined) {
      problem(variable, 'is required')

      return ''
    }

    if (value !== value.trim()) {
      // Invisible in a dashboard, and a different value to the provider.
      problem(variable, 'must not start or end with a space')
    } else if (PLACEHOLDER.test(value)) {
      problem(variable, 'looks like a placeholder; set a real value')
    }

    return value
  }

  for (const [variable, replacement] of Object.entries(RENAMED)) {
    if (read(variable) !== undefined) {
      problem(variable, `was replaced by ${replacement}; remove it`)
    }
  }

  const accountId = required('R2_ACCOUNT_ID')

  if (accountId !== '' && !isR2AccountId(accountId)) {
    problem(
      'R2_ACCOUNT_ID',
      'must be exactly 32 lower-case hexadecimal characters',
    )
  }

  const jurisdiction = (variable: string): R2Jurisdiction => {
    const value = read(variable)

    if (isR2Jurisdiction(value)) return value

    problem(
      variable,
      value === undefined
        ? 'is required (default or eu); there is no default value'
        : 'must be exactly "default" or "eu"',
    )

    return 'default'
  }

  const bucket = (
    kind: 'MEDIA' | 'DOCUMENTS',
    nameVariable: string,
  ): R2Bucket => ({
    accountId,
    name: required(nameVariable),
    jurisdiction: jurisdiction(`R2_${kind}_JURISDICTION`),
    credentials: {
      accessKeyId: required(`R2_${kind}_ACCESS_KEY_ID`),
      secretAccessKey: required(`R2_${kind}_SECRET_ACCESS_KEY`),
    },
  })

  const media = bucket('MEDIA', 'R2_BUCKET')
  const documents = bucket('DOCUMENTS', 'R2_DOCUMENTS_BUCKET')

  // Compared without case and surrounding space: a difference of that kind is
  // a typing slip, not a second key.
  const same = (a: string, b: string): boolean =>
    a !== '' && a.trim().toLowerCase() === b.trim().toLowerCase()

  if (same(media.credentials.accessKeyId, documents.credentials.accessKeyId)) {
    problem(
      'R2_DOCUMENTS_ACCESS_KEY_ID',
      'must not be the media key: each bucket has its own',
    )
  }

  if (
    same(
      media.credentials.secretAccessKey,
      documents.credentials.secretAccessKey,
    )
  ) {
    problem(
      'R2_DOCUMENTS_SECRET_ACCESS_KEY',
      'must not be the media secret: each bucket has its own',
    )
  }

  if (media.name !== '' && documents.name !== '') {
    try {
      assertBucketsDiffer(documents.name, media.name)
    } catch {
      problem(
        'R2_DOCUMENTS_BUCKET',
        'must be a different bucket from R2_BUCKET',
      )
    }
  }

  const access = read('R2_MEDIA_ACCESS')
  const base = read('R2_PUBLIC_BASE_URL')

  if (access !== 'public' && access !== 'private') {
    problem(
      'R2_MEDIA_ACCESS',
      access === undefined
        ? 'is required (public or private)'
        : 'must be exactly "public" or "private"',
    )
  }

  if (access === 'public') {
    const wrong =
      base === undefined
        ? 'is required when R2_MEDIA_ACCESS is public'
        : publicBaseUrlProblem(base)

    if (wrong !== null) problem('R2_PUBLIC_BASE_URL', wrong)
  }

  if (access === 'private' && base !== undefined) {
    problem(
      'R2_PUBLIC_BASE_URL',
      'must not be set when R2_MEDIA_ACCESS is private: private media has no public address',
    )
  }

  if (problems.length > 0) return { ok: false, problems }

  return {
    ok: true,
    settings: {
      documents,
      media:
        access === 'public'
          ? { ...media, access, publicBaseUrl: String(base) }
          : { ...media, access: 'private', publicBaseUrl: null },
    },
  }
}
