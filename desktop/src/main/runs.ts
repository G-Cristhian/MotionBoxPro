/**
 * The run that is going and the stops still finishing, for main.ts. Kept apart from Electron so the tests
 * can drive it. A triangulation comparison (D-004) is kept here the same way as a run: only one of the
 * two goes at a time, Cancel stops it, and Quit waits for its stop.
 *
 * Each run has its own stop (RunHandle.cancel gives back the same one on a second call). A stop is kept
 * until it has finished, even after its run has ended: on Windows, taskkill can outlast the run, and the
 * app must not exit while it is still ending the workers. So a Cancel always reaches the run going now,
 * even while an earlier run's stop is finishing, and a Quit waits on every stop, not only the last one.
 *
 * Once the app has started to quit, no new run or check starts: nothing would stop it, and the app
 * would exit with it still running.
 *
 * A run is reserved from the moment it is asked for, before its output folder is made: a Cancel or a Quit
 * in that moment stops it before it starts, and a second run is refused.
 */
import { stopAndWait, type Stoppable } from './pipeline'
import type { RunResult } from '../shared/types'

export const ALREADY_RUNNING = 'A run is already in progress'
export const CLOSING = 'The app is closing, so nothing new can start.'

/** The result of a run cancelled (by Cancel or Quit) while its output folder was still being made. */
export const CANCELLED_BEFORE_START: RunResult = { ok: false, exitCode: null, cancelled: true, notStarted: true }

export interface RunKeeper {
  /** Throws when a new run or check may not start now (one is going, or the app is quitting). */
  refuseNewWork(): void
  /**
   * Reserves a run (after refuseNewWork's checks), awaits `prepare` (making the output folder), then
   * starts it and resolves with its result once it has ended. A Cancel or Quit during `prepare` means it
   * never starts: the result is CANCELLED_BEFORE_START.
   */
  track(start: () => Stoppable<RunResult>, prepare?: () => Promise<unknown>): Promise<RunResult>
  /** The same for a job with no folder to make first (a comparison): refused, started and kept as a run. */
  track<R>(start: () => Stoppable<R>): Promise<R>
  /** Cancel: stops the run going now, if any, keeping its stop until it has finished. */
  cancel(): void
  /** Whether a run is going or a stop is still finishing: the app must wait before it exits. */
  busy(): boolean
  /** For Quit: no new work from now on; stops the run going now and waits on every stop (see stopAndWait). */
  stopForQuit(): Promise<string | undefined>
}

export function createRunKeeper(stopWaitMs: number): RunKeeper {
  let running: Stoppable | null = null
  let reserved: { cancelled: boolean } | null = null // a run asked for, still making its output folder
  const stops = new Set<Promise<string | undefined>>()
  let closing = false

  function keep(stop: Promise<string | undefined>): void {
    if (stops.has(stop)) return
    stops.add(stop)
    const forget = () => void stops.delete(stop)
    stop.then(forget, forget)
  }

  function refuseNewWork(): void {
    if (closing) throw new Error(CLOSING)
    if (running || reserved) throw new Error(ALREADY_RUNNING)
  }

  // one body for both of track's forms; only a run passes `prepare`, so only a run can get CANCELLED_BEFORE_START
  async function track(start: () => Stoppable, prepare?: () => Promise<unknown>): Promise<unknown> {
    refuseNewWork()
    if (prepare) {
      const slot = { cancelled: false }
      reserved = slot
      try {
        await prepare()
      } catch (e) {
        // the person had asked to stop: the folder that could not be made does not matter any more
        if (slot.cancelled) return { ...CANCELLED_BEFORE_START }
        throw e
      } finally {
        reserved = null
      }
      if (slot.cancelled) return { ...CANCELLED_BEFORE_START }
    }
    const run = start()
    running = run
    try {
      return await run.done
    } finally {
      if (running === run) running = null
    }
  }

  return {
    refuseNewWork,
    // the overloads only narrow the result type for the caller; the body above serves both
    track: track as RunKeeper['track'],
    cancel() {
      if (reserved) reserved.cancelled = true
      if (!running) return
      let stop: Promise<string | undefined>
      try {
        stop = running.cancel()
      } catch (e) {
        stop = Promise.reject(e)
      }
      keep(stop)
    },
    busy: () => running !== null || reserved !== null || stops.size > 0,
    stopForQuit() {
      closing = true
      if (reserved) reserved.cancelled = true
      return stopAndWait(running, stopWaitMs, [...stops])
    },
  }
}
