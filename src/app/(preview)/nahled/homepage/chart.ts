/**
 * Geometry of the cumulative-profit chart in the hero dashboard. PURE.
 *
 * Handoff 7.4: two separate SVGs, desktop 416 x 108 and mobile 300 x 88,
 * both with an 8px inset. Point `i` of `n` sits at
 *
 *   x = pad + (width - 2 pad) * i / n
 *   y = pad + (height - 2 pad) * (1 - (v - lo) / (hi - lo))
 *
 * where `lo` and `hi` span the series AND zero, so the zero line is always
 * inside the plot. Coordinates are printed with one decimal, as the
 * reference does, so the same series yields the same path string.
 */
import { toFixedHalfEven } from './format.ts'

export type ChartSize = { width: number; height: number; pad: number }

export const DESKTOP_CHART: ChartSize = { width: 416, height: 108, pad: 8 }
export const MOBILE_CHART: ChartSize = { width: 300, height: 88, pad: 8 }

export type ChartGeometry = {
  /** The line through every point. */
  line: string
  /** The line closed down to the zero line, for the area fill. */
  area: string
  /** y of the zero line, printed. */
  zeroY: string
  /** The last point, printed, for the end marker. */
  end: { x: string; y: string }
}

const print = (value: number): string => toFixedHalfEven(value, 1)

export const chartGeometry = (
  series: readonly number[],
  { width, height, pad }: ChartSize,
): ChartGeometry => {
  if (series.length < 2) {
    throw new RangeError('A chart needs at least two points.')
  }

  const lo = Math.min(...series, 0)
  const hi = Math.max(...series, 0)
  // A flat series at zero would divide by zero; draw it on the zero line.
  const span = hi - lo || 1
  const n = series.length - 1

  const x = (i: number) => pad + ((width - 2 * pad) * i) / n
  const y = (v: number) => pad + (height - 2 * pad) * (1 - (v - lo) / span)

  const points = series.map((v, i) => `${print(x(i))},${print(y(v))}`)
  const line = `M${points.join(' L')}`
  const zero = print(y(0))
  const area = `${line} L${print(x(n))},${zero} L${print(x(0))},${zero} Z`
  const last = series[n] as number

  return {
    line,
    area,
    zeroY: zero,
    end: { x: print(x(n)), y: print(y(last)) },
  }
}
