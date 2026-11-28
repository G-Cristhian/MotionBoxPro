// The page, not the 3D scene, moves the playback clock, so play works without WebGL or after the
// 3D view crashes (check round 1, finding F4).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPlayback } from '../src/features/results/playback.ts'
import { startPlaybackLoop } from '../src/features/results/playbackLoop.ts'

/** A stand-in for requestAnimationFrame that the test drives by hand. */
function fakeFrames() {
  let next: ((t: number) => void) | null = null
  let cancelled = false
  return {
    schedule: (cb: (t: number) => void) => {
      next = cb
      return 1
    },
    cancel: () => {
      cancelled = true
      next = null
    },
    tick(t: number) {
      const cb = next
      next = null
      cb?.(t)
    },
    get cancelled() {
      return cancelled
    },
  }
}

test('each animation frame moves a playing clock by the time since the last one', () => {
  const p = createPlayback({ frames: 301, fps: 30 })
  p.play()
  const frames = fakeFrames()
  startPlaybackLoop(p, frames.schedule, frames.cancel)
  // three frames about 1/60 s apart (16 ms, then 17 ms)
  frames.tick(1000)
  frames.tick(1016)
  frames.tick(1033)
  assert.ok(Math.abs(p.get().time - 0.033) < 1e-9, `time is ${p.get().time}`)
})

test('a long gap (another tab, a breakpoint) moves the clock at most 0.1 s', () => {
  const p = createPlayback({ frames: 301, fps: 30 })
  p.play()
  const frames = fakeFrames()
  startPlaybackLoop(p, frames.schedule, frames.cancel)
  frames.tick(0)
  frames.tick(60_000)
  assert.ok(Math.abs(p.get().time - 0.1) < 1e-9)
})

test('stopping the loop stops the clock', () => {
  const p = createPlayback({ frames: 301, fps: 30 })
  p.play()
  const frames = fakeFrames()
  const stop = startPlaybackLoop(p, frames.schedule, frames.cancel)
  frames.tick(0)
  stop()
  frames.tick(500)
  assert.equal(p.get().time, 0)
  assert.ok(frames.cancelled)
})
