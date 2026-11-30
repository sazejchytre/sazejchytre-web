/**
 * The preview's copy, formatters and chart geometry.
 *
 * The copy is the approved artifact's, character for character; these
 * tests pin the parts a well-meaning edit breaks first: the demonstration
 * banner, the non-breaking spaces, the real minus sign, Czech plurals, and
 * the rule that capitals come from CSS rather than from the text.
 *
 * Figures here are synthetic. No value from the private reference dataset
 * appears in this repository.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { chartGeometry, DESKTOP_CHART, MOBILE_CHART } from './chart.ts'
import { COPY } from './copy.ts'
import {
  MINUS,
  NBSP,
  decimal,
  odds,
  percent,
  plural,
  share,
  signed,
  toFixedHalfEven,
  units,
} from './format.ts'

/** Every string in the copy tree, with its path; functions are skipped. */
const strings = (
  node: unknown,
  at = 'COPY',
): { path: string; value: string }[] => {
  if (typeof node === 'string') return [{ path: at, value: node }]
  if (Array.isArray(node))
    return node.flatMap((item, i) => strings(item, `${at}[${String(i)}]`))
  if (node && typeof node === 'object') {
    return Object.entries(node).flatMap(([key, value]) =>
      strings(value, `${at}.${key}`),
    )
  }

  return []
}

const ALL = strings(COPY)

describe('formatters', () => {
  it('rounds an exact tie to even, as the reference generator did', () => {
    assert.equal(toFixedHalfEven(0.125, 2), '0.12')
    assert.equal(toFixedHalfEven(0.375, 2), '0.38')
    assert.equal(toFixedHalfEven(52.25, 1), '52.2')
    assert.equal(toFixedHalfEven(52.75, 1), '52.8')
    assert.equal(toFixedHalfEven(2.5, 0), '2')
    // Not a tie in binary, so ordinary rounding applies.
    assert.equal(toFixedHalfEven(1.005, 2), '1.00')
    assert.equal(toFixedHalfEven(13.27, 1), '13.3')
    assert.throws(() => toFixedHalfEven(-1, 1), RangeError)
  })

  it('writes units and percentages with a non-breaking space', () => {
    assert.equal(units(3.24), `+3,2${NBSP}j.`)
    assert.equal(units(-5.17), `${MINUS}5,2${NBSP}j.`)
    assert.equal(units(56, { sign: false }), `56,0${NBSP}j.`)
    assert.equal(percent(53.57), `53,6${NBSP}%`)
    assert.equal(percent(5.79, { sign: true }), `+5,8${NBSP}%`)
  })

  it('uses U+2212 for a minus, never the hyphen', () => {
    assert.equal(signed(-1, 2), `${MINUS}1,00`)
    assert.equal(decimal(-0.5, 1), `${MINUS}0,5`)
    assert.equal(units(-2).includes('-'), false)
  })

  it('gives zero no sign, and odds two decimals', () => {
    assert.equal(signed(0, 2), '0,00')
    assert.equal(signed(1.24, 2), '+1,24')
    assert.equal(odds(2.1), '2,10')
    assert.equal(odds(1.968), '1,97')
  })

  it('computes a share for the distribution bar', () => {
    assert.equal(share(30, 58), '51.7%')
    assert.equal(share(0, 0), '0%')
  })

  it('picks the Czech plural form', () => {
    const forms = { one: 'výhra', few: 'výhry', many: 'výher' }

    assert.deepEqual(
      [0, 1, 2, 4, 5, 30].map((n) => plural(n, forms)),
      ['výher', 'výhra', 'výhry', 'výhry', 'výher', 'výher'],
    )
  })
})

describe('chart geometry (handoff 7.4)', () => {
  const series = [0, 1, -1, 2]

  it('maps a series into the 416 x 108 plot with an 8px inset', () => {
    const geometry = chartGeometry(series, DESKTOP_CHART)

    assert.equal(geometry.line, 'M8.0,69.3 L141.3,38.7 L274.7,100.0 L408.0,8.0')
    assert.equal(geometry.zeroY, '69.3')
    assert.equal(geometry.area, `${geometry.line} L408.0,69.3 L8.0,69.3 Z`)
    assert.deepEqual(geometry.end, { x: '408.0', y: '8.0' })
  })

  it('maps the same series into the 300 x 88 mobile plot', () => {
    const geometry = chartGeometry(series, MOBILE_CHART)

    assert.equal(geometry.line, 'M8.0,56.0 L102.7,32.0 L197.3,80.0 L292.0,8.0')
    assert.deepEqual(geometry.end, { x: '292.0', y: '8.0' })
  })

  it('keeps zero inside the plot when the series never crosses it', () => {
    assert.equal(chartGeometry([1, 2, 3], DESKTOP_CHART).zeroY, '100.0')
    assert.equal(chartGeometry([-1, -2], DESKTOP_CHART).zeroY, '8.0')
  })

  it('refuses a series too short to draw', () => {
    assert.throws(() => chartGeometry([0], DESKTOP_CHART), RangeError)
  })
})

describe('the copy', () => {
  it('finds the strings, or these checks are vacuous', () => {
    assert.ok(ALL.length > 60, String(ALL.length))
  })

  it('carries both demonstration banner texts, word for word', () => {
    assert.equal(
      COPY.banner.desktop,
      'ILUSTRAČNÍ NÁVRH, UKÁZKOVÁ DATA. Týmy, zápasy, kurzy a výsledky jsou smyšlené a nejsou výsledky služby.',
    )
    assert.equal(
      COPY.banner.mobile,
      'UKÁZKOVÁ DATA. Týmy, zápasy, kurzy a výsledky jsou smyšlené, nejsou výsledky služby.',
    )
  })

  it('stores everything but the banner in reading case; capitals come from CSS', () => {
    const shouting = /\p{Lu}{2,}(?:[\s,.]+\p{Lu}{2,})+/u

    for (const { path, value } of ALL) {
      if (path.startsWith('COPY.banner')) continue

      assert.equal(shouting.test(value), false, `${path}: ${value}`)
    }
  })

  it('has no em dash, no double space and no stray whitespace', () => {
    for (const { path, value } of ALL) {
      assert.equal(value.includes(String.fromCharCode(0x2014)), false, path)
      assert.equal(/ {2}/.test(value), false, path)
      assert.equal(value, value.trim(), path)
    }
  })

  it('keeps the headline and its three lines', () => {
    assert.deepEqual(COPY.hero.title, [
      'Výsledky',
      'neschováváme.',
      'Ani ty špatné.',
    ])
    assert.deepEqual(COPY.finalCta.title, ['Podívejte se na', 'celou historii'])
  })

  it('names the theme toggle by the action, per theme', () => {
    assert.equal(COPY.header.themeToggle.dark, 'Přepnout na světlý režim')
    assert.equal(COPY.header.themeToggle.light, 'Přepnout na tmavý režim')
    assert.deepEqual(COPY.header.menu, {
      open: 'Otevřít menu',
      close: 'Zavřít menu',
    })
  })

  it('builds the figure sentences from formatted values, with plurals', () => {
    assert.equal(
      COPY.numbers.hitRateNote(30, 56, '2. 4. 2026'),
      '30 výher z 56 rozhodnutých tipů od 2. 4. 2026.',
    )
    assert.equal(
      COPY.numbers.kpi.evaluatedNote(1, 3, 2),
      '1 výhra, 3 prohry, 2 vráceno',
    )
    assert.equal(COPY.numbers.kpi.streakNote(4), 'tipy po sobě')
    assert.equal(COPY.numbers.kpi.streakNote(5), 'tipů po sobě')
    assert.equal(
      COPY.dashboard.chartLabel('2. 4. 2026', units(3.24), units(-5.17)),
      `Kumulativní zisk v jednotkách od 2. 4. 2026: +3,2${NBSP}j., největší propad ${MINUS}5,2${NBSP}j.`,
    )
    assert.equal(
      COPY.hero.updatedDesktop('30. 11. 2026', '21:10'),
      'Historie aktualizována 30. 11. 2026, 21:10',
    )
    assert.equal(
      COPY.hero.updatedMobile('30. 11. 2026', '21:10'),
      'Aktualizace 30. 11. 2026, 21:10',
    )
  })

  it('joins the free-tip profit and its unit with a non-breaking space', () => {
    assert.equal(COPY.freeTip.profit('+1,24'), `+1,24${NBSP}j.`)
  })

  it('renders the operator line as a visible placeholder, never as data', () => {
    const line = COPY.footer.operatorPlaceholder

    assert.match(line, /\[jméno provozovatele\]/)
    assert.match(line, /IČO \[doplní se\]/)
    assert.match(line, /SC-015/)
    // Nothing that could pass for a register number, a street or an e-mail.
    assert.equal(/\d{6,}|@|\b\d{3}\s?\d{2}\b/.test(line), false)
  })

  it('keeps the same four navigation items in the header and the panel', () => {
    assert.deepEqual(COPY.header.nav, [
      'Historie',
      'Metodika',
      'Ceník',
      'Kontakt',
    ])
  })
})

describe('a number never wraps away from its unit', () => {
  const sources = [
    'src/app/(preview)/nahled/homepage/copy.ts',
    'src/lib/design/demo/fixture.ts',
    'src/i18n/messages/cs.ts',
  ]
  const unit = /\d (?=%|hodin|gól|kB|min|dn[ií]|měs|let\b|Kč|CZK|j\.)/
  // A figure inserted through a placeholder (`${value}`, `{count}`) followed
  // by a unit: the digit is only known at runtime, so the space is checked
  // where it is written.
  const placeholderUnit = /\} (?=%|j\.|Kč|CZK|kB|hodin|gól)/

  for (const file of sources) {
    it(`${file}: a figure and its unit are joined by a non-breaking space`, () => {
      const text = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
        .join('\n')

      assert.doesNotMatch(text, unit)
      assert.doesNotMatch(text, placeholderUnit)
    })
  }
})
