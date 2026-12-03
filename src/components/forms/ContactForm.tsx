import { getTranslations } from 'next-intl/server'

import { ContactFormClient } from './ContactFormClient'

/** The form with its texts, so the browser needs no translation library. */
export const ContactForm = async ({ siteKey }: { siteKey: string }) => {
  const t = await getTranslations('contact.form')

  return (
    <ContactFormClient
      siteKey={siteKey}
      labels={{
        name: t('name'),
        email: t('email'),
        subject: t('subject'),
        message: t('message'),
        sending: t('sending'),
        submit: t('submit'),
      }}
    />
  )
}
