/**
 * How media files reach a browser (SC-030).
 *
 *   `public`   Production. A file is served from the site's own media domain,
 *              as before: the application hands out the address and is not
 *              involved in the download.
 *
 *   `private`  Staging. The bucket has no public address. The application
 *              reads the file itself and gives it to a signed-in administrator
 *              only. A private bucket alone would not be enough: an
 *              application that can read a file gives it to anyone its own
 *              rules let through.
 *
 * Independent of LAUNCH_MODE: opening a page must never open its files.
 *
 * No environment import. `payload.config.ts` passes the settings in.
 */
import { r2S3ClientConfig } from './r2-endpoint.ts'
import type { R2Settings } from './r2-settings.ts'

export const MEDIA_PREFIX = 'media'

type MediaSettings = R2Settings['media']

/** The `s3Storage` options of the media collection. */
export const mediaStorageOptions = (media: MediaSettings) => ({
  collections: {
    media: {
      prefix: MEDIA_PREFIX,
      ...(media.access === 'public'
        ? {
            // Straight from the public media domain, not through the server.
            disablePayloadAccessControl: true as const,
            generateFileURL: ({
              filename,
              prefix,
            }: {
              filename: string
              prefix?: string
            }) =>
              [media.publicBaseUrl, prefix, filename].filter(Boolean).join('/'),
          }
        : {
            // Through the application, under the collection's read rule.
            // Never a signed URL: it opens the file for anyone who has it.
            signedDownloads: false as const,
          }),
    },
  },
  bucket: media.name,
  config: r2S3ClientConfig(media),
})

type Requester = { readonly collection?: string } | null | undefined

/**
 * May this requester read media? Files and their records alike: a record
 * carries the file name, which is the address.
 */
export const canReadMedia = (
  access: MediaSettings['access'],
  user: Requester,
): boolean => access === 'public' || user?.collection === 'users'

/**
 * Headers of a file the application itself delivers.
 *
 * Nothing between the server and the administrator may keep a copy: a shared
 * cache would give it to the next visitor without asking.
 */
export const privateMediaHeaders = (headers: Headers): Headers => {
  headers.set('Cache-Control', 'private, no-store')
  headers.set('X-Robots-Tag', 'noindex, nofollow')

  const vary = new Set(
    (headers.get('Vary') ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
  )
  vary.add('Cookie')
  vary.add('Authorization')
  headers.set('Vary', [...vary].join(', '))

  return headers
}

const MEDIA_PATH = /^\/api\/media(?:\/|$)/i

/** Decode until it stops changing. Encoded more than twice is refused. */
const plainPath = (source: string): string | null => {
  let path = source

  for (let round = 0; round < 3; round += 1) {
    let decoded: string

    try {
      decoded = decodeURIComponent(path)
    } catch {
      return null
    }

    if (decoded === path) return path
    path = decoded
  }

  return null
}

/**
 * May the image optimiser handle this source?
 *
 * The optimiser fetches a local path by itself and keeps the result in a
 * cache every visitor shares, so in `private` mode it must never be given a
 * media path, under any spelling. Anything that cannot be read plainly is
 * refused, and so is every address that is not a local path.
 */
export const optimizerMayFetch = (
  access: MediaSettings['access'],
  source: string | null,
): boolean => {
  if (access === 'public') return true

  const path = source === null ? null : plainPath(source)

  // A backslash is a slash to a URL parser, and control characters vanish.
  // Two leading slashes name another host.
  if (path === null || !/^\/(?!\/)[^\\\p{Cc}]*$/u.test(path)) return false

  // Resolves dot segments the way a server would.
  const url = new URL(path.replace(/\/{2,}/g, '/'), 'http://internal.invalid')

  return url.host === 'internal.invalid' && !MEDIA_PATH.test(url.pathname)
}
