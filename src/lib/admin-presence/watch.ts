/**
 * The presence check as a loop: once at boot, then on a fixed cadence, with
 * an independent watchdog.
 *
 *   probe loop   starts a probe every PROBE_CADENCE_MS (start to start),
 *                bounds each with PROBE_DEADLINE_MS, and refuses at once on
 *                confirmed absence. A probe that misses its deadline is
 *                aborted (its connection destroyed) and counts as
 *                unavailable. Probes never overlap: the next one starts only
 *                after the previous one has settled or been abandoned.
 *   watchdog     a separate timer, every WATCHDOG_TICK_MS. It refuses once
 *                the last CONFIRMED presence is older than STALE_LIMIT_MS,
 *                measured from the start of the probe that confirmed it. It
 *                does not wait for any probe, so nothing the database does
 *                can hold it off.
 *
 * Everything with a side effect is injected — probe, clock, timers and what
 * "refuse" means — so the loop is unit-tested with a fake clock, and the
 * server wires in a database query and a process exit (`runtime.ts`).
 *
 * CLOCK. Every elapsed time and deadline is measured on a monotonic clock
 * (`monotonicNow`, `performance.now()`), and Node's timers are monotonic as
 * well. Changing the system clock, forwards or backwards, neither fires the
 * watchdog early nor holds it off. No wall-clock time is read here.
 *
 * SCHEDULING LIMIT. Both timers run on the event loop. If the loop itself is
 * blocked (a long synchronous computation), every timer fires late by that
 * much. Such a block also stops the server from answering requests, and when
 * it ends Node runs due timers before it reads new connections, so the
 * refusal still comes before the next request is served.
 *
 * Dependency-free: unit tests run it under Node's type stripping.
 */
import {
  PROBE_CADENCE_MS,
  PROBE_DEADLINE_MS,
  STALE_LIMIT_MS,
  WATCHDOG_TICK_MS,
  monotonicNow,
  verdictAtBoot,
  verdictWhileRunning,
  watchdogVerdict,
  type PresenceProbe,
  type RefusalReason,
} from './policy.ts'

export type RefusalEvent = {
  phase: 'boot' | 'running'
  reason: RefusalReason
  probe: PresenceProbe | undefined
}

export type Timer = { cancel: () => void }

export type WatchDependencies = {
  /** One probe. It must stop its work and release resources when `signal` aborts. */
  probe: (signal: AbortSignal) => Promise<PresenceProbe>
  /** Stop serving. In the server this does not return. */
  refuse: (event: RefusalEvent) => void
  /** Called for each probe that settled without confirming presence or absence. */
  onDegraded?: (probe: PresenceProbe) => void
  /** Called when the locked count changes (0 means none locked). */
  onLockedChange?: (locked: number, usable: number) => void
  /** Monotonic milliseconds. Defaults to `monotonicNow` (`performance.now`). */
  now?: () => number
  setTimer?: (callback: () => void, ms: number) => Timer
  setRepeating?: (callback: () => void, ms: number) => Timer
  cadenceMs?: number
  deadlineMs?: number
  staleLimitMs?: number
  tickMs?: number
}

export type AdministratorWatch = {
  /**
   * Run the boot check. Resolves `true` and starts the loop and the watchdog
   * when a usable administrator is confirmed; otherwise refuses and resolves
   * `false`.
   */
  start: () => Promise<boolean>
  /** Stop everything. Used by tests; the server never stops watching. */
  stop: () => void
  /** True while a probe is running. */
  probing: () => boolean
}

const defaultTimer = (callback: () => void, ms: number): Timer => {
  const timer = setTimeout(callback, ms)
  timer.unref?.()

  return { cancel: () => clearTimeout(timer) }
}

const defaultRepeating = (callback: () => void, ms: number): Timer => {
  const timer = setInterval(callback, ms)
  timer.unref?.()

  return { cancel: () => clearInterval(timer) }
}

/**
 * Run one probe under a hard deadline. Settles by `deadlineMs` whatever the
 * probe does; on expiry the probe's signal is aborted and its eventual
 * result, or error, is discarded.
 */
export const probeWithDeadline = (
  probe: (signal: AbortSignal) => Promise<PresenceProbe>,
  deadlineMs: number,
  setTimer: (callback: () => void, ms: number) => Timer = defaultTimer,
): Promise<PresenceProbe> => {
  const controller = new AbortController()

  return new Promise<PresenceProbe>((resolve) => {
    let settled = false
    const finish = (result: PresenceProbe) => {
      if (settled) return
      settled = true
      timer.cancel()
      resolve(result)
    }

    const timer = setTimer(() => {
      controller.abort()
      finish({ kind: 'unavailable', detail: `deadline ${deadlineMs} ms` })
    }, deadlineMs)

    let pending: Promise<PresenceProbe>
    try {
      pending = probe(controller.signal)
    } catch (error) {
      const name = error instanceof Error ? error.name : typeof error
      finish({ kind: 'unavailable', detail: `probe threw ${name}` })
      return
    }

    pending.then(finish, (error: unknown) => {
      const name = error instanceof Error ? error.name : typeof error
      finish({ kind: 'unavailable', detail: `probe threw ${name}` })
    })
  })
}

export const createAdministratorWatch = ({
  probe,
  refuse,
  onDegraded,
  onLockedChange,
  now = monotonicNow,
  setTimer = defaultTimer,
  setRepeating = defaultRepeating,
  cadenceMs = PROBE_CADENCE_MS,
  deadlineMs = PROBE_DEADLINE_MS,
  staleLimitMs = STALE_LIMIT_MS,
  tickMs = WATCHDOG_TICK_MS,
}: WatchDependencies): AdministratorWatch => {
  let lastConfirmedAt = 0
  let lastLocked = 0
  let next: Timer | undefined
  let watchdog: Timer | undefined
  let stopped = false
  let inFlight = false

  const stopAll = () => {
    stopped = true
    next?.cancel()
    watchdog?.cancel()
  }

  const refuseOnce = (event: RefusalEvent) => {
    if (stopped) return
    stopAll()
    refuse(event)
  }

  const record = (result: PresenceProbe, startedAt: number) => {
    if (result.kind !== 'present') return
    // The START of the probe, not its end: its snapshot may be that old.
    lastConfirmedAt = Math.max(lastConfirmedAt, startedAt)
    if (result.locked !== lastLocked) {
      lastLocked = result.locked
      onLockedChange?.(result.locked, result.usable)
    }
  }

  const runProbe = async (): Promise<void> => {
    if (stopped || inFlight) return
    inFlight = true
    const startedAt = now()
    let result: PresenceProbe
    try {
      result = await probeWithDeadline(probe, deadlineMs, setTimer)
    } finally {
      inFlight = false
    }
    if (stopped) return

    record(result, startedAt)
    const verdict = verdictWhileRunning(result)
    if (verdict.action === 'refuse') {
      refuseOnce({ phase: 'running', reason: verdict.reason, probe: result })
      return
    }
    if (result.kind === 'unavailable') onDegraded?.(result)

    schedule(startedAt + cadenceMs)
  }

  const schedule = (at: number) => {
    if (stopped) return
    next = setTimer(
      () => {
        void runProbe()
      },
      Math.max(0, at - now()),
    )
  }

  const tick = () => {
    if (stopped) return
    const verdict = watchdogVerdict({
      now: now(),
      lastConfirmedAt,
      staleLimitMs,
      tickMs,
    })
    if (verdict.action === 'refuse') {
      refuseOnce({ phase: 'running', reason: 'stale', probe: undefined })
    }
  }

  return {
    start: async () => {
      const startedAt = now()
      inFlight = true
      let result: PresenceProbe
      try {
        result = await probeWithDeadline(probe, deadlineMs, setTimer)
      } finally {
        inFlight = false
      }
      const verdict = verdictAtBoot(result)
      if (verdict.action === 'refuse') {
        refuseOnce({ phase: 'boot', reason: verdict.reason, probe: result })

        return false
      }
      if (stopped) return false

      record(result, startedAt)
      watchdog = setRepeating(tick, tickMs)
      schedule(startedAt + cadenceMs)

      return true
    },
    stop: stopAll,
    probing: () => inFlight,
  }
}
