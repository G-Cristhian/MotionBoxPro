/**
 * When the app may exit while a run is going (main.ts wires this to Electron's `before-quit` and
 * `window-all-closed`). Kept apart from Electron so the tests can drive it.
 *
 * Quit during a run starts one stop (see stopAndWait in pipeline.ts) and exits when it is over. A second
 * Quit, or the window closing, while that stop is still going waits on the same stop: exiting then would
 * cut `taskkill` short on Windows and leave the detection workers running.
 *
 * When the stop reports that the workers may be left (taskkill would not start, or ran and failed), `warn`
 * shows that before the app exits: the window, where the log would have said it, may already be gone.
 */
export interface QuitGuard {
  /** For `before-quit`: true when the quit must wait (the caller then calls preventDefault). */
  holdQuit(): boolean
  /** Stops the run, if any, waiting for it, then quits. Does nothing while a stop is already going. */
  stopThenQuit(): void
}

export function createQuitGuard(deps: {
  /** Whether a run is going. */
  isRunning: () => boolean
  /**
   * Stops the run and resolves once it has ended or the wait has given up, with a warning for the
   * person when the stop could not reach the workers.
   */
  stop: () => Promise<string | undefined | void>
  /** Shows that warning and resolves once the person has read it (a message box). */
  warn: (text: string) => Promise<void>
  /** Quits the app (app.quit). */
  quit: () => void
}): QuitGuard {
  let stopping: Promise<void> | null = null // the stop under way before the app exits
  let readyToQuit = false // that stop is over: the next quit goes through

  function stopThenQuit(): void {
    if (stopping) return
    const stop = deps.isRunning() ? deps.stop() : Promise.resolve()
    stopping = stop
      .then((warning) => (warning ? deps.warn(warning) : undefined))
      .catch(() => undefined) // a stop or a message box that fails still lets the app exit
      .finally(() => {
        readyToQuit = true
        deps.quit()
      })
  }

  return {
    holdQuit() {
      if (readyToQuit) return false
      // a stop already under way: keep waiting on it, even if the run has ended and the stop command
      // (taskkill) is still finishing
      if (stopping) return true
      if (!deps.isRunning()) return false
      stopThenQuit()
      return true
    },
    stopThenQuit,
  }
}
