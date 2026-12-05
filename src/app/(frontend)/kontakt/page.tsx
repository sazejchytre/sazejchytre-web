import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'

import { ContactForm } from '@/components/forms/ContactForm'
import { Card, Section } from '@/components/ui/Card'
import { isPublicFormEnabled } from '@/lib/forms/availability'
import { turnstileSiteKey } from '@/lib/forms/site-key'
import { operatorForDisplay } from '@/lib/legal/operator-display'
import { pageMetadata } from '@/lib/seo/metadata'

/**
 * Contact.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE EMAIL ADDRESS IS ON THE PAGE, IN PLAIN TEXT, FORM OR NO FORM
 *
 * While the form is switched off (`availability.ts`) the address takes its
 * place. It is the operator's address from `operator.ts`, not an editable
 * setting.
 *
 * Not as a fallback mentioned in an error message — visible from the start.
 * The form depends on a third-party script (Turnstile) and on our own server
 * action, and both can fail: a privacy extension blocks the widget, a
 * corporate proxy blocks the domain, Upstash has a bad minute. A contact page
 * whose only route to a human runs through four moving parts is a contact
 * page that silently stops working.
 *
 * It also matters for the customer who most needs it. Someone locked out of
 * their account cannot sign in to ask about being locked out, so the way to
 * reach support must not itself be gated. That argument is why the form's
 * rate limiter fails open and why this address is here.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE OPERATOR'S IDENTITY IS SHOWN HERE TOO
 *
 * Czech law expects a business to be identifiable to its customers, and a
 * contact page with no legal entity on it is the page where that is most
 * obviously missing. It comes from `operatorForDisplay()`, which refuses in
 * production while the register data is a placeholder.
 */
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('contact')

  return pageMetadata({
    path: '/kontakt',
    title: t('metaTitle'),
    description: t('metaDescription'),
  })
}

export default async function ContactPage() {
  const t = await getTranslations('contact')
  const common = await getTranslations('common')

  const operator = operatorForDisplay()
  const formOpen = isPublicFormEnabled('contact')

  const emailLink = (
    <a
      href={`mailto:${operator.operator.email}`}
      // A standalone link in a card, not a link inside a sentence,
      // so the 44px floor applies to it. Measured at 24px.
      className="inline-flex min-h-11 items-center text-body font-semibold text-brand-text underline underline-offset-4"
    >
      {operator.operator.email}
    </a>
  )

  return (
    <div className="page-shell page-gutter grid gap-10 py-10 lg:grid-cols-[2fr_1fr] lg:items-start">
      <div className="flex flex-col gap-6">
        <header className="flex flex-col gap-3">
          <h1 className="text-display-lg text-ink">{t('heading')}</h1>
          <p className="max-w-prose text-body text-ink-muted">{t('lead')}</p>
        </header>

        {formOpen ? (
          <Card>
            <ContactForm siteKey={turnstileSiteKey()} />
          </Card>
        ) : (
          <Section title={t('form.email')} as="h2">
            <Card>{emailLink}</Card>
          </Section>
        )}
      </div>

      <aside className="flex flex-col gap-6">
        {formOpen ? (
          <Section title={t('directEmailHeading')} as="h2">
            <Card className="flex flex-col gap-2">
              {emailLink}
              <p className="text-body-sm text-ink-muted">{t('lead')}</p>
            </Card>
          </Section>
        ) : null}

        <Section title={common('footer.operatorHeading')} as="h2">
          <Card>
            {operator.configured ? null : (
              <p className="mb-2 rounded-input border border-result-loss px-2 py-1 text-body-sm text-result-loss">
                {common('footer.operatorPlaceholderWarning')}
              </p>
            )}

            <address className="not-italic text-body-sm text-ink-muted">
              <span className="block text-ink">{operator.operator.name}</span>
              <span className="block">{operator.operator.street}</span>
              <span className="block">
                {operator.operator.postalCode} {operator.operator.city}
              </span>
              <span className="mt-2 block">
                {common('footer.ico')}: {operator.operator.ico}
              </span>
              <span className="block">
                {common('footer.registry')}: {operator.operator.registryNote}
              </span>
            </address>
          </Card>
        </Section>
      </aside>
    </div>
  )
}
