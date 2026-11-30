import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import type { ReactNode } from 'react'

import { designPreviewEnabled } from '@/lib/design/preview'

import '../(frontend)/globals.css'

/**
 * The root layout for design previews (`/nahled/*`). SC-005.
 *
 * A route group of its own so the 404 outside development is decided by
 * the first statement of a ROOT layout, before anything renders or streams.
 * Placeholder between the removal of the rejected proposals and the V3
 * implementation.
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
    <html lang="cs">
      <body>{children}</body>
    </html>
  )
}
