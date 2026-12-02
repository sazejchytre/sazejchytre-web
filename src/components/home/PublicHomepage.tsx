/**
 * The public homepage with its data: what `src/app/(frontend)/page.tsx`
 * renders (SC-006).
 *
 * The figures are read through the existing loaders and turned into display
 * values by `buildHomeData`. If the record cannot be read, the page still
 * renders and says so, without any figure: a missing number is honest, an
 * old or partial one is not. The operator check is outside that fallback on
 * purpose, so placeholder register data still stops the page in production.
 */
import { getPayload } from 'payload'

import { JsonLd } from '@/components/ui/JsonLd'
import { DEFAULT_LOCALE } from '@/i18n/config'
import { loadSiteSettings } from '@/lib/content/loaders'
import { operatorForDisplay } from '@/lib/legal/operator-display'
import {
  jsonLdGraph,
  organisationJsonLd,
  webSiteJsonLd,
} from '@/lib/seo/jsonld'
import { loadAllSettledTips, loadLatestPublicTip } from '@/lib/tips/loader'
import config from '@/payload.config'

import { buildHomeData } from './home-data'
import { HomepageView, type HomeState } from './HomepageView'

const loadHomeState = async (now: Date): Promise<HomeState> => {
  const payload = await getPayload({ config })

  try {
    const [settledTips, latestPublicTip] = await Promise.all([
      loadAllSettledTips({ payload }),
      loadLatestPublicTip({ payload }, now),
    ])

    return {
      status: 'ready',
      data: buildHomeData({ settledTips, latestPublicTip, now }),
    }
  } catch (error) {
    payload.logger.error(
      { scope: 'home', event: 'record.unavailable', err: error },
      'The homepage is served without figures: the record could not be read.',
    )

    return { status: 'unavailable' }
  }
}

export const PublicHomepage = async () => {
  const operator = operatorForDisplay()
  const [state, settings] = await Promise.all([
    loadHomeState(new Date()),
    loadSiteSettings(DEFAULT_LOCALE),
  ])

  return (
    <>
      <JsonLd
        data={jsonLdGraph([
          organisationJsonLd({
            operator,
            contactEmail: operator.operator.email,
            sameAs: settings.socialLinks,
          }),
          webSiteJsonLd(),
        ])}
      />
      <HomepageView state={state} />
    </>
  )
}
