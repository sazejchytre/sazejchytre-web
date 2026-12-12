import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  drawdownText,
  oddsText,
  percentText,
  profitText,
  stakedText,
  unitsText,
} from './home-format.ts'

const NB = ' '

describe('homepage figures as text', () => {
  it('writes units with one decimal, a sign and a non-breaking unit', () => {
    assert.equal(unitsText(460), `+4,6${NB}j.`)
    assert.equal(unitsText(-460), `−4,6${NB}j.`)
    assert.equal(unitsText(0), `0,0${NB}j.`)
  })

  it('rounds half away from zero, on integers', () => {
    assert.equal(unitsText(465), `+4,7${NB}j.`)
    assert.equal(unitsText(-465), `−4,7${NB}j.`)
    assert.equal(unitsText(4), `0,0${NB}j.`)
    assert.equal(unitsText(-4), `0,0${NB}j.`)
    assert.equal(percentText(5225), `52,3${NB}%`)
  })

  it('writes a drawdown as a fall', () => {
    assert.equal(drawdownText(570), `−5,7${NB}j.`)
    assert.equal(drawdownText(0), `0,0${NB}j.`)
  })

  it('writes percentages, with a plus only when asked', () => {
    assert.equal(percentText(5574), `55,7${NB}%`)
    assert.equal(percentText(760, { plus: true }), `+7,6${NB}%`)
    assert.equal(percentText(-760), `−7,6${NB}%`)
  })

  it('writes a row profit exactly, and zero without a sign', () => {
    assert.equal(profitText(124), '+1,24')
    assert.equal(profitText(-100), '−1,00')
    assert.equal(profitText(0), '0,00')
  })

  it('writes odds with two decimals', () => {
    assert.equal(oddsText(1850), '1,85')
    assert.equal(oddsText(1855), '1,86')
    assert.equal(oddsText(12_000), '12,00')
  })

  it('groups thousands with a non-breaking space', () => {
    assert.equal(stakedText(1234), `1${NB}234${NB}j.`)
    assert.equal(unitsText(123_450), `+1${NB}234,5${NB}j.`)
  })
})
