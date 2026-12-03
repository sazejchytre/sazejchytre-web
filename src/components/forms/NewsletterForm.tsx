import { getTranslations } from 'next-intl/server'

import { NewsletterFormClient } from './NewsletterFormClient'

/** The form with its texts, so the browser needs no translation library. */
export const NewsletterForm = async ({ siteKey }: { siteKey: string }) => {
  const t = await getTranslations('newsletter')

  return (
    <NewsletterFormClient
      siteKey={siteKey}
      labels={{
        email: t('email'),
        consent: t('consent'),
        sending: t('sending'),
        submit: t('submit'),
      }}
    />
  )
}
