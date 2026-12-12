/**
 * The public homepage's data: nothing leaks, nothing is left out, and the
 * figures are the domain's.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { PublicTip } from '../../lib/tips/loader.ts'
import type { SelectionOutcome, TipStatus } from '../../lib/tips/constants.ts'
import { cumulativeSeries, maxDrawdown } from '../../lib/tips/series.ts'
import { publicTrackRecord } from '../../lib/tips/visibility.ts'
import { buildHomeData, RECENT_ROWS } from './home-data.ts'

const NOW = new Date('2026-11-20T12:00:00Z')
const HOUR = 3_600_000
const at = (hoursAgo: number) =>
  new Date(NOW.getTime() - hoursAgo * HOUR).toISOString()

const SECRET = 'SECRET-PICK'

const tip = (
  id: number,
  {
    hoursAgo = 200,
    outcome = 'WON' as SelectionOutcome,
    status = 'SETTLED' as TipStatus,
    delayHours = 24,
    odds = 2000,
    stake = 1,
    settledAfterHours = 4,
    selection = 'domácí',
    legs = 1,
  } = {},
): PublicTip =>
  ({
    id,
    slug: `tip-${String(id)}`,
    title: `TITLE ${SECRET}`,
    sportCode: 'FOOTBALL',
    sportName: 'Fotbal',
    status,
    publishedAt: at(hoursAgo),
    publicAt: at(hoursAgo - delayHours),
    requiredFeatureKey: 'DAILY_TIPS',
    stakeUnits: stake,
    settledAt: status === 'SETTLED' ? at(hoursAgo - settledAfterHours) : null,
    rationale: `RATIONALE ${SECRET}`,
    selections: Array.from({ length: legs }, (_, leg) => ({
      outcome,
      oddsAtPublication: odds,
      closingOdds: null,
      market: '1X2',
      selection,
      line: null,
      eventName: `A${String(id)}-${String(leg)} – B`,
      eventStartsAt: null,
      minimumOddsThousandths: 1900,
    })),
  }) as unknown as PublicTip

const build = (
  settledTips: readonly PublicTip[],
  latestPublicTip: PublicTip | null = null,
) => buildHomeData({ settledTips, latestPublicTip, now: NOW })

describe('homepage figures', () => {
  const tips = [
    tip(1, { hoursAgo: 400, outcome: 'WON' }),
    tip(2, { hoursAgo: 300, outcome: 'LOST', stake: 2 }),
    tip(3, { hoursAgo: 200, outcome: 'LOST' }),
    tip(4, { hoursAgo: 100, outcome: 'VOID' }),
  ]

  it('are the ones of publicTrackRecord over every tip', () => {
    const { summary } = build(tips)
    const record = publicTrackRecord(tips, NOW)

    assert.ok(summary)
    assert.equal(summary.settled, record.settled)
    assert.equal(summary.won, record.won)
    assert.equal(summary.lost, record.lost)
    assert.equal(summary.returned, record.void)
    assert.equal(summary.profitHundredths, record.profitHundredths)
    assert.equal(summary.stakedUnits, record.stakedUnits)
    assert.equal(summary.roiBasisPoints, record.roiBasisPoints)
    assert.equal(summary.averageOddsThousandths, record.averageOddsThousandths)
    assert.equal(
      summary.drawdownHundredths,
      maxDrawdown(cumulativeSeries(tips))?.depthHundredths,
    )
  })

  it('leaves a returned tip out of the hit rate (D-025): 1 of 3', () => {
    assert.equal(build(tips).summary?.decided, 3)
    assert.equal(build(tips).summary?.hitRateBasisPoints, 3333)
  })

  it('rounds the hit rate as SC-023 does: 2 of 3 is 6667', () => {
    const two = [tip(1), tip(2), tip(3, { outcome: 'LOST' })]

    assert.equal(build(two).summary?.hitRateBasisPoints, 6667)
  })

  it('does not count a losing run by itself', () => {
    assert.equal(build(tips).summary?.longestLosingRun, null)
  })

  it('draws one point per settled tip after the zero, ending at the profit', () => {
    const { summary } = build(tips)

    assert.equal(summary?.series.length, tips.length + 1)
    assert.equal(summary?.series[0], 0)
    assert.equal(summary?.series.at(-1), summary?.profitHundredths)
  })

  it('has no rate when every tip was returned', () => {
    const { summary } = build([tip(1, { outcome: 'VOID' })])

    assert.equal(summary?.hitRateBasisPoints, null)
    assert.equal(summary?.roiBasisPoints, null)
  })

  it('reports the first publication and the last settlement', () => {
    const { summary } = build(tips)

    assert.equal(summary?.since.toISOString(), at(400))
    assert.equal(summary?.updatedAt?.toISOString(), at(96))
  })

  it('is null with nothing settled, instead of zeros', () => {
    assert.equal(build([]).summary, null)
    assert.deepEqual(build([]).recent, [])
    assert.equal(build([tip(1, { status: 'PUBLISHED' })]).summary, null)
  })
})

describe('latest results', () => {
  it('keeps losses, newest first, at most the drawn number of rows', () => {
    const many = Array.from({ length: 20 }, (_, index) =>
      tip(index + 1, {
        hoursAgo: 1000 - index,
        outcome: index % 2 === 0 ? 'LOST' : 'WON',
      }),
    )
    const { recent } = build(many)

    assert.equal(recent.length, RECENT_ROWS)
    assert.deepEqual(
      recent.map((row) => row.id),
      ['20', '19', '18', '17', '16', '15', '14', '13'],
    )
    assert.equal(recent.filter((row) => row.outcome === 'LOST').length, 4)
  })

  it('never lists a pending, draft or voided tip', () => {
    for (const status of ['DRAFT', 'PUBLISHED', 'VOIDED'] as const) {
      assert.deepEqual(build([tip(1, { status })]).recent, [])
    }
  })

  it('shows the result but not the pick while the delay runs', () => {
    const { recent } = build([
      tip(1, { hoursAgo: 3, settledAfterHours: 2, selection: SECRET }),
    ])

    assert.equal(recent[0]?.pick, null)
    assert.equal(recent[0]?.outcome, 'WON')
    assert.equal(recent[0]?.profitHundredths, 100)
  })

  it('shows the pick once the delay has passed', () => {
    const { recent } = build([tip(1)])

    assert.deepEqual(recent[0]?.pick, {
      label: '1X2 domácí',
      oddsThousandths: 2000,
    })
  })
})

describe('the free tip', () => {
  it('is absent while locked, even if the loader hands one over', () => {
    const locked = tip(1, { hoursAgo: 3, status: 'PUBLISHED' })

    assert.equal(build([], locked).freeTip, null)
  })

  it('is absent without a public time', () => {
    const never = { ...tip(1), publicAt: null } as PublicTip

    assert.equal(build([], never).freeTip, null)
  })

  it('has no result before it is settled', () => {
    const pending = tip(1, { hoursAgo: 30, status: 'PUBLISHED' })
    const { freeTip } = build([], pending)

    assert.equal(freeTip?.outcome, 'PENDING')
    assert.equal(freeTip?.profitHundredths, null)
  })

  it('shows a lost tip as lost, and a voided one as returned', () => {
    assert.equal(
      build([], tip(1, { outcome: 'LOST' })).freeTip?.outcome,
      'LOST',
    )

    const voided = build([], tip(1, { status: 'VOIDED', outcome: 'WON' }))

    assert.equal(voided.freeTip?.outcome, 'VOID')
    assert.equal(voided.freeTip?.profitHundredths, 0)
  })

  it('is called yesterday’s only when it is', () => {
    assert.equal(
      build([], tip(1, { hoursAgo: 25 })).freeTip?.fromYesterday,
      true,
    )
    assert.equal(
      build([], tip(1, { hoursAgo: 60 })).freeTip?.fromYesterday,
      false,
    )
  })
})

describe('nothing private reaches the page', () => {
  it('holds no title, rationale, stake or locked pick', () => {
    const data = build(
      [
        tip(1),
        tip(2, { hoursAgo: 3, settledAfterHours: 2, selection: SECRET }),
      ],
      tip(3, { hoursAgo: 30 }),
    )
    const output = JSON.stringify(data)

    assert.equal(output.includes(SECRET), false)
    assert.equal(output.includes('rationale'), false)
    assert.equal(output.includes('stakeUnits'), false)
    assert.equal(output.includes('minimumOdds'), false)
  })
})
