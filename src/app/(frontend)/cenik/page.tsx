import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'

import { PRICING_COPY } from '@/components/pricing/pricing-copy'
import { PricingInfo } from '@/components/pricing/PricingInfo'
import { pageMetadata } from '@/lib/seo/metadata'

/**
 * The price list, as information only (D-006, owner decision of 2026-12-03).
 *
 * The service cannot be bought yet. The page shows the planned prices of the
 * one subscription, no plan from the database and no way to order. SC-014
 * brings the real offer, on the contract of SC-025. An old link with
 * `?obdobi=rocne` still opens this page.
 */

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('pricing')

  return pageMetadata({
    path: '/cenik',
    title: t('metaTitle'),
    description: PRICING_COPY.metaDescription,
  })
}

export default async function PricingPage() {
  const t = await getTranslations('pricing')
  const common = await getTranslations('common')

  return (
    <div className="page-shell page-gutter flex flex-col gap-10 py-10">
      <PricingInfo heading={t('heading')} vatNote={common('footer.vatNote')} />
    </div>
  )
}
