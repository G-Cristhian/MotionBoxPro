// The results page's clock: the current time and whether it is playing, outside React, so the 3D
// view can move it every animation frame without re-rendering the page. The transport (and later
// the quality panel's line) subscribe and update the page directly. Tested in test/playback.test.ts.

export interface PlaybackState {
  /** seconds from the start of the take */
  time: number
  playing: boolean
}

export interface Playback {
  get(): PlaybackState
  /** the take's length in seconds: the time of its last frame */
  readonly duration: number
  readonly fps: number
  readonly frames: number
  /** moves the clock on by `delta` seconds while playing, looping at the end */
  advance(delta: number): void
  play(): void
  pause(): void
  toggle(): void
  /** goes to this time, clamped to the take */
  seek(seconds: number): void
  /** the time bar was moved by hand: pauses, then goes there (the desktop slider does the same) */
  scrub(seconds: number): void
  /** jumps by this many seconds, clamped to the take */
  jump(seconds: number): void
  /** pauses and goes this many frames from the frame shown now */
  step(frames: number): void
  subscribe(listener: (state: PlaybackState) => void): () => void
}

/** The frame shown at this time: the nearest one, always inside 0 to frames - 1. */
export function frameAt(seconds: number, fps: number, frames: number): number {
  if (frames <= 0) return 0
  const frame = Math.round(seconds * fps)
  return Math.min(Math.max(frame, 0), frames - 1)
}

export function createPlayback({ frames, fps }: { frames: number; fps: number }): Playback {
  const duration = frames > 1 && fps > 0 ? (frames - 1) / fps : 0
  let state: PlaybackState = { time: 0, playing: false }
  const listeners = new Set<(state: PlaybackState) => void>()

  const clamp = (t: number) => Math.min(Math.max(t, 0), duration)
  const update = (next: Partial<PlaybackState>) => {
    state = { ...state, ...next }
    listeners.forEach((listener) => listener(state))
  }

  return {
    duration,
    fps,
    frames,
    get: () => state,
    advance(delta) {
      if (!state.playing || duration <= 0 || !(delta > 0)) return
      update({ time: (state.time + delta) % duration })
    },
    play: () => update({ playing: true }),
    pause: () => update({ playing: false }),
    toggle: () => update({ playing: !state.playing }),
    seek: (seconds) => update({ time: clamp(seconds) }),
    scrub: (seconds) => update({ playing: false, time: clamp(seconds) }),
    jump: (seconds) => update({ time: clamp(state.time + seconds) }),
    step(by) {
      if (duration <= 0) return update({ playing: false })
      const frame = frameAt(state.time, fps, frames) + by
      update({ playing: false, time: clamp(frame / fps) })
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
