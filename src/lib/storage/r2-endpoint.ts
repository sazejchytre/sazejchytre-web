/**
 * Where a bucket lives and who may open it: the only place that builds either
 * (SC-030).
 *
 * A bucket belongs to one jurisdiction and answers on that jurisdiction's host
 * only. The host is composed from a checked account ID and one of two names.
 * There is no free-form endpoint setting, so a mistake in the configuration
 * cannot send documents, or the key that opens them, to another host.
 *
 * Dependency-free and without an environment import, so the rules are tested
 * without a configured environment.
 */
export const R2_JURISDICTIONS = ['default', 'eu'] as const

export type R2Jurisdiction = (typeof R2_JURISDICTIONS)[number]

export class R2ConfigError extends Error {
  readonly code = 'R2_CONFIG'

  constructor(message: string) {
    super(message)
    this.name = 'R2ConfigError'
  }
}

/** Exactly 32 lower-case hexadecimal characters, nothing around them. */
export const isR2AccountId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length === 32 &&
  /^[0-9a-f]{32}$/.test(value)

export const isR2Jurisdiction = (value: unknown): value is R2Jurisdiction =>
  R2_JURISDICTIONS.some((known) => known === value)

const R2_HOST = /^[0-9a-f]{32}(?:\.eu)?\.r2\.cloudflarestorage\.com$/

/**
 * The endpoint of an account in a jurisdiction.
 *
 * Messages name what is wrong and never repeat the value: the account ID and a
 * secret are pasted from the same page.
 *
 * @throws {R2ConfigError}
 */
export const r2Endpoint = (
  accountId: string,
  jurisdiction: R2Jurisdiction,
): string => {
  if (!isR2AccountId(accountId)) {
    throw new R2ConfigError(
      'The storage account ID must be exactly 32 lower-case hexadecimal characters.',
    )
  }

  if (!isR2Jurisdiction(jurisdiction)) {
    throw new R2ConfigError(
      `The storage jurisdiction must be one of: ${R2_JURISDICTIONS.join(', ')}.`,
    )
  }

  const url = new URL(
    `https://${accountId}${jurisdiction === 'eu' ? '.eu' : ''}.r2.cloudflarestorage.com`,
  )

  // What was built is checked as well as what went in.
  if (url.origin !== `https://${url.hostname}` || !R2_HOST.test(url.hostname)) {
    throw new R2ConfigError('The storage endpoint could not be built.')
  }

  return url.origin
}

export type R2Credentials = {
  readonly accessKeyId: string
  readonly secretAccessKey: string
}

/** The S3 client settings of one bucket, with that bucket's own key. */
export const r2S3ClientConfig = (bucket: {
  readonly accountId: string
  readonly jurisdiction: R2Jurisdiction
  readonly credentials: R2Credentials
}) => ({
  // R2 is S3-compatible but has no regions.
  region: 'auto' as const,
  endpoint: r2Endpoint(bucket.accountId, bucket.jurisdiction),
  credentials: {
    accessKeyId: bucket.credentials.accessKeyId,
    secretAccessKey: bucket.credentials.secretAccessKey,
  },
  forcePathStyle: true as const,
})

const WRONG_PLACE = [
  'NoSuchBucket',
  'PermanentRedirect',
  'AuthorizationHeaderMalformed',
]

/**
 * Is this failure a bucket asked for on the wrong host or under a wrong name?
 *
 * R2 answers so when a bucket of one jurisdiction is requested on another's
 * endpoint. The message says where to look and contains nothing of the
 * original error, which can carry the request and its headers.
 */
export const explainR2Error = (
  error: unknown,
  settings: { readonly bucket: string; readonly jurisdiction: string },
): R2ConfigError | null => {
  const { name, Code } = (error ?? {}) as { name?: unknown; Code?: unknown }

  return [name, Code].some((value) => WRONG_PLACE.includes(String(value)))
    ? new R2ConfigError(
        `The storage bucket was not found. Check ${settings.jurisdiction} and ${settings.bucket}.`,
      )
    : null
}
