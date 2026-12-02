/**
 * The public footer in the approved V3 design (SC-006).
 *
 * Operator details come from `operatorForDisplay()` and from nowhere else. It
 * throws in production while they are unconfirmed, on purpose: a footer with
 * invented register data must not be served. The contact address is the
 * operator's, not the editable setting, as PR #52 does.
 *
 * `ServiceFurniture` (18+, the service statement, the help line) is the
 * existing component, unchanged: copy rule 5 requires it on every page, and
 * it replaces the artifact's sentence about a help page that does not exist.
 *
 * No newsletter link: the form is closed (PR #52).
 */
import Link from 'next/link'

import { COPY } from '@/app/(preview)/nahled/homepage/copy'
import { LogoMark } from '@/app/(preview)/nahled/homepage/parts'
import type { SiteSettingsView } from '@/lib/content/loaders'
import { operatorForDisplay } from '@/lib/legal/operator-display'

import { ServiceFurniture } from './ServiceFurniture'

const LINKS = [
  { href: '/metodika', label: 'Metodika' },
  { href: '/cenik', label: 'Ceník' },
  { href: '/kontakt', label: 'Kontakt' },
  { href: '/obchodni-podminky', label: 'Podmínky' },
  { href: '/ochrana-osobnich-udaju', label: 'Ochrana soukromí' },
  // Not in the artifact. The document exists and must stay reachable.
  { href: '/cookies', label: 'Cookies' },
] as const

export const PublicFooter = ({
  settings,
  labels,
}: {
  settings: SiteSettingsView
  labels: { operator: string; ico: string; vatNote: string; warning: string }
}) => {
  const operator = operatorForDisplay()
  const { operator: identity } = operator

  return (
    <div className="v3">
      <footer className="v3-footer">
        <div className="v3-container v3-footer__inner">
          <div className="v3-footer__top">
            <div className="v3-footer__about">
              <div className="v3-footer__brand">
                <LogoMark className="v3-footer__mark" />
                <span className="v3-wordmark">{COPY.brand}</span>
              </div>
              <div className="order-2">
                <ServiceFurniture settings={settings} />
              </div>
            </div>
            <nav aria-label={COPY.footer.navLabel} className="v3-footer__nav">
              {LINKS.map((link) => (
                <Link
                  key={link.href}
                  href={link.href}
                  className="v3-footer__link inline-flex min-h-11 items-center"
                >
                  {link.label}
                </Link>
              ))}
            </nav>
          </div>
          <div className="v3-footer__bottom">
            <address className="min-w-0 not-italic">
              {operator.configured ? null : (
                // Development only: production has already thrown above.
                <span className="block text-loss">{labels.warning}</span>
              )}
              <span className="block">
                {labels.operator}: {identity.name}, {labels.ico} {identity.ico},{' '}
                {operator.addressLine}
              </span>
              <span className="block">
                {identity.registryNote}
                {identity.vatPayer ? null : <> {labels.vatNote}</>}
              </span>
              <a
                href={`mailto:${identity.email}`}
                className="inline-flex min-h-11 items-center break-all underline underline-offset-4"
              >
                {identity.email}
              </a>
            </address>
            <span className="flex-none">{COPY.footer.copyright}</span>
          </div>
        </div>
      </footer>
    </div>
  )
}
