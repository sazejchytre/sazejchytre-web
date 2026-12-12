/**
 * The public header in the approved V3 design (SC-006).
 *
 * Four links, as drawn. It has no sign-in link: the artifact has none, and
 * the informational site serves no sign-in page. When customer accounts open,
 * their link is added together with the launch gate's `isLinkServed` (SC-017).
 */
import { COPY } from '@/app/(preview)/nahled/homepage/copy'

import { PublicHeaderBar, type PublicNavItem } from './PublicHeaderBar'

const HREFS = ['/historie', '/metodika', '/cenik', '/kontakt'] as const

const ITEMS: readonly PublicNavItem[] = HREFS.map((href, index) => ({
  href,
  label: COPY.header.nav[index] as string,
}))

export const PublicHeader = ({ ageLong }: { ageLong: string }) => (
  <PublicHeaderBar
    items={ITEMS}
    text={{
      brand: COPY.brand,
      ageBadge: COPY.ageBadge,
      ageLong,
      navLabel: COPY.header.navLabel,
      cta: COPY.header.cta,
      menu: COPY.header.menu,
      theme: COPY.header.themeToggle,
    }}
  />
)
