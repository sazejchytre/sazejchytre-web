/**
 * The rendered history table: losses are as visible as wins, and the table
 * keeps its meaning for screen readers. Rendered to HTML in a child process
 * that loads TSX.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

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
      import { TipsTable } from './src/components/history/TipsTable.tsx'
      import { parseArchiveQuery } from './src/lib/tips/archive.ts'
      import { cs } from './src/i18n/messages/cs.ts'
      const row = (id, result, profit) => ({
        id, slug: 'tip-' + id, sport: 'x', sportCode: 'x', sportName: 'Fotbal',
        publishedAt: new Date('2026-11-0' + id + 'T10:00:00Z'),
        eventName: 'Zápas ' + id, selectionLabel: 'Tip ' + id, legs: 1,
        oddsThousandths: 1900, stakeUnits: 2, result,
        profitHundredths: profit, cumulativeHundredths: profit,
      })
      const columns = { date: 'Datum', sport: 'Sport', event: 'Zápas', selection: 'Tip', odds: 'Kurz', stake: 'Sázka', result: 'Výsledek', profit: 'Zisk', cumulative: 'Kumulativně' }
      process.stdout.write(renderToStaticMarkup(createElement(TipsTable, {
        rows: [row(1, 'WON', 180), row(2, 'LOST', -200), row(3, 'VOID', 0)],
        query: parseArchiveQuery({}), basePath: '/historie',
        labels: { caption: 'Popis', columns, sortAscending: 'vzestupně', sortDescending: 'sestupně', legs: 'Počet částí', oddsNote: cs.history.table.oddsNote, oddsShort: cs.history.table.oddsShort, stakeShort: cs.history.table.stakeShort },
      })))
    `,
  ],
  { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
)

const bodyRows = [
  ...(html.split('<tbody')[1] ?? '').matchAll(/<tr[^>]*>.*?<\/tr>/gsu),
].map((match) => match[0])

/** The row without its data: only tags, classes and attributes that style. */
const skeleton = (row: string): string =>
  row
    .replace(/<svg.*?<\/svg>/gsu, '')
    .replace(/>[^<]*/gu, '>')
    .replace(/(href|dateTime)="[^"]*"/giu, '$1')
    .replace(/<td role="cell" data-col="result">.*?<\/td>/gsu, '<result>')
    .replace(/text-(result-(win|loss|void)|ink-muted)/gu, 'tone')

describe('history table', () => {
  it('lists every row, the loss and the returned tip included', () => {
    assert.equal(bodyRows.length, 3)
    assert.match(bodyRows[1] ?? '', /Prohra/u)
    assert.match(bodyRows[2] ?? '', /Vráceno/u)
  })

  it('gives a loss exactly the same row as a win', () => {
    assert.equal(skeleton(bodyRows[1] ?? ''), skeleton(bodyRows[0] ?? ''))
  })

  it('keeps table roles, which CSS display would otherwise remove', () => {
    assert.match(html, /<table[^>]*role="table"/u)
    assert.equal(
      bodyRows.every((row) => row.startsWith('<tr role="row"')),
      true,
    )
    assert.equal((html.match(/role="cell"/gu) ?? []).length, 27)
    assert.match(html, /aria-sort="descending"/u)
  })

  it('puts every cell under its own heading, nine of each', () => {
    // A phone stacks the row, but a screen reader still reads a table: the
    // n-th cell is announced under the n-th heading.
    assert.equal((html.match(/role="columnheader"/gu) ?? []).length, 9)
    assert.equal(
      bodyRows.every((row) => (row.match(/role="cell"/gu) ?? []).length === 9),
      true,
    )
  })

  it('hides the phone-only labels from assistive tech', () => {
    // They repeat, for the eye, a cell a screen reader already reads.
    const labels = html.match(/<span[^>]*history-mobile-label[^>]*>/gu) ?? []

    assert.equal(labels.length, 9)
    assert.equal(
      labels.every((tag) => tag.includes('aria-hidden="true"')),
      true,
    )
  })

  it('says which odds it shows', () => {
    assert.match(html, /v době zveřejnění/u)
  })
})

describe('history table styles', () => {
  const css = readFileSync('src/components/history/history.css', 'utf8')
  const rules = [
    ...css.replaceAll(/\/\*.*?\*\//gsu, '').matchAll(/([^{}]+)\{([^{}]*)\}/gu),
  ]

  it('never removes a heading or a cell with display: none', () => {
    // display: none takes the element out of the accessibility tree, and the
    // remaining cells would then sit under the wrong headings.
    const offending = rules
      .filter(([, , body]) => /display:\s*none/u.test(body ?? ''))
      .map(([, selector]) => (selector ?? '').trim())
      .filter((selector) => /(^|[\s,>])(th|td)\b/u.test(selector))

    assert.deepEqual(offending, [])
  })
})
