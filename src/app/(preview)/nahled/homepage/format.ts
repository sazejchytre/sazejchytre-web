/**
 * Czech number formatting for the preview, as the artifact writes it. PURE.
 *
 *   - decimal comma (`1,85`), units with one decimal (`+1,5 j.`), odds with
 *     two (`1,85`) (DESIGN.md rule 34);
 *   - a NON-BREAKING space between a number and its unit or percent sign, so
 *     `j.` and `%` never wrap away from the figure;
 *   - a real minus sign, U+2212, never the hyphen.
 *
 * Rounding matches the generator the reference was built with (Python's
 * `format`, which rounds an exact tie to even), so a figure computed from
 * the same data prints the same digits. `toFixed` alone rounds an exact tie
 * up, which would differ on values such as 52.25.
 */

export const NBSP = ' '
export const MINUS = '−'

/**
 * `value.toFixed(digits)` for a non-negative number, except that an exact
 * tie rounds to the even digit. `toFixed(60)` is the exact decimal expansion
 * of a double of the magnitudes used here, so a tie is detected exactly.
 */
export const toFixedHalfEven = (value: number, digits: number): string => {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Expected a finite non-negative number: ${value}`)
  }

  const exact = value.toFixed(60)
  const point = exact.indexOf('.')
  const tail = exact.slice(point + 1 + digits)

  if (/^50*$/.test(tail)) {
    const truncated = exact.slice(0, digits === 0 ? point : point + 1 + digits)
    const lastDigit = Number(truncated.at(-1))

    if (lastDigit % 2 === 0) return truncated
  }

  return value.toFixed(digits)
}

const comma = (text: string): string => text.replace('.', ',')

/** Unsigned, decimal comma: `1,85`. */
export const decimal = (value: number, digits: number): string =>
  (value < 0 ? MINUS : '') + comma(toFixedHalfEven(Math.abs(value), digits))

/** `+1,24`, `−1,00`, `0,00`. Zero carries no sign. */
export const signed = (value: number, digits: number): string => {
  const body = comma(toFixedHalfEven(Math.abs(value), digits))

  if (/^0,?0*$/.test(body)) return body

  return (value < 0 ? MINUS : '+') + body
}

/** Odds, always two decimals: `1,85`. */
export const odds = (value: number): string => decimal(value, 2)

/** Units with one decimal and the unit: `+1,5 j.` (NBSP). */
export const units = (value: number, { sign = true } = {}): string =>
  `${sign ? signed(value, 1) : decimal(value, 1)}${NBSP}j.`

/** A percentage with one decimal: `12,5 %`, `+3,0 %` (NBSP). */
export const percent = (value: number, { sign = false } = {}): string =>
  `${sign ? signed(value, 1) : decimal(value, 1)}${NBSP}%`

/**
 * Czech plural forms: 1 takes `one`, 2 to 4 take `few`, everything else
 * (0, 5 and more) takes `many`.
 */
export const plural = (
  count: number,
  forms: { one: string; few: string; many: string },
): string => {
  if (count === 1) return forms.one
  if (count >= 2 && count <= 4) return forms.few

  return forms.many
}

/** The share of `part` in `whole`, in percent with one decimal, for CSS. */
export const share = (part: number, whole: number): string =>
  whole > 0 ? `${toFixedHalfEven((part / whole) * 100, 1)}%` : '0%'
