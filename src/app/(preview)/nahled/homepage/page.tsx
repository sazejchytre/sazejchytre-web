import type { Metadata } from 'next'
import { notFound } from 'next/navigation'

import { designPreviewEnabled } from '@/lib/design/preview'

/**
 * The SC-005 homepage preview. Placeholder between the removal of the
 * rejected design proposals and the V3 implementation that replaces them.
 */

export const metadata: Metadata = {
  title: 'Náhled',
  robots: { index: false, follow: false, nocache: true },
}

export default async function HomepagePreview() {
  // Repeated from the layout on purpose: neither file alone is the gate.
  if (!designPreviewEnabled()) notFound()

  return null
}
