import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { startsNavigation, type LinkClick } from './navigation-start.ts'

const HERE = 'https://sazejchytre.cz/historie?sport=FOOTBALL'

const click = (change: Partial<LinkClick>): LinkClick => ({
  href: 'https://sazejchytre.cz/cenik',
  target: '',
  download: false,
  button: 0,
  modified: false,
  ...change,
})

describe('which clicks show that a page is loading', () => {
  it('another page, and the same page with another filter', () => {
    assert.equal(startsNavigation(click({}), HERE), true)
    assert.equal(
      startsNavigation(
        click({ href: 'https://sazejchytre.cz/historie?vysledek=prohra' }),
        HERE,
      ),
      true,
    )
  })

  it('not a place on this page, nor this page itself', () => {
    for (const href of [HERE, `${HERE}#tipy`]) {
      assert.equal(startsNavigation(click({ href }), HERE), false, href)
    }
  })

  it('not another site, an e-mail or an address that cannot be read', () => {
    for (const href of ['https://example.com/', 'mailto:a@example.com', '']) {
      assert.equal(startsNavigation(click({ href }), HERE), false, href)
    }
  })

  it('not what the browser opens elsewhere', () => {
    for (const change of [
      { target: '_blank' },
      { download: true },
      { button: 1 },
      { modified: true },
    ]) {
      assert.equal(startsNavigation(click(change), HERE), false)
    }
  })
})
