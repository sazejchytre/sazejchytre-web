import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { PresenceProbe } from './policy.ts'
import {
  createAdministratorWatch,
  probeWithDeadline,
  type RefusalEvent,
  type Timer,
} from './watch.ts'

type Scheduled = {
  at: number
  callback: () => void
  every?: number
  cancelled: boolean
}

/** A fake clock with one-shot and repeating timers, driven by the test. */
const fakeClock = () => {
  let time = 0
  const timers: Scheduled[] = []
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
  }

  const setTimer = (callback: () => void, ms: number): Timer => {
    const timer: Scheduled = { at: time + ms, callback, cancelled: false }
    timers.push(timer)

    return { cancel: () => (timer.cancelled = true) }
  }
  const setRepeating = (callback: () => void, ms: number): Timer => {
    const timer: Scheduled = {
      at: time + ms,
      callback,
      every: ms,
      cancelled: false,
    }
    timers.push(timer)

    return { cancel: () => (timer.cancelled = true) }
  }

  /** Advance, firing every due timer in order and letting promises settle. */
  const advance = async (ms: number) => {
    const target = time + ms
    for (;;) {
      const due = timers
        .filter((timer) => !timer.cancelled && timer.at <= target)
        .sort((a, b) => a.at - b.at)[0]
      if (!due) break
      time = due.at
      if (due.every) due.at += due.every
      else due.cancelled = true
      due.callback()
      await settle()
    }
    time = target
    await settle()
  }

  return {
    now: () => time,
    setTimer,
    setRepeating,
    advance,
    settle,
    pending: () => timers.filter((timer) => !timer.cancelled).length,
  }
}

const present: PresenceProbe = { kind: 'present', usable: 1, locked: 0 }
const absent: PresenceProbe = { kind: 'absent' }
const down: PresenceProbe = {
  kind: 'unavailable',
  detail: 'Error ECONNREFUSED',
}
const never = () => new Promise<PresenceProbe>(() => {})

/** A watch whose probe answers from a script of results or functions. */
const harness = (
  script: (PresenceProbe | ((signal: AbortSignal) => Promise<PresenceProbe>))[],
) => {
  const clock = fakeClock()
  const refusals: (RefusalEvent & { at: number })[] = []
  const starts: number[] = []
  const aborted: number[] = []
  let calls = 0

  const watch = createAdministratorWatch({
    probe: (signal) => {
      const index = Math.min(calls, script.length - 1)
      calls += 1
      starts.push(clock.now())
      signal.addEventListener('abort', () => aborted.push(clock.now()))
      const step = script[index]
      if (!step) throw new Error('no probe scripted')

      return typeof step === 'function' ? step(signal) : Promise.resolve(step)
    },
    refuse: (event) => refusals.push({ ...event, at: clock.now() }),
    now: clock.now,
    setTimer: clock.setTimer,
    setRepeating: clock.setRepeating,
  })

  return { clock, watch, refusals, starts, aborted, calls: () => calls }
}

describe('probeWithDeadline', () => {
  it('returns the probe result when it settles in time', async () => {
    const clock = fakeClock()
    const result = probeWithDeadline(async () => present, 3_000, clock.setTimer)
    await clock.settle()
    assert.deepEqual(await result, present)
  })

  it('settles as unavailable at the deadline and aborts the probe', async () => {
    const clock = fakeClock()
    let abortedAt: number | undefined
    const result = probeWithDeadline(
      (signal) => {
        signal.addEventListener('abort', () => (abortedAt = clock.now()))

        return never()
      },
      3_000,
      clock.setTimer,
    )
    await clock.advance(2_999)
    assert.equal(abortedAt, undefined)
    await clock.advance(1)
    assert.equal(abortedAt, 3_000)
    assert.deepEqual(await result, {
      kind: 'unavailable',
      detail: 'deadline 3000 ms',
    })
  })

  it('a probe that throws or rejects is unavailable, not present', async () => {
    const clock = fakeClock()
    assert.equal(
      (
        await probeWithDeadline(
          () => {
            throw new Error('sync')
          },
          3_000,
          clock.setTimer,
        )
      ).kind,
      'unavailable',
    )
    assert.equal(
      (
        await probeWithDeadline(
          async () => {
            throw new Error('async')
          },
          3_000,
          clock.setTimer,
        )
      ).kind,
      'unavailable',
    )
  })

  it('a late result after the deadline is discarded', async () => {
    const clock = fakeClock()
    let release: ((value: PresenceProbe) => void) | undefined
    const result = probeWithDeadline(
      () => new Promise<PresenceProbe>((resolve) => (release = resolve)),
      3_000,
      clock.setTimer,
    )
    await clock.advance(3_000)
    release?.(present)
    assert.equal((await result).kind, 'unavailable')
  })
})

describe('administrator watch: boot', () => {
  it('starts the loop and the watchdog when a usable administrator exists', async () => {
    const h = harness([present])
    const started = h.watch.start()
    await h.clock.settle()
    assert.equal(await started, true)
    assert.equal(h.refusals.length, 0)
    assert.equal(h.clock.pending(), 2, 'next probe and watchdog')
  })

  for (const [label, probe] of [
    ['a fresh install (absent)', absent],
    ['an empty restore (schema-missing)', { kind: 'schema-missing' } as const],
    ['an unreachable database', down],
  ] as const) {
    it(`refuses at boot on ${label}`, async () => {
      const h = harness([probe])
      const started = h.watch.start()
      await h.clock.settle()
      assert.equal(await started, false)
      assert.equal(h.refusals[0]?.phase, 'boot')
      assert.equal(h.clock.pending(), 0)
    })
  }

  it('refuses at boot within the deadline when the probe hangs', async () => {
    const h = harness([never])
    const started = h.watch.start()
    await h.clock.advance(3_000)
    assert.equal(await started, false)
    assert.equal(h.refusals[0]?.reason, 'unavailable')
    assert.equal(h.refusals[0]?.at, 3_000)
  })
})

describe('administrator watch: running', () => {
  it('probes start on a fixed cadence, start to start', async () => {
    const slow = () =>
      new Promise<PresenceProbe>(() => {
        /* settles via the deadline */
      })
    const h = harness([present, present, slow, present])
    await boot(h)
    await h.clock.advance(16_000)
    assert.deepEqual(h.starts.slice(0, 4), [0, 5_000, 10_000, 15_000])
  })

  it('refuses within ABSENCE_WINDOW_MS of a removal, even if the change lands right after a probe started', async () => {
    // Probe at 0 confirms; the removal commits at 1 ms; the probe at 5 s
    // takes the full 3 s deadline to answer "absent".
    const h = harness([
      present,
      () =>
        new Promise<PresenceProbe>((resolve) => {
          setTimeoutFake(h, () => resolve(absent), 2_999)
        }),
    ])
    await boot(h)
    await h.clock.advance(8_000)
    const refusal = h.refusals[0]
    assert.equal(refusal?.reason, 'absent')
    assert.ok(refusal && refusal.at - 1 <= 8_000, `refused at ${refusal?.at}`)
  })

  it('a hung probe is aborted at the deadline and does not block the next one', async () => {
    const h = harness([present, never, present])
    await boot(h)
    await h.clock.advance(10_000)
    assert.deepEqual(h.aborted, [8_000])
    assert.deepEqual(h.starts.slice(0, 3), [0, 5_000, 10_000])
    assert.equal(h.refusals.length, 0)
  })

  it('probes never overlap', async () => {
    let active = 0
    let maxActive = 0
    const h = harness([
      present,
      () => {
        active += 1
        maxActive = Math.max(maxActive, active)

        return new Promise<PresenceProbe>((resolve) =>
          setTimeoutFake(
            h,
            () => {
              active -= 1
              resolve(present)
            },
            2_900,
          ),
        )
      },
    ])
    await boot(h)
    await h.clock.advance(60_000)
    assert.equal(maxActive, 1)
  })

  it('the watchdog refuses by 15 s after the last confirmation when every probe hangs', async () => {
    const h = harness([present, never])
    await boot(h)
    await h.clock.advance(14_000)
    assert.equal(h.refusals.length, 0)
    await h.clock.advance(1_000)
    const refusal = h.refusals[0]
    assert.equal(refusal?.reason, 'stale')
    assert.ok(refusal && refusal.at <= 15_000, `refused at ${refusal?.at}`)
    assert.ok(refusal && refusal.at >= 14_500)
  })

  it('the watchdog refuses by 15 s when the database is unreachable', async () => {
    const h = harness([present, down])
    await boot(h)
    await h.clock.advance(20_000)
    const refusal = h.refusals[0]
    assert.equal(refusal?.reason, 'stale')
    assert.ok(refusal && refusal.at <= 15_000)
  })

  it('confirmation is dated from the probe START, so a slow confirmation does not extend the limit', async () => {
    // Every confirmation takes 2.9 s to arrive; the watchdog counts from
    // each probe's start.
    const slowPresent = () =>
      new Promise<PresenceProbe>((resolve) =>
        setTimeoutFake(h, () => resolve(present), 2_900),
      )
    const h = harness([present, slowPresent, down])
    await boot(h)
    await h.clock.advance(30_000)
    const refusal = h.refusals[0]
    // Last confirming probe started at 5 s → refusal by 20 s.
    assert.ok(refusal && refusal.at <= 20_000, `refused at ${refusal?.at}`)
  })

  it('a short outage within the limit is tolerated', async () => {
    const h = harness([present, down, present, present])
    await boot(h)
    await h.clock.advance(30_000)
    assert.equal(h.refusals.length, 0)
  })

  it('a locked-out administrator does not stop the server', async () => {
    const h = harness([{ kind: 'present', usable: 1, locked: 1 }])
    await boot(h)
    await h.clock.advance(30_000)
    assert.equal(h.refusals.length, 0)
  })

  it('refuses once and stops every timer', async () => {
    const h = harness([present, absent])
    await boot(h)
    await h.clock.advance(60_000)
    assert.equal(h.refusals.length, 1)
    assert.equal(h.clock.pending(), 0)
  })
})

/** setTimeout on the harness's fake clock, for probes that take time. */
function setTimeoutFake(
  h: { clock: ReturnType<typeof fakeClock> },
  callback: () => void,
  ms: number,
) {
  h.clock.setTimer(callback, ms)
}

/** Run the boot check to completion before the clock moves. */
async function boot(h: {
  watch: { start: () => Promise<boolean> }
  clock: ReturnType<typeof fakeClock>
}) {
  const started = h.watch.start()
  await h.clock.settle()
  assert.equal(await started, true)
}
