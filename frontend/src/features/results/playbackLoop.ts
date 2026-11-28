// Moves the results page's playback clock once per animation frame. The page owns this loop, not
// the 3D scene, so play, the time bar and (later) the quality panel's line work without WebGL or
// after the 3D view has crashed. Tested in test/playbackLoop.test.ts.
import type { Playback } from './playback'

/** The most a single animation frame may move the clock: a long pause must not leap the take forward. */
const MAX_STEP_S = 0.1

/** Starts the loop; returns a function that stops it. `schedule` and `cancel` default to the browser's. */
export function startPlaybackLoop(
  playback: Playback,
  schedule: (callback: (time: number) => void) => number = (cb) => requestAnimationFrame(cb),
  cancel: (id: number) => void = (id) => cancelAnimationFrame(id),
): () => void {
  let last: number | null = null
  let id = 0
  const tick = (now: number) => {
    if (last !== null) playback.advance(Math.min((now - last) / 1000, MAX_STEP_S))
    last = now
    id = schedule(tick)
  }
  id = schedule(tick)

  return () => cancel(id)
}
