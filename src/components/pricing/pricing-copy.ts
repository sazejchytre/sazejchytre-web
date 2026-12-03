/**
 * Czech copy of the pricing page (D-006 and the owner decision of 2026-12-03).
 *
 * The prices here are planned prices of a service that cannot be bought yet.
 * Nothing charges them: the billing code has its own prices (SC-025), and
 * SC-014 replaces this page with the real offer.
 *
 * Not on this page, on purpose: how many founding places exist or remain,
 * any deadline, and features that are not built.
 *
 * TEMPORARY HOME. `src/i18n/messages/cs.ts` is owned by PR #21 while it is
 * open, so this moves there after it merges.
 */
export const PRICING_COPY = {
  metaDescription:
    'Předplatné připravujeme a zatím se nedá objednat. Plánovaná cena je 399 Kč měsíčně, pro zakládající členy 299 Kč měsíčně.',
  status: 'Připravujeme',
  lead: 'Předplatné zatím nejde objednat. Tady jsou ceny, se kterými počítáme.',
  productHeading: 'Jedno předplatné',
  productBody:
    'Obě ceny budou platit pro stejné předplatné se stejným obsahem.',
  perMonth: 'měsíčně',
  standard: {
    label: 'Plánovaná standardní cena',
    price: '399 Kč',
  },
  founding: {
    label: 'Plánovaná cena pro zakládající členy',
    price: '299 Kč',
    note: 'Podmínky zveřejníme, až předplatné spustíme.',
  },
  termsHeading: 'Jak to má fungovat',
  terms: [
    'Platit se bude každý měsíc.',
    'Zrušit ho půjde kdykoli. Přístup zůstane do konce zaplaceného období.',
    'Dokud předplatné trvá bez přerušení, cena se vám nezmění.',
  ],
  historyCta: 'Zobrazit historii',
} as const
