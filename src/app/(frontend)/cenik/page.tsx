import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import { getPayload } from 'payload'

import { PRICING_COPY } from '@/components/pricing/pricing-copy'
import { TierCards } from '@/components/pricing/TierCards'
import { Section } from '@/components/ui/Card'
import { EmptyState } from '@/components/ui/States'
import type { FeatureKey } from '@/lib/billing/constants'
import { loadPublicTiers } from '@/lib/billing/pricing-loader'
import { pageMetadata } from '@/lib/seo/metadata'
import config from '@/payload.config'

/**
 * The price list.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * MONTHLY ONLY (D-006)
 *
 * The yearly plans and their toggle are gone: D-006 leaves annual billing out
 * of the MVP. An old link with `?obdobi=rocne` still opens this page and
 * shows the monthly price.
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

  const payload = await getPayload({ config })
  const tiers = await loadPublicTiers(payload, 'CZK')

  return (
    <div className="page-shell page-gutter flex flex-col gap-10 py-10">
      <header className="flex flex-col gap-4">
        <h1 className="text-display-lg text-ink">{t('heading')}</h1>
        <p className="max-w-prose text-body text-ink-muted">
          {PRICING_COPY.lead}
        </p>
      </header>

      <Section title={t('featuresHeading')} as="h2">
        {tiers.length === 0 ? (
          <EmptyState>{t('empty')}</EmptyState>
        ) : (
          <TierCards
            tiers={tiers}
            interval="MONTH"
            labels={{
              recommended: t('recommended'),
              perMonth: t('perMonth'),
              perYear: t('perYear'),
              yearlySaving: (amount) => t('yearlySaving', { amount }),
              yearlyEquivalent: (amount) => t('yearlyEquivalent', { amount }),
              featuresHeading: t('featuresHeading'),
              cta: t('cta'),
              vatNote: t('vatNote'),
              unavailable: t('unavailable'),
              featureLabel: (key: FeatureKey) => t(`features.${key}`),
            }}
          />
        )}
      </Section>
    </div>
  )
}
