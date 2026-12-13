/**
 * The history figures link to the rows they are computed from (DESIGN.md
 * rule 49), and a figure without a link renders exactly as before. Rendered to
 * HTML in a child process that loads TSX.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'node:test'

const render = (script: string): string =>
  execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', script],
    { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )

const SETUP = `
  import { renderToStaticMarkup } from 'react-dom/server'
  import { createElement as h } from 'react'
  import { TrackRecordFigures } from './src/components/history/TrackRecordFigures.tsx'
  import { Figure } from './src/components/ui/Card.tsx'
  import { figureRowsHrefs, parseArchiveQuery } from './src/lib/tips/archive.ts'
  const labels = {
    roi: 'Návratnost (ROI)', profit: 'Zisk', staked: 'Vsazeno',
    stakedNote: 'Bez vrácených tipů, sázka se u nich vrátila.',
    settled: 'Vyhodnocených tipů', won: 'Vyhraných', lost: 'Prohraných',
    void: 'Vrácených', averageOdds: 'Průměrný kurz', units: 'j.',
    rowsHint: 'Přejít na tipy',
  }
  const record = {
    settled: 18, won: 11, lost: 6, void: 1, profitHundredths: 1119,
    stakedUnits: 34, roiBasisPoints: 3291, averageOddsThousandths: 2140,
    asOf: new Date('2026-12-12T15:05:00Z'),
  }
  const links = figureRowsHrefs('/historie', parseArchiveQuery({ razeni: 'odds', smer: 'asc' }))
`

const linked = render(`${SETUP}
  process.stdout.write(renderToStaticMarkup(h(TrackRecordFigures, { record, labels, links })))
`)
const plain = render(`${SETUP}
  process.stdout.write(renderToStaticMarkup(h(TrackRecordFigures, { record, labels })))
`)
const figure = render(`${SETUP}
  process.stdout.write(renderToStaticMarkup(h(Figure, { label: 'Vyhraných', value: '12', tone: 'win' })))
`)

/** Each figure as [label, anchor] in page order. */
const anchors = [
  ...linked.matchAll(/<dt[^>]*>([^<]*)<\/dt><dd[^>]*>(<a [^>]*>.*?<\/a>)/gsu),
].map((match) => [match[1] ?? '', match[2] ?? ''] as const)

const href = (anchor: string): string =>
  (/href="([^"]*)"/u.exec(anchor)?.[1] ?? '').replaceAll('&amp;', '&')

describe('history figures link to their rows', () => {
  it('makes all eight figures links', () => {
    assert.deepEqual(
      anchors.map(([label]) => label),
      [
        'Návratnost (ROI)',
        'Zisk',
        'Vyhodnocených tipů',
        'Vyhraných',
        'Prohraných',
        'Vrácených',
        'Vsazeno',
        'Průměrný kurz',
      ],
    )
  })

  it('sends each count of one result to that result and the rest to every row', () => {
    const all = '/historie?razeni=odds&smer=asc#tipy'
    const by = Object.fromEntries(
      anchors.map(([label, anchor]) => [label, href(anchor)]),
    )

    assert.equal(by['Návratnost (ROI)'], all)
    assert.equal(by['Zisk'], all)
    assert.equal(by['Vyhodnocených tipů'], all)
    assert.equal(by['Vsazeno'], all)
    assert.equal(by['Průměrný kurz'], all)
    assert.equal(
      by['Vyhraných'],
      '/historie?razeni=odds&smer=asc&vysledek=vyhra#tipy',
    )
    assert.equal(
      by['Prohraných'],
      '/historie?razeni=odds&smer=asc&vysledek=prohra#tipy',
    )
    assert.equal(
      by['Vrácených'],
      '/historie?razeni=odds&smer=asc&vysledek=vraceno#tipy',
    )
  })

  it('keeps the value as the link text, underlined, with a hint for assistive tech', () => {
    for (const [, anchor] of anchors) {
      assert.match(
        anchor,
        /class="[^"]*underline decoration-1 underline-offset-8/u,
      )
      assert.match(
        anchor,
        /<span class="sr-only">, Přejít na tipy<\/span><\/a>$/u,
      )
    }
    assert.match(anchors[0]?.[1] ?? '', /^<a [^>]*>\+32,91/u)
  })

  it('links nothing when no links are given, as on the homepage', () => {
    assert.equal(plain.includes('<a '), false)
    assert.equal((plain.match(/<dt /gu) ?? []).length, 8)
  })

  it('renders a figure without a link exactly as before', () => {
    assert.equal(
      figure,
      '<div data-figure-em="3.5" class="@container col-span-full flex flex-col gap-1 min-[30rem]:col-span-1"><dt class="font-mono text-label text-muted">Vyhraných</dt><dd class="flex flex-col gap-1"><span class="font-display text-figure text-win">12</span></dd></div>',
    )
  })
})
