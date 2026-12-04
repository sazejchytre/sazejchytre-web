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
