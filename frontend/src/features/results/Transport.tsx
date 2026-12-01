import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { PauseIcon, PlayIcon } from '@/components/ui/Icons'
import { frameAt } from './playback'
import type { Playback } from './playback'

/** "1:02.4": minutes, seconds and tenths. */
export function clockText(seconds: number) {
  const tenths = Math.round(Math.max(seconds, 0) * 10)
  const minutes = Math.floor(tenths / 600)
  const rest = (tenths % 600) / 10

  return `${minutes}:${rest.toFixed(1).padStart(4, '0')}`
}

/** What a screen reader says for the time bar: "12.4 seconds, frame 373 of 1801". */
function timeText(playback: Playback, time: number) {
  const frame = frameAt(time, playback.fps, playback.frames)
  return `${time.toFixed(1)} seconds, frame ${frame + 1} of ${playback.frames}`
}

/**
 * Play and pause, one frame back and forward, and the time bar, as in the desktop preview
 * (desktop/src/renderer/index.html, "3. Result"). The time bar and clock follow the playhead
 * directly, not through React, so playback never re-renders the page.
 */
export function Transport({ playback, end }: { playback: Playback; /** at the right end of the row (the keys button) */ end?: ReactNode }) {
  const [playing, setPlaying] = useState(playback.get().playing)
  const range = useRef<HTMLInputElement>(null)
  const clock = useRef<HTMLSpanElement>(null)
  const frameLabel = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const show = () => {
      const { time, playing: nowPlaying } = playback.get()
      const frame = frameAt(time, playback.fps, playback.frames)
      setPlaying(nowPlaying)
      if (range.current) {
        range.current.value = String(frame)
        range.current.setAttribute('aria-valuetext', timeText(playback, time))
      }
      if (clock.current) clock.current.textContent = `${clockText(time)} / ${clockText(playback.duration)}`
      if (frameLabel.current) frameLabel.current.textContent = `frame ${frame + 1} / ${playback.frames}`
    }
    show()
    return playback.subscribe(show)
  }, [playback])

  const lastFrame = Math.max(playback.frames - 1, 0)

  return (
    <div className="results__transport">
      <button
        type="button"
        className="results__tbtn results__tbtn--play"
        onClick={() => playback.toggle()}
        aria-label={playing ? 'Pause' : 'Play'}
        title={playing ? 'Pause (K or Space)' : 'Play (K or Space)'}
      >
        {playing ? <PauseIcon size={18} /> : <PlayIcon size={18} />}
      </button>
      <button
        type="button"
        className="results__tbtn"
        onClick={() => playback.step(-1)}
        aria-label="Previous frame"
        title="Previous frame (comma)"
      >
        <span aria-hidden="true">‹</span>
      </button>
      <button
        type="button"
        className="results__tbtn"
        onClick={() => playback.step(1)}
        aria-label="Next frame"
        title="Next frame (period)"
      >
        <span aria-hidden="true">›</span>
      </button>
      <input
        ref={range}
        className="results__time"
        type="range"
        min={0}
        max={lastFrame}
        step={1}
        defaultValue={0}
        aria-label="Time"
        onChange={(e) => playback.scrub(Number(e.target.value) / playback.fps)}
      />
      <span className="results__clock mono" ref={clock} />
      <span className="results__frame mono" ref={frameLabel} />
      {end}
    </div>
  )
}
