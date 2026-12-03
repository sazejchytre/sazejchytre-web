import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import type { ReactNode } from 'react'

import { fontVariables } from '@/lib/design/fonts'
import { designPreviewEnabled } from '@/lib/design/preview'
import { DEFAULT_THEME, THEME_SCRIPT } from '@/lib/design/theme'

import '../(frontend)/globals.css'

/**
 * The root layout for design previews (`/nahled/*`). SC-005.
 *
 * A route group of its own so the 404 outside development is decided by
 * the first statement of a ROOT layout, before anything renders or streams.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THEME, WITHOUT A FLASH (handoff 6.15)
 *
 * The server renders the dark default on `<html>`. `THEME_SCRIPT` is the one
 * inline script: rendered by the framework in `<head>`, so it runs before
 * the body is parsed and before first paint, and replaces the attribute
 * with a stored preference. A nonce can be added later as one prop.
 * `suppressHydrationWarning` is scoped to `<html>` and covers exactly that
 * attribute, which the script may legitimately have changed.
 */

export const metadata: Metadata = {
  robots: { index: false, follow: false, nocache: true },
}

export const dynamic = 'force-dynamic'

export default async function PreviewLayout({
  children,
}: {
  children: ReactNode
}) {
  // FIRST: no bypass, no setting, NODE_ENV only.
  if (!designPreviewEnabled()) notFound()

  return (
    <html
      lang="cs"
      data-theme={DEFAULT_THEME}
      className={fontVariables}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>{children}</body>
    </html>
  )
}
