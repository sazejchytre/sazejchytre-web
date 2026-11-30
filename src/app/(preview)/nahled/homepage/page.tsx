import type { Metadata } from 'next'
import { notFound } from 'next/navigation'

import { loadDemoDataset } from '@/lib/design/demo/load'
import { designPreviewEnabled } from '@/lib/design/preview'

import { HomepageV3 } from './HomepageV3'

import './homepage.css'

/**
 * The SC-005 preview of the approved V3 homepage (D-005).
 *
 * Development only, twice over: the gate below answers 404 everywhere else,
 * and the demonstration data it draws is compiled out of production builds
 * (`src/lib/design/demo/load.ts`). The page renders through `HomepageV3`,
 * which always shows the demonstration banner with the data.
 */

export const metadata: Metadata = {
  title: 'Náhled: homepage V3',
  robots: { index: false, follow: false, nocache: true },
}

export default async function HomepagePreview() {
  // Repeated from the layout on purpose: neither file alone is the gate.
  if (!designPreviewEnabled()) notFound()

  const data = await loadDemoDataset()

  if (!data) notFound()

  return <HomepageV3 data={data} />
}
