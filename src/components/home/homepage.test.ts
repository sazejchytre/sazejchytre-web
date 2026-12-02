/**
 * The rendered public homepage: honest states, working links, no
 * demonstration data. Rendered to HTML in a child process that loads TSX.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'node:test'

import { DEMO_DATASET } from '../../lib/design/demo/fixture.ts'
import { isPublicLink } from './link-target.test-support.ts'
import { HOME_COPY } from './home-copy.ts'

const RECORD = `
  const summary = {
    settled: 3, won: 1, lost: 1, returned: 1, decided: 2,
    profitHundredths: -40, stakedUnits: 2, roiBasisPoints: -2000,
    hitRateBasisPoints: 5000, averageOddsThousandths: 1855,
    drawdownHundredths: 100, longestLosingRun: null,
    since: new Date('2026-11-01T10:00:00Z'),
    updatedAt: new Date('2026-11-03T21:05:00Z'),
    series: [0, 60, -40, -40],
  }
  const recent = [
    { id: '3', publishedAt: new Date('2026-11-03T10:00:00Z'), matches: ['Alfa – Beta'], pick: null, outcome: 'LOST', profitHundredths: -100 },
    { id: '2', publishedAt: new Date('2026-11-02T10:00:00Z'), matches: ['Gama – Delta', 'Eta – Théta', 'Jota – Kapa'], pick: { label: '1X2 domácí', oddsThousandths: 1600 }, outcome: 'WON', profitHundredths: 60 },
    { id: '1', publishedAt: new Date('2026-11-01T10:00:00Z'), matches: ['Lambda – Mí'], pick: { label: '1X2 remíza', oddsThousandths: 3200 }, outcome: 'VOID', profitHundredths: 0 },
  ]
  const freeTip = { slug: 'alfa-beta', publishedAt: new Date('2026-11-02T10:00:00Z'), fromYesterday: false, matches: ['Gama – Delta'], picks: ['1X2 domácí'], oddsThousandths: 1600, outcome: 'WON', profitHundredths: 60 }
`

const render = (state: string): string =>
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
        import { renderToStaticMarkup } from 'react-dom/server'
        import { createElement } from 'react'
        import { HomepageView } from './src/components/home/HomepageView.tsx'
        ${RECORD}
        process.stdout.write(renderToStaticMarkup(createElement(HomepageView, { state: ${state} })))
      `,
    ],
    { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )

const PAGES = {
  ready: render(`{ status: 'ready', data: { summary, recent, freeTip } }`),
  empty: render(
    `{ status: 'ready', data: { summary: null, recent: [], freeTip: null } }`,
  ),
  unavailable: render(`{ status: 'unavailable' }`),
}

const count = (html: string, text: string): number =>
  html.split(text).length - 1

describe('the homepage with a record', () => {
  const html = PAGES.ready

  it('shows the losses with the same row as the wins', () => {
    assert.equal(count(html, 'class="v3-row"'), 3)
    assert.ok(html.includes('Prohra'))
    assert.ok(html.includes('Výhra'))
    assert.ok(html.includes('Vráceno'))
  })

  it('shows neither pick nor odds of a row that is still delayed', () => {
    const row = html.slice(
      html.indexOf('Alfa – Beta'),
      html.indexOf('Gama – Delta'),
    )

    assert.ok(row.includes(HOME_COPY.results.delayed))
    assert.ok(/v3-cell--odds">–</.test(row))
  })

  it('says that a small sample is small', () => {
    assert.ok(html.includes(HOME_COPY.smallSample(3)))
  })

  it('counts several matches in Czech', () => {
    assert.ok(html.includes('Gama – Delta a 2 další zápasy'))
  })

  it('leaves out the losing run it was not given', () => {
    assert.equal(count(html, 'class="v3-kpi"'), 3)
    assert.equal(html.includes('Série proher'), false)
  })

  it('colours a loss as a loss', () => {
    assert.ok(html.includes('v3-dash__figure--loss'))
  })
})

describe('the homepage without figures', () => {
  it('is honest when nothing is settled, and shows no figure', () => {
    const html = PAGES.empty

    assert.ok(count(html, 'data-home-state="empty"') >= 3)
    assert.ok(html.includes(HOME_COPY.hero.noRecord))
    assert.ok(html.includes(HOME_COPY.freeTip.none))
    assert.equal(html.includes('<table'), false)
    assert.equal(html.includes('v3-chart'), false)
    assert.equal(/\d %/.test(html), false)
    assert.equal(/\d j\./.test(html), false)
  })

  it('says when the record could not be read, and does not call it empty', () => {
    const html = PAGES.unavailable

    assert.ok(count(html, 'data-home-state="unavailable"') >= 3)
    assert.equal(html.includes('data-home-state="empty"'), false)
    assert.equal(html.includes(HOME_COPY.hero.noRecord), false)
    assert.equal(/\d %/.test(html), false)
  })
})

for (const [state, html] of Object.entries(PAGES)) {
  describe(`every state: ${state}`, () => {
    it('has one h1 and no skipped heading level', () => {
      const levels = [...html.matchAll(/<h([1-6])[\s>]/g)].map((m) =>
        Number(m[1]),
      )

      assert.equal(levels.filter((level) => level === 1).length, 1)
      assert.equal(levels[0], 1)
      levels.forEach((level, index) => {
        assert.ok(level - (levels[index - 1] ?? 0) <= 1, levels.join(','))
      })
    })

    it('links only to public pages, and every link goes somewhere', () => {
      const anchors = [...html.matchAll(/<a\b([^>]*)>/g)].map((m) => m[1] ?? '')

      assert.ok(anchors.length > 5)

      for (const anchor of anchors) {
        const href = /href="([^"]+)"/.exec(anchor)?.[1]

        assert.ok(href, `a link without a destination: ${anchor}`)
        assert.ok(isPublicLink(href), `not a public page: ${href}`)
      }
    })

    it('contains no demonstration data and no demonstration banner', () => {
      assert.equal(html.includes('data-demo-banner'), false)
      assert.equal(html.includes(DEMO_DATASET.fixtureId), false)

      for (const row of DEMO_DATASET.recent) {
        assert.equal(html.includes(row.match), false, row.match)
      }
    })

    it('offers nothing that is switched off', () => {
      for (const path of [
        '/registrace',
        '/prihlaseni',
        '/predplatne',
        '/ucet',
      ]) {
        assert.equal(html.includes(`href="${path}`), false, path)
      }
      assert.equal(html.includes('<form'), false)
      assert.equal(html.includes('#novinky'), false)
    })
  })
}
