/**
 * No price pushes its page sideways or is cut off by its card (DESIGN.md rule
 * 18, WCAG 1.4.10), measured in a real browser.
 *
 * The homepage and the pricing page draw their prices with `TierCards`, inside
 * the same `page-shell page-gutter`. That is what is rendered here, for the
 * D-006 prices, the seeded monthly and yearly prices and one far longer.
 *
 * `TierCards` asks the launch gate whether to draw its purchase button, so it
 * reads the server environment. It gets the synthetic one, complete and with
 * the launch mode named, whatever the shell running the tests holds. Measured
 * in FULL, the mode that draws the most.
 *
 * The card hides its overflow, so a price can lose its currency while
 * `scrollWidth` still looks right. The text itself is measured, and the page
 * width as well.
 */
import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  measureInBrowser,
  pageDocument,
  renderMarkup,
} from '../../lib/design/browser-harness.ts'
import type { LaunchMode } from '../../lib/launch-gate/modes.ts'
import { PLACEHOLDER_ENV } from '../../lib/launch-gate/test-fixtures.ts'

/** Every width of the narrow band, and the wider ones the layout changes at. */
const WIDTHS = [
  ...Array.from({ length: 111 }, (_, i) => 320 + i),
  480,
  640,
  768,
  1023,
  1024,
  1100,
  1279,
  1280,
  1440,
  1920,
]

/** Minor units. */
const VARIANTS = {
  'D-006': { interval: 'MONTH', amounts: [39900, 29900] },
  'seeded monthly': { interval: 'MONTH', amounts: [34900, 79900, 189000] },
  'seeded yearly': { interval: 'YEAR', amounts: [349000, 799000, 1890000] },
  'very long': { interval: 'MONTH', amounts: [1234567800] },
} as const

type Variant = keyof typeof VARIANTS

const markup = (mode: LaunchMode): string =>
  renderMarkup(
    `
    import { renderToStaticMarkup } from 'react-dom/server'
    import { createElement as h } from 'react'
    import { TierCards } from './src/components/pricing/TierCards.tsx'
    const labels = {
      recommended: 'Doporučeno', perMonth: '/ měsíc', perYear: '/ rok',
      yearlySaving: (a) => 'Ušetříte ' + a + ' za rok',
      yearlyEquivalent: (a) => 'Odpovídá ' + a + ' měsíčně',
      featuresHeading: 'Co je v předplatném', cta: 'Získat přístup',
      vatNote: 'Ceny jsou konečné.', unavailable: '',
      featureLabel: () => 'Tipy hned při zveřejnění',
    }
    const codes = ['START', 'PRO', 'INSIDER']
    const sets = ${JSON.stringify(VARIANTS)}
    process.stdout.write(renderToStaticMarkup(
      Object.entries(sets).map(([name, { interval, amounts }]) =>
        h('div', { key: name, 'data-variant': name, className: 'page-shell page-gutter' },
          h(TierCards, {
            interval, labels,
            tiers: amounts.map((amountMinor, i) => {
              const price = { interval, amountMinor, currency: 'CZK', providerPriceId: null }
              const monthly = interval === 'MONTH' ? price : { ...price, interval: 'MONTH', amountMinor: amountMinor / 10 }
              return {
                code: codes[i], name: codes[i], description: null, sortOrder: i,
                features: ['TIPS_REALTIME'], monthly, yearly: interval === 'YEAR' ? price : null,
              }
            }),
          }))),
    ))
  `,
    { ...PLACEHOLDER_ENV, LAUNCH_MODE: mode },
  )

type Price = {
  variant: Variant
  text: string
  fontSize: number
  lines: number
  left: number
  right: number
  bottom: number
  box: { left: number; right: number; bottom: number }
  /** Content width of the card. */
  column: number
}
type State = {
  width: number
  theme: string
  scrollbar: boolean
  edge: number
  pageWidth: number
  clientWidth: number
  cards: number[]
  prices: Price[]
}
type Report = {
  fonts: Record<string, boolean>
  states: State[]
  spaced: State[]
  controls: { fullSize: State[]; natural: State[] }
}

const MEASUREMENT = String.raw`
  const measure = (width, theme, scrollbar) => {
    const edge = setViewport(width, theme, scrollbar)
    const root = doc.documentElement
    return {
      width, theme, scrollbar, edge,
      pageWidth: root.scrollWidth,
      clientWidth: root.clientWidth,
      cards: [...doc.querySelectorAll('[data-variant] > ul > li > div')].map((c) => c.getBoundingClientRect().right),
      prices: [...doc.querySelectorAll('.text-price')].map((el) => {
        const rects = boxes(el)
        const card = el.closest('li').firstElementChild
        const style = win.getComputedStyle(card)
        const r = card.getBoundingClientRect()
        return {
          variant: el.closest('[data-variant]').dataset.variant,
          text: el.textContent,
          fontSize: parseFloat(win.getComputedStyle(el).fontSize),
          lines: new Set(rects.map((b) => Math.round(b.top))).size,
          left: Math.min(...rects.map((b) => b.left)),
          right: Math.max(...rects.map((b) => b.right)),
          bottom: Math.max(...rects.map((b) => b.bottom)),
          // What overflow: hidden cuts at: inside the border.
          box: { left: r.left + parseFloat(style.borderLeftWidth), right: r.right - parseFloat(style.borderRightWidth), bottom: r.bottom },
          column: card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        }
      }),
    }
  }
  const all = (widths) => widths.flatMap((width) => ['dark', 'light'].flatMap((theme) =>
    [false, true].map((scrollbar) => measure(width, theme, scrollbar))))
  const withStyle = (css, run) => {
    const style = doc.createElement('style')
    style.textContent = css
    doc.head.append(style)
    const result = run()
    style.remove()
    return result
  }
  return {
    fonts,
    states: all(WIDTHS),
    spaced: withStyle(
      '*{line-height:1.5!important;letter-spacing:0.12em!important;word-spacing:0.16em!important}p{margin-bottom:2em!important}',
      () => all(WIDTHS),
    ),
    // The two ways the prices failed before the fix.
    controls: {
      fullSize: withStyle('.text-price{font-size:var(--text-data-xl)!important;overflow-wrap:normal!important;max-width:none!important}', () => all([320, 1440])),
      natural: withStyle('[data-variant] li p{container-type:normal!important}.text-price{font-size:var(--text-data-xl)!important;overflow-wrap:normal!important;max-width:none!important}', () => all([320])),
    },
  }
`

const problems = (state: State): string[] => {
  const at = `${String(state.width)}px ${state.theme}${state.scrollbar ? ' +scrollbar' : ''}`
  const found: string[] = []

  if (state.pageWidth > state.clientWidth) {
    found.push(
      `${at}: the page is ${String(state.pageWidth - state.clientWidth)}px too wide`,
    )
  }
  for (const right of state.cards) {
    if (right > state.edge + 0.5) found.push(`${at}: a card leaves the page`)
  }
  for (const p of state.prices) {
    if (
      p.left < p.box.left ||
      p.right > p.box.right ||
      p.bottom > p.box.bottom
    ) {
      found.push(`${at}: "${p.text}" (${p.variant}) is cut off by its card`)
    }
  }
  return found
}

const isOrdinary = (p: Price) => p.variant !== 'very long'

describe('prices stay whole, inside their cards and inside the page', () => {
  let html: string
  let report: Report
  let fallback: Report

  before(async () => {
    html = markup('FULL')
    report = await measureInBrowser<Report>(
      await pageDocument(html),
      { WIDTHS },
      MEASUREMENT,
    )
    // A wide font on purpose: the platform fallback differs per machine.
    fallback = await measureInBrowser<Report>(
      await pageDocument(html, {
        webFonts: false,
        css: '*{font-family:Verdana,"DejaVu Sans",sans-serif!important}',
      }),
      { WIDTHS },
      MEASUREMENT,
    )
  })

  it('is what both public pages draw their prices with', () => {
    for (const page of ['page.tsx', 'cenik/page.tsx']) {
      const source = readFileSync(`src/app/(frontend)/${page}`, 'utf8')
      assert.match(source, /<TierCards/, page)
      assert.match(source, /page-shell page-gutter/, page)
    }
  })

  it('draws the purchase button in FULL only, and the prices in every mode', () => {
    const button =
      /<div><a [^>]*href="\/predplatne\?[^>]*>Získat přístup<\/a><\/div>/g
    const count = Object.values(VARIANTS).flatMap((v) => v.amounts).length

    assert.equal(html.match(button)?.length, count)

    // Nothing else depends on the mode, so what is measured below holds in
    // the other two as well.
    for (const mode of ['PRIVATE', 'INFORMATIONAL'] as const) {
      assert.equal(markup(mode), html.replace(button, ''), mode)
    }
  })

  it('measures every price at every width, in both themes', () => {
    const count = Object.values(VARIANTS).flatMap((v) => v.amounts).length

    assert.deepEqual(report.fonts, { archivo: true, geist: true, mono: true })
    assert.equal(report.states.length, WIDTHS.length * 4)
    for (const state of report.states) {
      assert.equal(state.prices.length, count)
      assert.equal(state.cards.length, count)
      assert.equal(state.clientWidth, state.width)
      for (const p of state.prices) assert.match(p.text, /\d,\d{2}\sKč$/u)
    }
  })

  it('never pushes the page sideways and never cuts a price off', () => {
    assert.deepEqual(report.states.flatMap(problems), [])
  })

  it('draws every ordinary price on one line', () => {
    for (const state of report.states) {
      for (const p of state.prices.filter(isOrdinary)) {
        assert.equal(p.lines, 1, `${p.text} at ${String(state.width)}px`)
      }
    }
  })

  it('keeps the approved size of the D-006 prices wherever they fit', () => {
    for (const state of report.states) {
      for (const p of state.prices.filter((q) => q.variant === 'D-006')) {
        const at = `${p.text} at ${String(state.width)}px, column ${String(p.column)}`
        const full = state.width >= 1280 ? 72 : 56

        // The line is the column and 8px of the card's padding.
        if (p.column + 8 >= full * 4.7) assert.equal(p.fontSize, full, at)
        else assert.ok(p.fontSize >= 40 && p.fontSize < full, at)
      }
    }

    const at = (width: number) =>
      report.states
        .filter((s) => s.width === width)
        .flatMap((s) => s.prices)
        .filter((p) => p.variant === 'D-006')
        .map((p) => p.fontSize)
    assert.deepEqual([...new Set(at(390))], [56])
    assert.deepEqual([...new Set(at(1440))], [72])
  })

  it('loses nothing under WCAG 1.4.12 text spacing or a wide fallback font', () => {
    for (const states of [report.spaced, fallback.states, fallback.spaced]) {
      assert.equal(states.length, WIDTHS.length * 4)
      assert.deepEqual(states.flatMap(problems), [])
    }
  })

  it('catches both faults when the fitting is taken away', () => {
    const cut = report.controls.fullSize.flatMap(problems)
    const wide = report.controls.natural.flatMap(problems)

    assert.ok(
      cut.some((p) => p.startsWith('1440px') && p.includes('cut off')),
      cut.join('; '),
    )
    assert.ok(
      wide.some((p) => p.startsWith('320px') && p.includes('too wide')),
      wide.join('; '),
    )
  })
})
