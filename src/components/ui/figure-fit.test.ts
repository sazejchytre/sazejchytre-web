/**
 * The figures of the track record and of a settled tip stay whole: no value
 * runs into the next one, is cut off by its card or pushes the page sideways
 * (DESIGN.md rule 18, WCAG 1.4.10). Measured in a real browser.
 *
 * Three places draw them: the homepage (`TrackRecordFigures` in a card), the
 * history page (the same, without a card) and the page of a settled tip. The
 * locked table of that tip page is measured as well.
 *
 * A card hides its overflow, so `scrollWidth` alone would miss a lost unit.
 * The text itself is measured.
 */
import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  measureInBrowser,
  pageDocument,
  renderMarkup,
} from '../../lib/design/browser-harness.ts'

/** The widths to support, steps between them, and where the layout changes. */
const WIDTHS = [
  ...Array.from({ length: 23 }, (_, i) => 320 + i * 5),
  375,
  479,
  480,
  481,
  560,
  639,
  640,
  700,
  767,
  768,
  900,
  1023,
  1024,
  1100,
  1279,
  1280,
  1440,
  1920,
]

/** What `publicTrackRecord` returns, in its scaled integers. */
const record = (
  roiBasisPoints: number | null,
  profitHundredths: number,
  counts: [settled: number, won: number, lost: number, voided: number],
  stakedUnits: number,
  averageOddsThousandths: number | null,
) => ({
  roiBasisPoints,
  profitHundredths,
  settled: counts[0],
  won: counts[1],
  lost: counts[2],
  void: counts[3],
  stakedUnits,
  averageOddsThousandths,
})

const RECORDS = {
  // The two values the review reported.
  reported: record(4250, 340, [4, 3, 1, 0], 8, 2333),
  negative: record(-1240, -1240, [58, 21, 35, 2], 100, 1954),
  'all lost': record(-10000, -12345, [41, 0, 41, 0], 123, 2100),
  zero: record(0, 0, [6, 2, 4, 0], 6, 2005),
  'nothing staked': record(null, 0, [3, 0, 0, 3], 0, null),
  empty: record(null, 0, [0, 0, 0, 0], 0, null),
  large: record(123456, 123456, [1234, 567, 650, 17], 12345, 12500),
  // The highest odds the schema takes, at the highest stake.
  highest: record(9990000, -1234567, [9999, 4321, 5678, 0], 99999, 1000000),
} as const

/** Beyond the domain. It may wrap, but nothing may be lost. */
const BEYOND = {
  beyond: record(
    -1234567890,
    -123456789012,
    [1234567, 1, 1, 1],
    123456789,
    1000000,
  ),
} as const

const tipList = (): string => {
  const source = readFileSync('src/app/(frontend)/tipy/[slug]/page.tsx', 'utf8')
  const found = /<dl className="([^"]+)">\s*<Figure/.exec(source)?.[1]

  assert.ok(found, 'the list of figures on the tip page')
  return found
}

const markup = (): string =>
  renderMarkup(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { createElement as h } from 'react'
    import { TrackRecordFigures } from './src/components/history/TrackRecordFigures.tsx'
    import { LockedPanel } from './src/components/tips/LockedPanel.tsx'
    import { Card, Figure } from './src/components/ui/Card.tsx'
    import { formatOdds, formatProfitUnits, formatStakeUnits } from './src/lib/format/czech.ts'
    const labels = {
      roi: 'Návratnost (ROI)', profit: 'Zisk', staked: 'Vsazeno',
      stakedNote: 'Bez vrácených tipů, sázka se u nich vrátila.',
      settled: 'Vyhodnocených tipů', won: 'Vyhraných', lost: 'Prohraných',
      void: 'Vrácených', averageOdds: 'Průměrný kurz', units: 'j.',
    }
    const place = (name, variant, child) =>
      h('div', { key: name + variant, 'data-place': name, 'data-variant': variant, className: 'page-shell page-gutter' }, child)
    const records = ${JSON.stringify({ ...RECORDS, ...BEYOND })}
    process.stdout.write(renderToStaticMarkup([
      ...Object.entries(records).flatMap(([name, record]) => {
        const figures = h(TrackRecordFigures, { record, labels })
        return [
          place('home', name, h(Card, null, figures)),
          place('history', name, figures),
          place('tip', name, h(Card, { className: 'flex flex-col gap-4' },
            h('dl', { className: ${JSON.stringify(tipList())} },
              h(Figure, {
                label: 'Zisk',
                value: formatProfitUnits(record.profitHundredths) + ' j.',
                tone: record.profitHundredths < 0 ? 'loss' : 'win',
              }),
              h(Figure, { label: 'Celkový kurz', value: formatOdds(record.averageOddsThousandths ?? 1001) }),
              h(Figure, { label: 'Sázka', value: formatStakeUnits(10) + ' j.' }),
              h(Figure, { label: 'Počet částí', value: '2' })))),
        ]
      }),
      place('locked', 'locked', h(LockedPanel, {
        events: ['Bohemians 1905 – Sigma Olomouc', 'Sparta – Slavia'],
        markets: ['OVER_UNDER', 'ASIAN_HANDICAP'],
        labels: {
          heading: 'Co je za předplatným', body: '', items: [], cta: 'Odemknout tipy',
          withheld: 'Pro předplatitele', eventHeading: 'Zápas', selectionHeading: 'Tip',
          oddsHeading: 'Kurz při zveřejnění', stakeHeading: 'Sázka',
        },
      })),
    ]))
  `)

type Box = { left: number; right: number; top: number; bottom: number }
type Value = {
  text: string
  fontSize: number
  lines: number
  opacity: string
  box: Box
  /** The figure's own column. */
  column: Box
}
type Group = {
  place: string
  variant: string
  /** Inside the padding of the card, or the page shell where there is none. */
  inner: { left: number; right: number }
  values: Value[]
  labels: Box[]
}
type State = {
  at: string
  width: number
  over: number
  groups: Group[]
  /** Text of the locked table that its card cuts off. */
  cut: string[]
}
type Report = {
  fonts: Record<string, boolean>
  states: State[]
  spaced: State[]
  unfitted: State[]
  unsized: State[]
  unwrapped: State[]
}

const MEASUREMENT = String.raw`
  const union = (rects) => ({
    left: Math.min(...rects.map((r) => r.left)), right: Math.max(...rects.map((r) => r.right)),
    top: Math.min(...rects.map((r) => r.top)), bottom: Math.max(...rects.map((r) => r.bottom)),
  })
  const plain = (r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom })
  const inside = (el) => {
    const s = win.getComputedStyle(el), r = el.getBoundingClientRect()
    return {
      left: r.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft),
      right: r.right - parseFloat(s.borderRightWidth) - parseFloat(s.paddingRight),
    }
  }
  const measure = (width, theme, scrollbar) => {
    setViewport(width, theme, scrollbar)
    const root = doc.documentElement
    const locked = doc.querySelector('[data-place=locked] table').closest('div')
    // What overflow: hidden cuts at: inside the border.
    const edge = locked.getBoundingClientRect().right - parseFloat(win.getComputedStyle(locked).borderRightWidth)
    return {
      at: width + 'px ' + theme + (scrollbar ? ' +scrollbar' : ''),
      width,
      over: root.scrollWidth - root.clientWidth,
      groups: [...doc.querySelectorAll('[data-place] dl')].map((dl) => {
        const place = dl.closest('[data-place]')
        const cells = [...dl.children]
        return {
          place: place.dataset.place,
          variant: place.dataset.variant,
          inner: inside(dl.parentElement),
          labels: cells.map((c) => union(boxes(c.querySelector('dt')))),
          values: cells.map((c) => {
            const el = c.querySelector('dd > span')
            const rects = boxes(el)
            const style = win.getComputedStyle(el)
            return {
              text: el.textContent,
              fontSize: parseFloat(style.fontSize),
              opacity: style.visibility + ' ' + style.opacity + ' ' + style.textOverflow,
              lines: new Set(rects.map((b) => Math.round(b.top))).size,
              box: union(rects),
              column: plain(c.getBoundingClientRect()),
            }
          }),
        }
      }),
      cut: textNodes(locked.querySelector('table'))
        .filter((n) => !screenReaderOnly(n) && boxes(n).some((b) => b.right > edge + 0.5))
        .map((n) => n.textContent),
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
    // The fault itself, then the two ways the fix could stop working.
    unfitted: withStyle(
      'dl>div{container-type:normal!important;grid-column:auto!important}dl dd>span:first-child{font-size:var(--text-data-xl)!important;overflow-wrap:normal!important}',
      () => all([320, 390, 1440]),
    ),
    unsized: withStyle('dl dd>span:first-child{font-size:inherit!important}', () => all([390])),
    unwrapped: withStyle('.data-table td{flex-wrap:nowrap!important}', () => all([320])),
  }
`

/** The box of a line is taller than its letters, by up to this share. */
const AIR = 0.25

const overlaps = (value: Value, other: Box): boolean => {
  const { box } = value

  return (
    Math.min(box.right, other.right) - Math.max(box.left, other.left) > 0.5 &&
    Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top) >
      AIR * value.fontSize
  )
}

const problems = (state: State): string[] => {
  const found: string[] = []

  if (state.over > 0) {
    found.push(`${state.at}: the page is ${String(state.over)}px too wide`)
  }
  for (const text of state.cut) {
    found.push(`${state.at}: "${text}" is cut off in the locked table`)
  }
  for (const group of state.groups) {
    const where = `${state.at}, ${group.place}, ${group.variant}`

    group.values.forEach((value, i) => {
      const { box, column } = value

      if (
        box.left < group.inner.left - 0.5 ||
        box.right > group.inner.right + 0.5
      ) {
        found.push(`${where}: "${value.text}" leaves its card or page`)
      }
      if (box.left < column.left - 0.5 || box.right > column.right + 0.5) {
        found.push(`${where}: "${value.text}" leaves its column`)
      }
      for (const other of group.values.slice(i + 1)) {
        if (overlaps(value, other.box)) {
          found.push(`${where}: "${value.text}" overlaps "${other.text}"`)
        }
      }
      for (const label of group.labels) {
        if (overlaps(value, label)) {
          found.push(`${where}: "${value.text}" overlaps a label`)
        }
      }
    })
  }
  return found
}

const isBeyond = (group: Group) => group.variant in BEYOND

describe('figures stay whole, apart and inside the page', () => {
  let html: string
  let report: Report
  let fallback: Report

  before(async () => {
    html = markup()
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

  it('is what the three public pages draw', () => {
    const source = (page: string) =>
      readFileSync(`src/app/(frontend)/${page}`, 'utf8')

    assert.match(source('page.tsx'), /<Card>\s*<TrackRecordFigures/)
    assert.match(source('historie/page.tsx'), /<TrackRecordFigures/)
    assert.match(source('tipy/[slug]/page.tsx'), /<LockedPanel/)
    for (const page of [
      'page.tsx',
      'historie/page.tsx',
      'tipy/[slug]/page.tsx',
    ]) {
      assert.match(source(page), /page-shell page-gutter/, page)
    }
  })

  it('draws every value in full, with its sign, unit and Czech format', () => {
    const count = Object.keys({ ...RECORDS, ...BEYOND }).length * 3
    const text = (place: string, variant: string) =>
      report.states[0]?.groups
        .find((g) => g.place === place && g.variant === variant)
        ?.values.map((v) => v.text.replace(/\s/gu, ' '))

    assert.deepEqual(report.fonts, { archivo: true, geist: true, mono: true })
    assert.equal(report.states.length, WIDTHS.length * 4)
    assert.deepEqual(text('home', 'reported'), [
      '+42,50 %',
      '+3,40 j.',
      '4',
      '3',
      '1',
      '0',
      '8 j.',
      '2,33',
    ])
    assert.deepEqual(text('history', 'negative')?.slice(0, 2), [
      '-12,40 %',
      '-12,40 j.',
    ])
    assert.deepEqual(text('home', 'zero')?.slice(0, 2), ['0,00 %', '0,00 j.'])
    assert.deepEqual(text('home', 'empty'), [
      '—',
      '0,00 j.',
      '0',
      '0',
      '0',
      '0',
      '0 j.',
      '—',
    ])
    assert.deepEqual(text('home', 'highest'), [
      '+99 900,00 %',
      '-12 345,67 j.',
      '9 999',
      '4 321',
      '5 678',
      '0',
      '99 999 j.',
      '1 000,00',
    ])
    for (const state of report.states) {
      assert.equal(state.groups.length, count)
      for (const group of state.groups) {
        assert.equal(group.values.length, group.place === 'tip' ? 4 : 8)
        for (const value of group.values) {
          assert.equal(value.opacity, 'visible 1 clip', value.text)
        }
      }
    }
  })

  it('keeps each label and its value together as a description list', () => {
    const pairs =
      html.match(
        /<div[^>]*><dt[^>]*>[^<]+<\/dt><dd[^>]*><span[^>]*>[^<]+<\/span>/g,
      ) ?? []
    const count = Object.keys({ ...RECORDS, ...BEYOND }).length

    assert.equal(pairs.length, count * (8 + 8 + 4))
  })

  it('never overlaps, cuts off or pushes a page sideways', () => {
    assert.deepEqual(report.states.flatMap(problems), [])
  })

  it('draws every value of the domain on one line', () => {
    for (const state of report.states) {
      for (const group of state.groups.filter((g) => !isBeyond(g))) {
        for (const value of group.values) {
          assert.equal(value.lines, 1, `${value.text} at ${state.at}`)
        }
      }
    }
  })

  it('gives one group one size, so a loss is as large as the ROI', () => {
    for (const state of report.states) {
      for (const group of state.groups) {
        const sizes = group.values.map((v) => v.fontSize)

        // Equal columns can differ by a fraction of a pixel.
        assert.ok(
          Math.max(...sizes) - Math.min(...sizes) < 0.1,
          `${group.place} at ${state.at}: ${sizes.join(', ')}`,
        )
      }
    }
  })

  it('keeps the approved size wherever the widest value fits its column', async () => {
    const { figureEm } = await import('./figure-fit.ts')

    for (const state of report.states) {
      const full = state.width >= 1280 ? 72 : 56

      for (const group of state.groups.filter((g) => g.place === 'tip')) {
        const em = Math.max(...group.values.map((v) => figureEm(v.text)))

        for (const { text, fontSize, column } of group.values) {
          const fits = (column.right - column.left) / em

          assert.ok(
            Math.abs(fontSize - Math.min(full, fits)) < 0.1,
            `${text} is ${String(fontSize)}px at ${state.at}`,
          )
        }
      }
    }
  })

  it('never draws an everyday value smaller than a section of text', () => {
    for (const state of report.states) {
      for (const group of state.groups) {
        if (group.variant !== 'reported' && group.variant !== 'negative') {
          continue
        }
        for (const { text, fontSize } of group.values) {
          assert.ok(
            fontSize >= 28,
            `${text} is ${String(fontSize)}px, ${group.place} at ${state.at}`,
          )
        }
      }
    }
  })

  it('has a rule in the stylesheet for every step, the widest last', async () => {
    const { FIGURE_STEPS, figureEm } = await import('./figure-fit.ts')
    const css = readFileSync('src/app/(frontend)/globals.css', 'utf8')
    const rules = [
      ...css.matchAll(
        /:has\(> \[data-figure-em(?:='([\d.]+)')?\]\) \{\s*--figure-em: ([\d.]+);/g,
      ),
    ]

    assert.deepEqual(
      rules.map((r) => Number(r[2])),
      [...FIGURE_STEPS],
    )
    for (const [, step, em] of rules.slice(1)) assert.equal(step, em)
    assert.equal(figureEm('4'), 3.5)
    assert.equal(figureEm('-12 345,67 j.'), 5.8)
  })

  it('loses nothing under WCAG 1.4.12 text spacing or a wide fallback font', () => {
    for (const states of [report.spaced, fallback.states, fallback.spaced]) {
      assert.equal(states.length, WIDTHS.length * 4)
      assert.deepEqual(states.flatMap(problems), [])
    }
  })

  it('catches the original faults when the fitting is taken away', () => {
    const found = report.unfitted.flatMap(problems)
    const has = (...parts: string[]) =>
      assert.ok(
        found.some((p) => parts.every((part) => p.includes(part))),
        parts.join(' / '),
      )

    has('320px', 'home, reported', '"+42,50', 'overlaps "+3,40')
    has('390px', 'home, reported', '"+42,50', 'overlaps "+3,40')
    has('1440px', 'home, reported', '"+42,50', 'overlaps "+3,40')
    has('390px', 'home, negative', '"-12,40 j." leaves its card')
    has('320px', 'history, reported', 'overlaps')
    has('320px', 'tip, reported', 'leaves its column')
    has('320px', 'the page is')
    assert.ok(
      report.unsized
        .flatMap((s) => s.groups)
        .every((g) => g.values.every((v) => v.fontSize < 28)),
    )
    assert.ok(report.unwrapped.every((s) => s.cut.length > 0))
  })
})
