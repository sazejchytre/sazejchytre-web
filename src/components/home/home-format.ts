/**
 * Figures on the V3 homepage, from the scaled integers the domain stores. PURE.
 *
 * The design writes units and percentages with one decimal (DESIGN.md rule
 * 34). The rounding is done on integers, half away from zero, which is the
 * rule of `src/lib/tips/settlement.ts`; a float never enters it.
 */
import {
  MINUS,
  NBSP,
  plural,
} from '../../app/(preview)/nahled/homepage/format.ts'

const sign = (value: number, showPlus: boolean): string => {
  if (value < 0) return MINUS

  return showPlus && value > 0 ? '+' : ''
}

const grouped = (value: number): string =>
  String(value).replace(/\B(?=(\d{3})+(?!\d))/g, NBSP)

/** `n / 10^digits` with a decimal comma, unsigned. */
const scaled = (absolute: number, digits: number): string => {
  const divisor = 10 ** digits
  const whole = Math.trunc(absolute / divisor)
  const rest = String(absolute % divisor).padStart(digits, '0')

  return digits === 0 ? grouped(whole) : `${grouped(whole)},${rest}`
}

/** A value in hundredths, rounded to tenths, half away from zero. */
const toTenths = (hundredths: number): number =>
  Math.sign(hundredths) * Math.trunc((Math.abs(hundredths) + 5) / 10)

/** Hundredths of a unit: `465` is `+4,7 j.`. */
export const unitsText = (hundredths: number): string => {
  const tenths = toTenths(hundredths)

  return `${sign(tenths, true)}${scaled(Math.abs(tenths), 1)}${NBSP}j.`
}

/** A depth below a peak, written as the fall it is: `570` is `−5,7 j.`. */
export const drawdownText = (depthHundredths: number): string =>
  unitsText(depthHundredths === 0 ? 0 : -depthHundredths)

/** Whole staked units: `61` is `61 j.`. */
export const stakedText = (wholeUnits: number): string =>
  `${grouped(wholeUnits)}${NBSP}j.`

/** Basis points: `5574` is `55,7 %`. */
export const percentText = (
  basisPoints: number,
  { plus = false }: { plus?: boolean } = {},
): string => {
  const tenths = toTenths(basisPoints)

  return `${sign(tenths, plus)}${scaled(Math.abs(tenths), 1)}${NBSP}%`
}

/** Hundredths of a unit, exact: `124` is `+1,24`, zero carries no sign. */
export const profitText = (hundredths: number): string =>
  `${sign(hundredths, true)}${scaled(Math.abs(hundredths), 2)}`

/** Odds in thousandths, two decimals, half away from zero: `1855` is `1,86`. */
export const oddsText = (thousandths: number): string =>
  scaled(Math.trunc((thousandths + 5) / 10), 2)

export const countText = (count: number): string => grouped(count)

export { NBSP, plural }
