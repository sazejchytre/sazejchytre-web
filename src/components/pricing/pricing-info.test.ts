/**
 * The informational price list: the planned prices of D-006, nothing to buy,
 * no obsolete plan. Rendered to HTML in a child process that loads TSX.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

import {
  measureInBrowser,
  pageDocument,
} from '../../lib/design/browser-harness.ts'
import { PRICING_COPY } from './pricing-copy.ts'

const html = execFileSync(
  process.execPath,
  [
    '--import',
    'tsx',
    '--input-type=module',
    '--eval',
    `
      import { renderToStaticMarkup } from 'react-dom/server'
      import { createElement } from 'react'
      import { PricingInfo } from './src/components/pricing/PricingInfo.tsx'
      process.stdout.write(renderToStaticMarkup(createElement(PricingInfo, { heading: 'Ceník', vatNote: 'DPH' })))
    `,
  ],
  { cwd: process.cwd(), encoding: 'utf8' },
)

const text = html.replace(/<[^>]*>/gu, ' ')

describe('the informational price list', () => {
  it('shows the two planned monthly prices of one subscription', () => {
    assert.deepEqual(text.match(/\d[\d ]* Kč/gu), ['399 Kč', '299 Kč'])
    assert.equal((text.match(/měsíčně/gu) ?? []).length, 2)
    assert.equal((text.match(/Plánovaná/gu) ?? []).length, 2)
  })

  it('says that the service is being prepared', () => {
    assert.match(text, /Připravujeme/u)
    assert.match(text, /zatím nejde objednat/u)
    assert.match(PRICING_COPY.metaDescription, /zatím se nedá objednat/u)
  })

  it('offers no way to order', () => {
    assert.doesNotMatch(html, /<(form|input|button)\b/u)
    assert.deepEqual(
      [...html.matchAll(/href="([^"]*)"/gu)].map((match) => match[1]),
      ['/historie'],
    )
  })

  it('names no obsolete plan and no founding place', () => {
    for (const copy of [text, PRICING_COPY.metaDescription]) {
      assert.doesNotMatch(copy, /\b(Start|Pro|Insider)\b(?!\s+zakl)/u)
      assert.doesNotMatch(copy, /zbýv|poslední|voln|míst|\b100\b|prvních/iu)
    }
  })

  it('reads no plan from the database', () => {
    const page = readFileSync(
      path.join(process.cwd(), 'src/app/(frontend)/cenik/page.tsx'),
      'utf8',
    )

    assert.doesNotMatch(page, /pricing-loader|TierCards|getPayload/u)
  })
})

const WIDTHS = [
  ...Array.from({ length: 111 }, (_, i) => 320 + i),
  639,
  640,
  768,
  1023,
  1024,
  1280,
  1440,
  1920,
]

/** Wider text than the design: WCAG 1.4.12. */
const SPACING =
  '*{line-height:1.5!important;letter-spacing:0.12em!important;word-spacing:0.16em!important}p{margin-bottom:2em!important}'

const MEASUREMENT = String.raw`
  const at = (width, theme, scrollbar) => {
    const edge = setViewport(width, theme, scrollbar)
    const prices = [...doc.querySelectorAll('dd > span:first-child > span:first-child')]
    const right = Math.max(...textNodes(doc.body).flatMap((n) => boxes(n)).map((r) => r.right))
    return {
      at: width + 'px ' + theme + (scrollbar ? ' +scrollbar' : ''),
      wide: doc.documentElement.scrollWidth - doc.documentElement.clientWidth,
      outside: right - edge,
      texts: prices.map((p) => p.textContent),
      lines: prices.map((p) => boxes(p).length),
      left: prices.map((p) => p.closest('dl > div').getBoundingClientRect().right - boxes(p)[0].right),
    }
  }
  const all = () => WIDTHS.flatMap((w) => ['dark', 'light'].flatMap((t) => [false, true].map((s) => at(w, t, s))))
  const plain = all()
  const style = doc.createElement('style')
  style.textContent = CSS
  doc.head.append(style)
  return { fonts, plain, spaced: all() }
`

type State = {
  at: string
  wide: number
  outside: number
  texts: string[]
  lines: number[]
  left: number[]
}

describe('the prices on the price list, in a browser', () => {
  const page = `<div class="page-shell page-gutter flex flex-col gap-10 py-10">${html}</div>`

  const measure = async (options: { webFonts?: boolean; css?: string }) =>
    measureInBrowser<{
      fonts: Record<string, boolean>
      plain: State[]
      spaced: State[]
    }>(await pageDocument(page, options), { WIDTHS, CSS: SPACING }, MEASUREMENT)

  const check = (states: readonly State[]) => {
    assert.equal(states.length, WIDTHS.length * 4)
    for (const state of states) {
      assert.deepEqual(state.texts, ['399 Kč', '299 Kč'], state.at)
      assert.deepEqual(state.lines, [1, 1], state.at)
      assert.ok(state.wide <= 0, `${state.at}: the page is too wide`)
      assert.ok(state.outside <= 0.5, `${state.at}: text leaves the page`)
      for (const room of state.left) {
        assert.ok(room >= -0.5, `${state.at}: a price leaves its column`)
      }
    }
  }

  it('stay whole on one line, inside their column and the page', async () => {
    const report = await measure({})

    assert.deepEqual(report.fonts, { archivo: true, geist: true, mono: true })
    check(report.plain)
    check(report.spaced)
  })

  it('stay whole with a wide fallback font', async () => {
    const report = await measure({
      webFonts: false,
      css: '*{font-family:Verdana,"DejaVu Sans",sans-serif!important}',
    })

    check(report.plain)
    check(report.spaced)
  })

  it('a price that is too long is noticed', async () => {
    const long = page.replace('399 Kč', '399 000 000 000 000 Kč')
    const report = await measureInBrowser<{ plain: State[] }>(
      await pageDocument(long),
      { WIDTHS: [320], CSS: SPACING },
      MEASUREMENT,
    )

    assert.ok(
      report.plain.some((state) => state.left.some((room) => room < -0.5)),
    )
  })

  it('are inside the page gutter that is measured here', () => {
    const source = readFileSync(
      path.join(process.cwd(), 'src/app/(frontend)/cenik/page.tsx'),
      'utf8',
    )

    assert.match(
      source,
      /page-shell page-gutter flex flex-col gap-10 py-10">\s*<PricingInfo/u,
    )
  })
})
