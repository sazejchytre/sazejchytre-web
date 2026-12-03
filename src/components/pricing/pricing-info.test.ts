/**
 * The informational price list: the planned prices of D-006, nothing to buy,
 * no obsolete plan. Rendered to HTML in a child process that loads TSX.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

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
