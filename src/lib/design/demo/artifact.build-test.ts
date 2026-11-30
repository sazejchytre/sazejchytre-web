/**
 * Demonstration-data isolation, test 3 of 4: the BUILT production output
 * contains none of the fixture's strings. Runs after `next build` (the
 * `build` script chains it), on what was actually emitted.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHAT IS SEARCHED
 *
 * Every file under `.next` except the compiler cache, as bytes: server and
 * client chunks, prerendered HTML and RSC payloads, manifests, source maps.
 * Each needle is searched in the forms a bundler may write it: as written,
 * with non-ASCII characters as `\uXXXX` escapes, and as HTML entities.
 *
 * The needles are the fixture's marker, its team names, its analysis text,
 * its headline figures as the page would format them, and the same figures
 * as raw numbers the way a bundled module would hold them. A positive
 * control proves the search reaches the compiled preview code: the preview
 * route's own copy IS in the build (the route is compiled; it answers 404
 * at runtime), so finding it shows a miss on the fixture is meaningful.
 *
 * The same pass checks the emitted font CSS: every Archivo `@font-face` is
 * weight 800, one per approved unicode-range subset, never a variable face.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

import { COPY } from '../../../app/(preview)/nahled/homepage/copy.ts'
import {
  percent,
  units,
} from '../../../app/(preview)/nahled/homepage/format.ts'
import { DEMO_DATASET } from './fixture.ts'

const NEXT_DIR = path.join(process.cwd(), '.next')

/**
 * Not build output: the compiler cache, a dev server's build, diagnostics,
 * and `node_modules`, whose entries are links to installed packages that
 * the server loads at runtime (externals), not code the build emitted.
 */
const SKIP = new Set(['cache', 'dev', 'diagnostics', 'node_modules'])

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)

    if (entry.isSymbolicLink()) return []
    if (entry.isDirectory()) return SKIP.has(entry.name) ? [] : files(full)

    return entry.isFile() ? [full] : []
  })

/** The forms a string can take in emitted code. */
const variants = (text: string): string[] => {
  const unicode = (upper: boolean) =>
    text.replace(/[^\x20-\x7e]/g, (char) => {
      const hex = (char.codePointAt(0) as number).toString(16).padStart(4, '0')

      return `\\u${upper ? hex.toUpperCase() : hex}`
    })
  const entities = text.replace(
    /[^\x20-\x7e]/g,
    (char) => `&#${String(char.codePointAt(0))};`,
  )
  const hexEntities = text.replace(
    /[^\x20-\x7e]/g,
    (char) => `&#x${(char.codePointAt(0) as number).toString(16)};`,
  )

  return [
    ...new Set([text, unicode(false), unicode(true), entities, hexEntities]),
  ]
}

describe('the production build output', () => {
  it('exists and is a production build (run `next build` first)', () => {
    assert.ok(existsSync(path.join(NEXT_DIR, 'BUILD_ID')), 'no .next/BUILD_ID')
  })

  const output = existsSync(NEXT_DIR) ? files(NEXT_DIR) : []
  const contents = output
    .filter((file) => statSync(file).size < 64 * 1024 * 1024)
    .map((file) => ({ file, bytes: readFileSync(file) }))

  const findIn = (text: string): string[] => {
    const needles = variants(text).map((variant) =>
      Buffer.from(variant, 'utf8'),
    )

    return contents
      .filter(({ bytes }) => needles.some((needle) => bytes.includes(needle)))
      .map(({ file }) => path.relative(NEXT_DIR, file))
  }

  it('has files to search, or this check is vacuous', () => {
    assert.ok(contents.length > 50, `${String(contents.length)} files`)
  })

  it('positive control: the compiled preview route is searchable', () => {
    assert.notDeepEqual(
      findIn(COPY.hero.lead),
      [],
      'preview copy not found in the build',
    )
  })

  const { summary } = DEMO_DATASET

  /*
   * The figures as a bundle would carry them. The formatted strings below
   * exist only in rendered HTML; a leaked fixture module holds numbers, so
   * it is found by its property-value pairs (minified `key:value` or
   * formatted `key: value`) and by a run of its cumulative series. The run
   * uses values a minifier prints unchanged: no integers, none below 1 in
   * absolute value (`0.84` becomes `.84`).
   */
  const RAW_KEYS = [
    'profitUnits',
    'roiPercent',
    'hitRatePercent',
    'maxDrawdownUnits',
    'avgOdds',
  ] as const
  const rawFigures = RAW_KEYS.flatMap((key) => [
    `${key}:${String(summary[key])}`,
    `${key}: ${String(summary[key])}`,
  ])
  const printable = (value: number) =>
    Math.abs(value) >= 1 && !Number.isInteger(value)
  const runStart = DEMO_DATASET.cumulative.findIndex(
    (_, index, series) =>
      series.slice(index, index + 4).every(printable) &&
      index + 4 <= series.length,
  )
  const run = DEMO_DATASET.cumulative.slice(runStart, runStart + 4).map(String)

  it('finds a printable run of the cumulative series, or that needle is vacuous', () => {
    assert.ok(runStart >= 0 && run.length === 4, `run ${run.join(',')}`)
  })

  const needles = [
    DEMO_DATASET.fixtureId,
    // Team names, not tip wording: a market name such as "Oba týmy dají
    // gól" is ordinary vocabulary a real page may carry.
    ...new Set(DEMO_DATASET.recent.map((row) => row.match)),
    DEMO_DATASET.freeTip.analysis,
    units(summary.profitUnits),
    units(summary.maxDrawdownUnits),
    percent(summary.roiPercent, { sign: true }),
    percent(summary.hitRatePercent),
    COPY.numbers.hitRateNote(summary.wins, summary.decided, DEMO_DATASET.since),
    COPY.dashboard.asOf(DEMO_DATASET.asOf.date),
    ...rawFigures,
    run.join(','),
    run.join(', '),
  ]

  for (const needle of needles) {
    it(`contains no fixture string: ${JSON.stringify(needle).slice(0, 60)}`, () => {
      assert.deepEqual(findIn(needle), [])
    })
  }

  it('serves Archivo only as the static 800 face, one per unicode-range subset', () => {
    const css = contents
      .filter(({ file }) => file.endsWith('.css'))
      .map(({ bytes }) => bytes.toString('utf8'))
      .join('\n')
    // Several layouts link the same font CSS, so identical faces count once.
    const faces = [
      ...new Set(
        [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)]
          .map((match) => (match[1] as string).trim())
          .filter((body) =>
            /font-family:\s*["']?Archivo["']?\s*[;}]/.test(`${body};`),
          ),
      ),
    ]

    assert.ok(faces.length >= 2, `found ${String(faces.length)} Archivo faces`)

    const ranges = new Set<string>()
    const sources = new Set<string>()

    for (const face of faces) {
      assert.match(face, /font-weight:\s*800\s*(;|$)/, face)
      assert.match(face, /font-display:\s*swap/, face)
      assert.equal(
        /font-weight:\s*\d+\s+\d+/.test(face),
        false,
        'a variable weight range',
      )

      const range = /unicode-range:\s*([^;]+)/.exec(face)?.[1]?.trim()
      const source = /src:\s*url\(([^)]+)\)/.exec(face)?.[1]

      assert.ok(range, 'an Archivo face without unicode-range')
      assert.ok(source)
      ranges.add(range)
      sources.add(source)
    }

    assert.equal(ranges.size, faces.length, 'two faces share a unicode-range')
    assert.equal(sources.size, 2, 'expected the latin and latin-ext files only')
  })
})
