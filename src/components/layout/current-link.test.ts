import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isCurrentLink } from './current-link.ts'

describe('the current navigation link', () => {
  it('matches a page and what is under it, not a longer name', () => {
    assert.equal(isCurrentLink('/cenik', '/cenik'), true)
    assert.equal(isCurrentLink('/cenik/x', '/cenik'), true)
    assert.equal(isCurrentLink('/cenik-2', '/cenik'), false)
  })

  it('counts a tip page as the history', () => {
    assert.equal(isCurrentLink('/tipy/a', '/historie'), true)
    assert.equal(isCurrentLink('/tipy/a', '/metodika'), false)
  })

  it('does not mark the home link on every page', () => {
    assert.equal(isCurrentLink('/cenik', '/'), false)
    assert.equal(isCurrentLink('/', '/'), true)
  })

  it('marks nothing without a path', () => {
    assert.equal(isCurrentLink(null, '/'), false)
  })
})
