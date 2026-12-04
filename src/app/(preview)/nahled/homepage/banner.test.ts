/**
 * Demonstration-data isolation, test 4 of 4: the banner is present whenever
 * the demo data is rendered.
 *
 * The page body is rendered to HTML with React's server renderer, exactly
 * as the preview route renders it, in a child process that can load TSX
 * (`tsx`, already a dev dependency). The assertions are on that HTML:
 *
 *   - both banner texts are there, and the banner comes before the header
 *     and before every figure or team name from the dataset;
 *   - it is still there for a dataset with nothing in it, because the banner
 *     does not depend on the data;
 *   - the page and the loader are wired so that the data cannot be rendered
 *     any other way: the only module that loads it passes it straight to
 *     `HomepageV3`, which draws the banner first.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { DEMO_DATASET } from '../../../../lib/design/demo/fixture.ts'
import { COPY } from './copy.ts'

const ROOT = process.cwd()

/** Renders `HomepageV3` with the given dataset expression; returns the HTML. */
const render = (datasetExpression: string): string => {
  const script = `
    import { renderToStaticMarkup } from 'react-dom/server'
    import { createElement } from 'react'
    import { HomepageV3 } from './src/app/(preview)/nahled/homepage/HomepageV3.tsx'
    import { DEMO_DATASET } from './src/lib/design/demo/fixture.ts'
    const data = ${datasetExpression}
    process.stdout.write(renderToStaticMarkup(createElement(HomepageV3, { data })))
  `

  return execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', script],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )
}

/** HTML-escaped as React writes text. */
const escape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

describe('the demonstration banner renders with the demonstration data', () => {
  const html = render('DEMO_DATASET')
  const banner = html.indexOf('data-demo-banner')

  it('renders the page, or this check is vacuous', () => {
    assert.ok(html.length > 10_000, `${String(html.length)} bytes`)
    assert.ok(html.includes(escape(DEMO_DATASET.freeTip.analysis)))
  })

  it('carries both banner texts', () => {
    assert.ok(banner >= 0, 'no banner')
    assert.ok(html.includes(escape(COPY.banner.desktop)))
    assert.ok(html.includes(escape(COPY.banner.mobile)))
  })

  it('puts the banner before the header and before any demonstration value', () => {
    const header = html.indexOf('<header')

    assert.ok(header > banner, 'header before banner')

    const values = [
      ...DEMO_DATASET.recent.map((row) => row.match),
      DEMO_DATASET.freeTip.analysis,
      DEMO_DATASET.since,
      DEMO_DATASET.asOf.date,
    ]

    for (const value of values) {
      const at = html.indexOf(escape(value))

      assert.ok(at > banner, `${value} appears before the banner`)
    }
  })

  it('renders exactly one banner', () => {
    assert.equal(html.split('data-demo-banner').length - 1, 1)
  })

  it('renders the banner even for an empty dataset', () => {
    const empty = render('{ ...DEMO_DATASET, recent: [], cumulative: [0, 0] }')

    assert.ok(empty.includes('data-demo-banner'))
    assert.ok(empty.includes(escape(COPY.banner.desktop)))
  })
})

describe('the data can only be rendered through the page that shows the banner', () => {
  const page = readFileSync(
    path.join(ROOT, 'src/app/(preview)/nahled/homepage/page.tsx'),
    'utf8',
  )
  const body = readFileSync(
    path.join(ROOT, 'src/app/(preview)/nahled/homepage/HomepageV3.tsx'),
    'utf8',
  )

  it('passes the loaded data straight to HomepageV3, and nowhere else', () => {
    assert.match(page, /const data = await loadDemoDataset\(\)/)
    assert.match(page, /return <HomepageV3 data=\{data\} \/>/)

    // The value is used twice after it is loaded: the 404 check and the prop.
    const after = page.slice(page.indexOf('const data = await'))

    assert.deepEqual(after.match(/\{?!?data\b\}?/g), [
      'data',
      '!data',
      'data',
      '{data}',
    ])
  })

  it('renders the banner first and unconditionally in HomepageV3', () => {
    const component = body.slice(body.indexOf('export const HomepageV3'))

    assert.match(
      component,
      /<div className="v3">\s*<a href=\{`#\$\{MAIN_ID\}`\} className="sr-only-focusable">\s*\{COPY\.skipLink\}\s*<\/a>\s*<DemoBanner \/>/,
    )
  })
})
