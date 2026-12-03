/**
 * How wide a figure is, so that a group of them can share one size that fits.
 *
 * CSS cannot know how long a value is. `Figure` writes the step this returns
 * into `data-figure-em`; the list that holds the figures reads the widest one
 * (`globals.css`, "Figures"). So every figure in a group has the same size: a
 * loss count stays as large as the ROI beside it.
 *
 * The widths are those of Archivo 800 with tabular digits at -0.03em, rounded
 * up. A value wider than the last step wraps, so nothing is cut off.
 */
export const FIGURE_STEPS = [3.5, 4.5, 5.1, 5.8, 6.6] as const

/** In ems, measured. Anything not listed here or below counts as a full em. */
const WIDTHS: Readonly<Record<string, number>> = {
  '%': 0.955,
  '+': 0.62,
  '-': 0.304,
  '−': 0.62,
}

const widthOf = (character: string): number => {
  if (/\d/.test(character)) return 0.598
  if (/\s/u.test(character)) return 0.16
  if (/[,.j]/.test(character)) return 0.289
  return WIDTHS[character] ?? 1
}

/** The smallest step the value fits in. */
export const figureEm = (value: string): (typeof FIGURE_STEPS)[number] => {
  const width = [...value].reduce((sum, c) => sum + widthOf(c), 0)

  return FIGURE_STEPS.find((step) => width <= step) ?? 6.6
}
