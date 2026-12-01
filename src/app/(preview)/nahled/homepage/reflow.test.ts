/**
 * Reflow from 320px (DESIGN.md rule 18, WCAG 1.4.10), measured on rendered
 * text in a real browser.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHY `scrollWidth` IS NOT ENOUGH
 *
 * `.v3` sets `overflow-x: clip`. A word that is wider than its column is then
 * cut off without producing a scrollbar, so `scrollWidth` still equals the
 * viewport and a "no horizontal scroll" check passes while letters are
 * missing. This file measures where the glyph boxes actually are: it takes a
 * `Range` over every text node and compares its rectangles with the column
 * and with the viewport.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * HOW
 *
 * `browser-harness.ts` renders the page and drives a headless Chromium (see
 * there for what is loaded and which browsers are found). Both themes; one
 * pass with the whole viewport and one with a classic scrollbar's width
 * taken from it.
 *
 * The last check restores the 36px headline at 320px and expects the same
 * measurement to report it, so a measurement that cannot fail is caught.
 */
import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  measureInBrowser,
  previewDocument,
} from '../../../../lib/design/browser-harness.ts'
import { COPY } from './copy.ts'

/** Every integer width of the narrow mobile band. */
const NARROW = Array.from({ length: 71 }, (_, i) => 320 + i)
/** Wider widths, to show that the rest of the layout is untouched. */
const WIDE = [480, 767, 768, 1024, 1280, 1440]
/** Below this column width the headline scales with it (homepage.css). */
const SCALES_BELOW_COLUMN = 320

/* -------------------------------------------------------------------------- */
/* The measurement, which runs in the browser                                 */
/* -------------------------------------------------------------------------- */

type Line = { text: string; boxes: number; left: number; right: number }
type Measurement = {
  width: number
  theme: string
  scrollbar: boolean
  innerWidth: number
  clientWidth: number
  /** Right edge of the usable viewport. */
  edge: number
  fontSize: number
  lineHeight: number
  column: { left: number; right: number }
  headline: string
  lines: Line[]
  /** Visible text that leaves the viewport, anywhere on the page. */
  outside: { text: string; left: number; right: number }[]
}
type Report = {
  fonts: Record<string, boolean>
  measurements: Measurement[]
  control: Measurement
}

const MEASUREMENT = String.raw`
  const measure = (width, theme, scrollbar) => {
    const edge = setViewport(width, theme, scrollbar)
    const root = doc.documentElement
    const h1 = doc.querySelector('.v3-h1')
    const style = win.getComputedStyle(h1)
    const column = h1.closest('.v3-hero__text').getBoundingClientRect()
    const lines = textNodes(h1).map((node) => {
      const rects = boxes(node)
      return {
        text: node.textContent,
        boxes: new Set(rects.map((r) => Math.round(r.top))).size,
        left: Math.min(...rects.map((r) => r.left)),
        right: Math.max(...rects.map((r) => r.right)),
      }
    })
    const outside = textNodes(doc.querySelector('.v3'))
      .filter((node) => !screenReaderOnly(node))
      .flatMap((node) => boxes(node)
        .filter((r) => r.left < -0.5 || r.right > edge + 0.5)
        .map((r) => ({ text: node.textContent.slice(0, 40), left: r.left, right: r.right })))
    return {
      width, theme, scrollbar,
      innerWidth: win.innerWidth,
      clientWidth: root.clientWidth,
      edge,
      fontSize: parseFloat(style.fontSize),
      lineHeight: parseFloat(style.lineHeight),
      column: { left: column.left, right: column.right },
      headline: h1.textContent,
      lines,
      outside,
    }
  }

  const measurements = []
  for (const theme of ['dark', 'light']) {
    for (const width of WIDTHS) {
      measurements.push(measure(width, theme, false))
      if (width <= 390) measurements.push(measure(width, theme, true))
    }
  }
  const undo = doc.createElement('style')
  undo.textContent = '.v3 .v3-h1{font-size:36px;line-height:38px}'
  doc.head.append(undo)
  return { fonts, measurements, control: measure(320, 'dark', false) }
`

/* -------------------------------------------------------------------------- */
/* The rules                                                                  */
/* -------------------------------------------------------------------------- */

const HEADLINE = COPY.hero.title.join('')
const TOLERANCE = 0.5

/** What is wrong with one measurement; empty when nothing is. */
const problems = (m: Measurement): string[] => {
  const found: string[] = []
  const where = `${String(m.width)}px ${m.theme}${m.scrollbar ? ' +scrollbar' : ''}`

  if (m.headline !== HEADLINE) found.push(`${where}: headline text changed`)
  if (m.lines.length !== COPY.hero.title.length) {
    found.push(`${where}: ${String(m.lines.length)} headline lines`)
  }

  for (const line of m.lines) {
    if (line.boxes !== 1) found.push(`${where}: "${line.text}" is broken`)
    if (
      line.left < m.column.left - TOLERANCE ||
      line.right > m.column.right + TOLERANCE
    ) {
      found.push(
        `${where}: "${line.text}" ends at ${line.right.toFixed(1)}, column ends at ${m.column.right.toFixed(1)}`,
      )
    }
    if (line.right > m.edge + TOLERANCE) {
      found.push(`${where}: "${line.text}" leaves the viewport`)
    }
  }

  for (const text of m.outside) {
    found.push(
      `${where}: text outside the viewport "${text.text}" (${text.right.toFixed(1)})`,
    )
  }

  return found
}

describe('the page reflows from 320px without losing text', () => {
  let report: Report
  let measurements: Measurement[] = []
  let narrow: Measurement[] = []

  before(async () => {
    report = await measureInBrowser<Report>(
      await previewDocument(),
      { WIDTHS: [...NARROW, ...WIDE] },
      MEASUREMENT,
    )
    measurements = report.measurements
    narrow = measurements.filter((m) => m.width <= 390)
  })

  it('renders with the self-hosted fonts, at the widths asked for', () => {
    assert.deepEqual(report.fonts, { archivo: true, geist: true, mono: true })
    // 71 widths, two themes, with and without a scrollbar, plus the wide ones.
    assert.equal(narrow.length, NARROW.length * 4)
    assert.equal(measurements.length, narrow.length + WIDE.length * 2)

    for (const m of measurements) {
      assert.equal(m.innerWidth, m.width, 'the viewport was not resized')
      assert.equal(m.clientWidth, m.width, 'a real scrollbar took layout width')
    }
  })

  it('keeps every headline line whole and inside its column, 320 to 390px', () => {
    assert.deepEqual(narrow.flatMap(problems), [])
  })

  it('keeps every headline line whole and inside its column at wider widths', () => {
    // At 1280px and up the artifact's own text column is wider than the
    // container, by design; the headline is still checked against it.
    assert.deepEqual(
      measurements.filter((m) => m.width > 390).flatMap(problems),
      [],
    )
  })

  it('scales the headline only in a column under 320px, keeping 36/38', () => {
    for (const m of measurements) {
      const at = `${String(m.width)}px ${m.theme}${m.scrollbar ? ' +scrollbar' : ''}`
      const column = m.column.right - m.column.left

      if (m.width >= 1280) {
        assert.equal(m.fontSize, 80, at)
        assert.equal(m.lineHeight, 76, at)
      } else if (column >= SCALES_BELOW_COLUMN) {
        assert.equal(m.fontSize, 36, at)
        assert.equal(m.lineHeight, 38, at)
      } else {
        assert.ok(m.fontSize < 36 && m.fontSize >= 27, `${at} ${m.fontSize}`)
        assert.ok(Math.abs(m.lineHeight / m.fontSize - 38 / 36) < 0.01, at)
      }
    }
  })

  it('leaves 36/38 at 368px and up when nothing takes width from the column', () => {
    const untouched = measurements.filter(
      (m) => !m.scrollbar && m.width >= 368 && m.width < 1280,
    )

    assert.ok(untouched.length > 0)
    for (const m of untouched) assert.equal(m.fontSize, 36, String(m.width))
  })

  it('catches the clipped headline when the 36px size is restored at 320px', () => {
    const found = problems(report.control)

    assert.equal(report.control.fontSize, 36)
    assert.ok(
      found.some((problem) => problem.includes(COPY.hero.title[1])),
      `the measurement did not report the clipped word: ${found.join('; ')}`,
    )
  })
})
