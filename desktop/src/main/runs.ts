/**
 * The run that is going and the stops still finishing, for main.ts. Kept apart from Electron so the tests
 * can drive it.
 *
 * Each run has its own stop (RunHandle.cancel gives back the same one on a second call). A stop is kept
 * until it has finished, even after its run has ended: on Windows, taskkill can outlast the run, and the
 * app must not exit while it is still ending the workers. So a Cancel always reaches the run going now,
 * even while an earlier run's stop is finishing, and a Quit waits on every stop, not only the last one.
 *
 * Once the app has started to quit, no new run or check starts: nothing would stop it, and the app
 * would exit with it still running.
 */
import { stopAndWait, type RunHandle } from './pipeline'
import type { RunResult } from '../shared/types'

export const ALREADY_RUNNING = 'A run is already in progress'
export const CLOSING = 'The app is closing, so no new run can start.'

export interface RunKeeper {
  /** Throws when a new run or check may not start now (one is going, or the app is quitting). */
  refuseNewWork(): void
  /** Starts tracking a run (after refuseNewWork's checks, again); resolves with its result once it has ended. */
  track(start: () => RunHandle): Promise<RunResult>
  /** Cancel: stops the run going now, if any, keeping its stop until it has finished. */
  cancel(): void
  /** Whether a run is going or a stop is still finishing: the app must wait before it exits. */
  busy(): boolean
  /** For Quit: no new work from now on; stops the run going now and waits on every stop (see stopAndWait). */
  stopForQuit(): Promise<string | undefined>
}

export function createRunKeeper(stopWaitMs: number): RunKeeper {
  let running: RunHandle | null = null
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
    if (running) throw new Error(ALREADY_RUNNING)
  }

  return {
    refuseNewWork,
    async track(start) {
      refuseNewWork() // again: the app may have started to quit while the output folder was being made
      const run = start()
      running = run
      try {
        return await run.done
      } finally {
        if (running === run) running = null
      }
    },
    cancel() {
      if (!running) return
      let stop: Promise<string | undefined>
      try {
        stop = running.cancel()
      } catch (e) {
        stop = Promise.reject(e)
      }
      keep(stop)
    },
    busy: () => running !== null || stops.size > 0,
    stopForQuit() {
      closing = true
      return stopAndWait(running, stopWaitMs, [...stops])
    },
  }
}
