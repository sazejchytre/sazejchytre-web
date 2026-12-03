/**
 * The Czech texts a form needs in the browser.
 *
 * `next-intl` is 12 kB of JavaScript (gzip). Only the forms use it in the
 * browser, so the provider sits here and not in the public layout, where
 * every page would download it (D-024, the 150 kB budget).
 */
import { NextIntlClientProvider } from 'next-intl'
import { getLocale, getMessages } from 'next-intl/server'
import type { ReactNode } from 'react'

import { pickClientMessages } from '@/i18n/client-messages'
import type { Messages } from '@/i18n/messages/cs'

export const FormMessages = async ({ children }: { children: ReactNode }) => {
  // `getMessages()` is typed loosely: next-intl does not know our catalogue.
  const messages = pickClientMessages((await getMessages()) as Messages)

  return (
    <NextIntlClientProvider locale={await getLocale()} messages={messages}>
      {children}
    </NextIntlClientProvider>
  )
}
