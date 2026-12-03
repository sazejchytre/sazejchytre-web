/**
 * Text spacing (WCAG 2.1 SC 1.4.12), measured on the rendered page.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE OVERRIDE
 *
 * All four values of the success criterion at once, as a user style sheet
 * would set them, and nothing else changed:
 *
 *   line height 1.5, letter spacing 0.12em, word spacing 0.16em, and 2em
 *   after every paragraph.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHAT IS CHECKED, AND WHERE
 *
 * With the override, and without it, `layout-inspection.ts` looks for text
 * that is clipped, spills out of a visible box or overlaps other text or a
 * control; with it, nothing visible before may be gone. Every integer width
 * from 320 to 390px and representative tablet and desktop widths, with and
 * without a classic scrollbar. The light theme (which changes no geometry)
 * and the open mobile navigation are checked at representative widths. The
 * fallback fonts, a wide fallback font and the focused skip link are checked
 * too.
 *
 * Three injected faults (a clipping box, an overlap, a removed paragraph)
 * prove that each kind of check can fail.
 */
import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  measureInBrowser,
  previewDocument,
} from '../../../../lib/design/browser-harness.ts'
import {
  INSPECTION,
  type Inspection,
} from '../../../../lib/design/layout-inspection.ts'

const SPACING =
  '*{line-height:1.5!important;letter-spacing:0.12em!important;word-spacing:0.16em!important}p{margin-bottom:2em!important}'

const NARROW = Array.from({ length: 71 }, (_, i) => 320 + i)
const WIDE = [
  414, 480, 600, 767, 768, 900, 1023, 1024, 1279, 1280, 1281, 1287, 1288, 1366,
  1440, 1920,
]
/** Where the light theme and the open menu are also checked. */
const REPRESENTATIVE = [
  320, 343, 367, 368, 390, 414, 767, 768, 1024, 1279, 1280, 1440, 1920,
]
/** Fallback fonts are platform dependent; representative widths. */
const FALLBACK_WIDTHS = [320, 344, 360, 368, 390, 768, 1024, 1280, 1440]
const SKIP_LINK_WIDTHS = [320, 390, 1440]
/**
 * A font as wide as the widest platform fallback (Verdana, or DejaVu Sans on
 * Linux), so that the layout's tolerance for wide fallbacks does not depend on
 * which fonts a machine happens to have.
 */
const WIDE_FONT =
  '.v3 *{font-family:Verdana,"DejaVu Sans",sans-serif!important}'
/** The mobile navigation exists below this width. */
const DESKTOP = 1280

const FAULTS = {
  clipping:
    '.v3 .v3-hero__lead{height:12px!important;overflow:hidden!important}',
  overlap: '.v3 .v3-hero__lead{margin-top:-90px!important}',
  loss: '.v3 .v3-hero__disclaimer{display:none!important}',
}

type State = {
  width: number
  theme: string
  scrollbar: boolean
  menu: boolean
}
type Pair = { state: State; normal: Inspection; spaced: Inspection }
type Report = {
  fonts: Record<string, boolean>
  pairs: Pair[]
  skipLink: {
    width: number
    spaced: boolean
    focused: boolean
    problems: string[]
  }[]
  /** Computed values on sample elements with the override applied. */
  applied: Record<string, number>
  faults: Record<keyof typeof FAULTS, Inspection>
  faultBase: Inspection
}

const MEASUREMENT = String.raw`
const override = doc.createElement('style')
const fault = doc.createElement('style')
doc.head.append(override, fault)
const menu = doc.querySelector('.v3-menu')
const state = (s, spaced, css = '') => {
  const edge = setViewport(s.width, s.theme, s.scrollbar)
  override.textContent = FONT + (spaced ? SPACING : '')
  fault.textContent = css
  menu.hidden = !s.menu
  doc.documentElement.getBoundingClientRect()
  return inspect(edge)
}

const pairs = []
const check = (s) => pairs.push({ state: s, normal: state(s, false), spaced: state(s, true) })
for (const scrollbar of [false, true]) {
  // Themes do not change geometry: every width once, both themes where it
  // matters, and the open menu below the desktop band.
  for (const width of WIDTHS) check({ width, theme: 'dark', scrollbar, menu: false })
  for (const width of REPRESENTATIVE.filter((w) => WIDTHS.includes(w))) {
    check({ width, theme: 'light', scrollbar, menu: false })
    if (width < DESKTOP) {
      for (const theme of ['dark', 'light']) check({ width, theme, scrollbar, menu: true })
    }
  }
}

const base = { width: 390, theme: 'dark', scrollbar: false, menu: false }
const faultBase = state(base, true)
const faults = {}
for (const [name, css] of Object.entries(FAULTS)) faults[name] = state(base, true, css)

state(base, true)
const sample = (selector, property) => {
  const element = doc.querySelector(selector)
  return parseFloat(win.getComputedStyle(element)[property]) / parseFloat(win.getComputedStyle(element).fontSize)
}
const applied = {
  lineHeight: sample('.v3-h1', 'lineHeight'),
  letterSpacing: sample('.v3-h1', 'letterSpacing'),
  wordSpacing: sample('.v3-h1', 'wordSpacing'),
  paragraphSpacing: sample('p.v3-hero__lead', 'marginBottom'),
}

// The skip link is drawn over the page while it has focus, so it is checked
// against the viewport and its own box only.
const link = doc.querySelector('.v3 > .sr-only-focusable')
const skipLink = []
for (const width of SKIP_LINK_WIDTHS) {
  for (const spaced of [false, true]) {
    const edge = setViewport(width, 'dark', false)
    override.textContent = FONT + (spaced ? SPACING : '')
    fault.textContent = ''
    frame.focus()
    link.focus()
    const box = link.getBoundingClientRect()
    const problems = []
    for (const node of textNodes(link)) {
      for (const r of boxes(node)) {
        if (r.left < -1 || r.right > edge + 1 || r.top < -1) problems.push('outside the viewport')
        if (r.left < box.left - 1 || r.right > box.right + 1 || r.top < box.top - 1 || r.bottom > box.bottom + 1) problems.push('outside its box')
      }
    }
    skipLink.push({ width, spaced, focused: win.getComputedStyle(link).position === 'absolute' && box.width > 1, problems })
    link.blur()
  }
}

return { fonts, pairs, skipLink, applied, faults, faultBase }
`

const where = ({ width, theme, scrollbar, menu }: State): string =>
  `${String(width)}px ${theme}${scrollbar ? ' +scrollbar' : ''}${menu ? ' menu' : ''}`

/** `problem -> where it happens`, short enough to read when it fails. */
const summarise = (
  pairs: readonly Pair[],
  pick: (pair: Pair) => readonly string[],
): string[] => {
  const found = new Map<string, string[]>()

  for (const pair of pairs) {
    for (const problem of pick(pair)) {
      const places = found.get(problem) ?? []

      places.push(where(pair.state))
      found.set(problem, places)
    }
  }

  return [...found].map(
    ([problem, places]) =>
      `${problem} [${String(places.length)} states: ${places.slice(0, 3).join('; ')}]`,
  )
}

/** What was visible without the override and is not with it. */
const lost = ({ normal, spaced }: Pair): string[] => {
  const missing = (before: number[], after: number[], kind: string) =>
    before
      .filter((i) => !after.includes(i))
      .map((i) => `${kind} ${String(i)} gone`)

  return [
    ...missing(normal.text, spaced.text, 'text'),
    ...missing(normal.controls, spaced.controls, 'control'),
    ...(normal.content === spaced.content ? [] : ['page text changed']),
  ]
}

const run = async (webFonts: boolean, widths: number[], font = '') =>
  measureInBrowser<Report>(
    await previewDocument({ webFonts }),
    {
      WIDTHS: widths,
      REPRESENTATIVE,
      SPACING,
      FONT: font,
      FAULTS,
      DESKTOP,
      SKIP_LINK_WIDTHS,
    },
    `${INSPECTION}\n${MEASUREMENT}`,
  )

describe('text spacing overrides lose no content (WCAG 1.4.12)', () => {
  let web: Report
  let fallback: Report
  let wide: Report

  before(async () => {
    web = await run(true, [...NARROW, ...WIDE])
    fallback = await run(false, FALLBACK_WIDTHS)
    wide = await run(false, FALLBACK_WIDTHS, WIDE_FONT)
  })

  it('applies all four spacing values at once', () => {
    assert.deepEqual(web.fonts, { archivo: true, geist: true, mono: true })

    for (const [name, expected] of Object.entries({
      lineHeight: 1.5,
      letterSpacing: 0.12,
      wordSpacing: 0.16,
      paragraphSpacing: 2,
    })) {
      const actual = web.applied[name] as number

      assert.ok(Math.abs(actual - expected) < 0.01, `${name} ${String(actual)}`)
    }
  })

  it('covers the widths, themes, scrollbar and menu states', () => {
    const widths = [...NARROW, ...WIDE]
    const menus = REPRESENTATIVE.filter((width) => width < DESKTOP)
    // Per scrollbar state: every width, the light theme at the
    // representative ones, and the open menu in both themes below desktop.
    const each = widths.length + REPRESENTATIVE.length + 2 * menus.length

    assert.ok(REPRESENTATIVE.every((width) => widths.includes(width)))
    assert.equal(web.pairs.length, 2 * each)
    for (const pair of web.pairs) {
      assert.ok(pair.normal.text.length > 80, where(pair.state))
      assert.ok(pair.normal.controls.length > 15, where(pair.state))
    }
  })

  it('clips, spills and overlaps nothing without the override', () => {
    assert.deepEqual(
      summarise(web.pairs, (pair) => pair.normal.problems),
      [],
    )
  })

  it('breaks no figure across lines without the override', () => {
    assert.deepEqual(
      summarise(web.pairs, (pair) => pair.normal.split),
      [],
    )
    assert.deepEqual(
      summarise(fallback.pairs, (pair) => pair.normal.split),
      [],
    )
    // The wide font is wider than any real fallback, so the largest figures
    // may have to wrap in it. A tile can make room instead, and must.
    assert.deepEqual(
      summarise(wide.pairs, (pair) =>
        pair.normal.split.filter((entry) => entry.startsWith('.v3-kpi')),
      ),
      [],
    )
  })

  it('clips, spills and overlaps nothing with the override', () => {
    assert.deepEqual(
      summarise(web.pairs, (pair) => pair.spaced.problems),
      [],
    )
  })

  it('keeps every text and control visible with the override', () => {
    assert.deepEqual(summarise(web.pairs, lost), [])
  })

  it('holds with the fallback fonts, with and without the override', () => {
    assert.deepEqual(fallback.fonts, {
      archivo: false,
      geist: false,
      mono: false,
    })
    assert.deepEqual(
      summarise(fallback.pairs, (pair) => pair.normal.problems),
      [],
    )
    assert.deepEqual(
      summarise(fallback.pairs, (pair) => pair.spaced.problems),
      [],
    )
    assert.deepEqual(summarise(fallback.pairs, lost), [])
  })

  it('holds with a wide fallback font, with and without the override', () => {
    assert.deepEqual(
      summarise(wide.pairs, (pair) => pair.normal.problems),
      [],
    )
    assert.deepEqual(
      summarise(wide.pairs, (pair) => pair.spaced.problems),
      [],
    )
    assert.deepEqual(summarise(wide.pairs, lost), [])
  })

  it('keeps the focused skip link whole', () => {
    assert.equal(web.skipLink.length, SKIP_LINK_WIDTHS.length * 2)

    for (const entry of web.skipLink) {
      const at = `${String(entry.width)}px spaced=${String(entry.spaced)}`

      assert.ok(entry.focused, `${at}: the link did not take focus`)
      assert.deepEqual(entry.problems, [], at)
    }
  })

  for (const [fault, kind] of [
    ['clipping', 'clipped:'],
    ['overlap', 'overlaps:'],
  ] as const) {
    it(`reports an injected ${fault} fault`, () => {
      const base = new Set(web.faultBase.problems)
      const added = web.faults[fault].problems.filter((p) => !base.has(p))

      assert.ok(
        added.some((p) => p.startsWith(kind) && p.includes('.v3-hero__lead')),
        `not reported: ${added.join('; ')}`,
      )
    })
  }

  it('reports injected content loss', () => {
    const gone = lost({
      state: web.pairs[0]!.state,
      normal: web.faultBase,
      spaced: web.faults.loss,
    })

    assert.ok(
      gone.some((entry) => entry.startsWith('text ')),
      gone.join('; '),
    )
  })
})
