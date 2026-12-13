import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ArchiveSelection, ArchiveTip } from './archive.ts'
import {
  EMPTY_FILTER,
  archiveQueryString,
  buildArchiveRows,
  filterArchiveRows,
  hasActiveFilter,
  parseArchiveQuery,
  figureRowsHrefs,
  recordRowsHref,
  resultRowsHref,
  sortArchiveRows,
} from './archive.ts'

const leg = (
  outcome: ArchiveSelection['outcome'],
  oddsAtPublication: number,
  eventName = 'Slavia – Plzeň',
): ArchiveSelection => ({
  outcome,
  oddsAtPublication,
  market: '1X2',
  selection: '1',
  line: null,
  eventName,
})

const tip = (
  id: number,
  publishedAt: string,
  outcome: ArchiveSelection['outcome'],
  options: {
    sportCode?: string
    sportName?: string
    odds?: number
    stakeUnits?: number
  } = {},
): ArchiveTip => ({
  id,
  slug: `tip-${id}`,
  title: `Tip ${id}`,
  sportCode: options.sportCode ?? 'FOOTBALL',
  sportName: options.sportName ?? 'Fotbal',
  status: 'SETTLED',
  publishedAt,
  stakeUnits: options.stakeUnits ?? 1,
  selections: [leg(outcome, options.odds ?? 2000)],
})

/* -------------------------------------------------------------------------- */

describe('buildArchiveRows', () => {
  it('returns settled tips newest first', () => {
    const rows = buildArchiveRows([
      tip(1, '2026-03-01T10:00:00.000Z', 'WON'),
      tip(2, '2026-03-05T10:00:00.000Z', 'LOST'),
    ])

    assert.deepEqual(
      rows.map((row) => row.id),
      [2, 1],
    )
  })

  it('leaves unsettled tips out', () => {
    const published: ArchiveTip = {
      ...tip(3, '2026-03-07T10:00:00.000Z', 'PENDING'),
      status: 'PUBLISHED',
    }

    const rows = buildArchiveRows([
      tip(1, '2026-03-01T10:00:00.000Z', 'WON'),
      published,
    ])

    assert.equal(rows.length, 1)
  })

  it('carries the cumulative total of the WHOLE record, not of the view', () => {
    // The row for tip 1 must say +1.00 whether or not tip 2 is on screen.
    const tips = [
      tip(1, '2026-03-01T10:00:00.000Z', 'WON'),
      tip(2, '2026-03-02T10:00:00.000Z', 'LOST'),
    ]

    const rows = buildArchiveRows(tips)
    const first = rows.find((row) => row.id === 1)

    assert.equal(first?.cumulativeHundredths, 100)

    const filtered = filterArchiveRows(rows, {
      ...EMPTY_FILTER,
      from: '2026-03-01',
      to: '2026-03-01',
    })

    assert.equal(filtered[0]?.cumulativeHundredths, 100)
  })

  it('refuses a settled tip without a selection instead of leaving it out', () => {
    assert.throws(() =>
      buildArchiveRows([
        { ...tip(1, '2026-03-01T10:00:00.000Z', 'WON'), selections: [] },
      ]),
    )
  })

  it('keeps a void tip in the table with zero profit', () => {
    const rows = buildArchiveRows([tip(1, '2026-03-01T10:00:00.000Z', 'VOID')])

    assert.equal(rows[0]?.result, 'VOID')
    assert.equal(rows[0]?.profitHundredths, 0)
  })
})

/* -------------------------------------------------------------------------- */

describe('the filter chooses rows and never changes a figure', () => {
  const tips = [
    tip(1, '2026-03-01T10:00:00.000Z', 'WON'),
    tip(2, '2026-03-01T12:00:00.000Z', 'LOST'),
    tip(3, '2026-03-01T14:00:00.000Z', 'VOID'),
  ]
  const rows = buildArchiveRows(tips)

  it('lists every result by default, losses included', () => {
    assert.equal(filterArchiveRows(rows, EMPTY_FILTER).length, 3)
    assert.equal(EMPTY_FILTER.result, null)
    assert.equal(parseArchiveQuery({}).filter.result, null)
  })

  it('reads an unknown result as no filter at all', () => {
    for (const vysledek of ['WON', 'cokoli', 'toString', '__proto__', '']) {
      assert.equal(
        parseArchiveQuery({ vysledek }).filter.result,
        null,
        vysledek,
      )
    }
  })

  it('lists one result on request, losses as easily as wins', () => {
    const ids = (result: 'vyhra' | 'prohra' | 'vraceno') =>
      filterArchiveRows(rows, { ...EMPTY_FILTER, result }).map((row) => row.id)

    assert.deepEqual(ids('vyhra'), [1])
    assert.deepEqual(ids('prohra'), [2])
    assert.deepEqual(ids('vraceno'), [3])
  })

  it('keeps every value of a row, the running total included', () => {
    for (const result of ['vyhra', 'prohra', 'vraceno'] as const) {
      for (const row of filterArchiveRows(rows, { ...EMPTY_FILTER, result })) {
        assert.equal(
          row,
          rows.find((each) => each.id === row.id),
        )
      }
    }
  })

  it('separates rows by result only when a result was asked for', () => {
    const filters = [
      EMPTY_FILTER,
      { ...EMPTY_FILTER, sport: 'FOOTBALL' },
      { ...EMPTY_FILTER, from: '2026-03-01', to: '2026-03-01' },
      { ...EMPTY_FILTER, sport: 'FOOTBALL', to: '2026-03-31' },
      { ...EMPTY_FILTER, sport: 'HOCKEY' },
      { ...EMPTY_FILTER, from: '2026-04-01' },
    ]

    for (const filter of filters) {
      const kept = filterArchiveRows(rows, filter)

      assert.ok(
        kept.length === 0 || kept.length === 3,
        `filter ${JSON.stringify(filter)} kept ${kept.length} of 3 rows that ` +
          'differ only by result',
      )
    }
  })

  it('narrows by sport', () => {
    const rows = buildArchiveRows([
      tip(1, '2026-03-01T10:00:00.000Z', 'WON'),
      tip(2, '2026-03-02T10:00:00.000Z', 'LOST', {
        sportCode: 'HOCKEY',
        sportName: 'Hokej',
      }),
    ])

    const kept = filterArchiveRows(rows, { ...EMPTY_FILTER, sport: 'HOCKEY' })

    assert.deepEqual(
      kept.map((row) => row.id),
      [2],
    )
  })

  it('treats the date boundaries as Prague days, not UTC days', () => {
    // 2026-03-01T23:30Z is already 2 March in Prague (UTC+1 in winter). A
    // filter for "1 March" must not include it, and a filter for "2 March"
    // must.
    const rows = buildArchiveRows([tip(1, '2026-03-01T23:30:00.000Z', 'WON')])

    const firstOfMarch = filterArchiveRows(rows, {
      ...EMPTY_FILTER,
      from: '2026-03-01',
      to: '2026-03-01',
    })
    const secondOfMarch = filterArchiveRows(rows, {
      ...EMPTY_FILTER,
      from: '2026-03-02',
      to: '2026-03-02',
    })

    assert.equal(firstOfMarch.length, 0)
    assert.equal(secondOfMarch.length, 1)
  })

  it('ignores a malformed date rather than guessing at it', () => {
    const query = parseArchiveQuery({ od: 'vcera' })

    assert.equal(query.filter.from, null)
  })
})

/* -------------------------------------------------------------------------- */

describe('sortArchiveRows', () => {
  const rows = buildArchiveRows([
    tip(1, '2026-03-01T10:00:00.000Z', 'WON', { odds: 1500, stakeUnits: 3 }),
    tip(2, '2026-03-02T10:00:00.000Z', 'LOST', { odds: 3000, stakeUnits: 1 }),
    tip(3, '2026-03-03T10:00:00.000Z', 'WON', { odds: 2000, stakeUnits: 2 }),
  ])

  it('sorts by date descending by default', () => {
    assert.deepEqual(
      sortArchiveRows(rows).map((row) => row.id),
      [3, 2, 1],
    )
  })

  it('sorts by odds in both directions', () => {
    assert.deepEqual(
      sortArchiveRows(rows, 'odds', 'asc').map((row) => row.oddsThousandths),
      [1500, 2000, 3000],
    )
    assert.deepEqual(
      sortArchiveRows(rows, 'odds', 'desc').map((row) => row.oddsThousandths),
      [3000, 2000, 1500],
    )
  })

  it('sorts by profit, losses included', () => {
    const sorted = sortArchiveRows(rows, 'profit', 'asc')

    // The loss sorts to the front rather than being dropped.
    assert.equal(sorted[0]?.result, 'LOST')
  })

  it('never removes a row, whatever it is sorted by', () => {
    for (const key of [
      'date',
      'sport',
      'odds',
      'stake',
      'profit',
      'cumulative',
    ] as const) {
      assert.equal(sortArchiveRows(rows, key, 'asc').length, rows.length)
    }
  })

  it('leaves the input array untouched', () => {
    const before = rows.map((row) => row.id)
    sortArchiveRows(rows, 'odds', 'asc')

    assert.deepEqual(
      rows.map((row) => row.id),
      before,
    )
  })
})

/* -------------------------------------------------------------------------- */

describe('parseArchiveQuery', () => {
  it('falls back to the default view for an empty query', () => {
    const query = parseArchiveQuery({})

    assert.equal(query.sort, 'date')
    assert.equal(query.direction, 'desc')
    assert.deepEqual(query.filter, EMPTY_FILTER)
  })

  it('ignores an unknown sort key rather than erroring', () => {
    assert.equal(parseArchiveQuery({ razeni: 'vysledek' }).sort, 'date')
  })

  it('reads the Czech parameter names', () => {
    const query = parseArchiveQuery({
      razeni: 'odds',
      smer: 'asc',
      sport: 'HOCKEY',
      od: '2026-03-01',
      do: '2026-03-31',
      vysledek: 'prohra',
    })

    assert.deepEqual(query, {
      sort: 'odds',
      direction: 'asc',
      filter: {
        sport: 'HOCKEY',
        from: '2026-03-01',
        to: '2026-03-31',
        result: 'prohra',
      },
    })
  })

  it('takes the first value when a parameter is repeated', () => {
    assert.equal(parseArchiveQuery({ sport: ['A', 'B'] }).filter.sport, 'A')
  })
})

describe('archiveQueryString', () => {
  it('is empty for the default view, so the canonical URL stays clean', () => {
    assert.equal(
      archiveQueryString({
        sort: 'date',
        direction: 'desc',
        filter: EMPTY_FILTER,
      }),
      '',
    )
  })

  it('round-trips through parseArchiveQuery', () => {
    const query = {
      sort: 'profit' as const,
      direction: 'asc' as const,
      filter: {
        sport: 'HOCKEY',
        from: '2026-03-01',
        to: '2026-03-31',
        result: 'vyhra' as const,
      },
    }

    const params = Object.fromEntries(
      new URLSearchParams(archiveQueryString(query).slice(1)),
    )

    assert.deepEqual(parseArchiveQuery(params), query)
  })

  it('keeps the filter on a sort link', () => {
    // Otherwise clicking a column header silently resets the filter.
    const encoded = archiveQueryString({
      sort: 'odds',
      direction: 'desc',
      filter: { ...EMPTY_FILTER, sport: 'HOCKEY', result: 'prohra' },
    })

    assert.match(encoded, /sport=HOCKEY/)
    assert.match(encoded, /vysledek=prohra/)
  })
})

describe('hasActiveFilter', () => {
  it('is false for the empty filter', () => {
    assert.equal(hasActiveFilter(EMPTY_FILTER), false)
  })

  it('is true as soon as anything is set', () => {
    assert.equal(hasActiveFilter({ ...EMPTY_FILTER, sport: 'HOCKEY' }), true)
    assert.equal(hasActiveFilter({ ...EMPTY_FILTER, from: '2026-03-01' }), true)
    assert.equal(hasActiveFilter({ ...EMPTY_FILTER, to: '2026-03-01' }), true)
    assert.equal(hasActiveFilter({ ...EMPTY_FILTER, result: 'prohra' }), true)
  })
})

describe('recordRowsHref', () => {
  // DESIGN.md rule 49: the summary figures link to the rows they are computed
  // from. They cover the whole record, so a filtered view is the wrong target.
  it('drops an active result filter', () => {
    const query = parseArchiveQuery({ vysledek: 'vyhra' })

    assert.equal(hasActiveFilter(query.filter), true)
    assert.equal(recordRowsHref('/historie', query), '/historie#tipy')
  })

  it('drops every filter and keeps the sort', () => {
    const query = parseArchiveQuery({
      vysledek: 'prohra',
      sport: 'HOCKEY',
      od: '2026-03-01',
      do: '2026-03-31',
      razeni: 'odds',
      smer: 'asc',
    })

    assert.equal(
      recordRowsHref('/historie', query),
      '/historie?razeni=odds&smer=asc#tipy',
    )
  })

  it('is the plain anchor on the default view', () => {
    assert.equal(
      recordRowsHref('/historie', parseArchiveQuery({})),
      '/historie#tipy',
    )
  })
})

describe('resultRowsHref', () => {
  // DESIGN.md rule 49: a count of one result links to the rows of that result.
  it('lists one result, keeps the sort and drops every other filter', () => {
    const query = parseArchiveQuery({
      vysledek: 'vyhra',
      sport: 'HOCKEY',
      od: '2026-03-01',
      razeni: 'odds',
      smer: 'asc',
    })

    assert.equal(
      resultRowsHref('/historie', query, 'prohra'),
      '/historie?razeni=odds&smer=asc&vysledek=prohra#tipy',
    )
  })

  it('names each result the way the filter reads it', () => {
    const query = parseArchiveQuery({})

    for (const result of ['vyhra', 'prohra', 'vraceno'] as const) {
      const href = resultRowsHref('/historie', query, result)

      assert.equal(href, `/historie?vysledek=${result}#tipy`)
      assert.equal(
        parseArchiveQuery(
          Object.fromEntries(new URLSearchParams(href.split(/[?#]/u)[1])),
        ).filter.result,
        result,
      )
    }
  })
})

describe('figureRowsHrefs', () => {
  // DESIGN.md rule 49, all eight figures of the history page.
  it('sends each figure to the rows it is computed from, sort kept', () => {
    const query = parseArchiveQuery({
      vysledek: 'prohra',
      sport: 'HOCKEY',
      razeni: 'odds',
      smer: 'asc',
    })
    const all = '/historie?razeni=odds&smer=asc#tipy'

    assert.deepEqual(figureRowsHrefs('/historie', query), {
      roi: all,
      profit: all,
      settled: all,
      staked: all,
      averageOdds: all,
      won: '/historie?razeni=odds&smer=asc&vysledek=vyhra#tipy',
      lost: '/historie?razeni=odds&smer=asc&vysledek=prohra#tipy',
      void: '/historie?razeni=odds&smer=asc&vysledek=vraceno#tipy',
    })
  })
})
