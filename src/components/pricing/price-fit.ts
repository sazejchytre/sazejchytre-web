/**
 * Keeps a price inside its card without shrinking one that already fits.
 *
 * The figure is `text-price` (globals.css): the approved `--text-data-xl`
 * size, or the width available divided by the width of the text in ems,
 * whichever is smaller. CSS cannot know how long a price is, so the ems come
 * from here, by the number of characters.
 *
 * The values are measured with the digits of Geist 700 at -0.03em: 4.66 for
 * "349,00 Kč", 5.47 for "1 890,00 Kč", 6.07 for "18 900,00 Kč", rounded up.
 * Whole class names, because Tailwind reads them from the source. A class and
 * not a `style` attribute, so a strict CSP stays possible (SC-012).
 *
 * A longer price than these, or wider text (a fallback font, a reader's own
 * letter spacing), wraps instead of being cut off.
 */
const SHORT = '[--price-em:4.7]'
const MEDIUM = '[--price-em:5.5]'
const LONG = '[--price-em:6.1]'

export const priceFit = (price: string): string => {
  if (price.length <= 9) return SHORT
  if (price.length <= 11) return MEDIUM
  return LONG
}

/** The line that holds the figure: its width is what the figure is fitted to. */
export const PRICE_LINE = '@container'
