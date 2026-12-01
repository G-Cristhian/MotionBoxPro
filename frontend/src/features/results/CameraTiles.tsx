import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cameraShownAlone, enlargedAfterPick, nextEnlarged } from './bigView'
import type { MouseEvent } from 'react'
import { ApiError } from '@/lib/django'
import { getVersionPoints2d, type ApiVersionResults } from '@/lib/motions'
import { recordingVideoUrl } from '@/lib/recordings'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { QUALITY_LOOK } from './appearance'
import { frameAt } from './playback'
import type { Playback } from './playback'
import {
  checkPoints2dFile, containFit, jointLabel, nearestPoint, pointsAt, pointText, SURE, seekToSend, syncAction, videoTime,
} from './points2d'
import { clockText } from './Transport'
import type { CameraPoints, DrawnPoint, Points2dFile } from './points2d'
import { Q } from './quality'

// the same three colours as the limbs (Okabe-Ito, SPEC "Decided"): sure, used, too unsure to be used
const POINT_COLOUR = {
  sure: QUALITY_LOOK[Q.Good].colour,
  used: QUALITY_LOOK[Q.SoSo].colour,
  unsure: QUALITY_LOOK[Q.Bad].colour,
} as const
const CANNOT_PLAY =
  "This browser can't show this camera's video (iPhone videos use the HEVC format, which not every browser can play), so the points are drawn on a plain background."

type Load =
  | { kind: 'loading' }
  | { kind: 'missing'; reason: string }
  | { kind: 'ready'; file: Points2dFile }

/**
 * The per-camera 2D view (desktop port SPEC done check 13; Gianni, 2026-11-25: "on the 2D, you would see which
 * points were tracked and their accuracy"): each camera's video in step with the skeleton, with the points its
 * pose model placed drawn over it. A filled dot is sure, a ring is used but less sure, a cross is too unsure to
 * be used; a thin line runs to where the 3D joint lands in that picture, so its length is that camera's error.
 */
export function CameraTiles({
  motionId,
  number,
  results,
  resultsProblem,
  onRetryResults,
  retryingResults = false,
  playback,
  picked = null,
  pickCount = 0,
}: {
  motionId: string
  number: number
  results: ApiVersionResults | null
  /** why the results call failed, when it did: the tiles cannot tell then which video is whose (scan F5) */
  resultsProblem: string | null
  onRetryResults: () => void
  /** the parent's Try again of the results call is running */
  retryingResults?: boolean
  playback: Playback
  /** the camera a timeline mark picked (SPEC-wave2.md item 9), outlined; null for none */
  picked?: string | null
  /** goes up on every pick, also of the same camera again */
  pickCount?: number
}) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const frames = playback.frames
  // Try again keeps the message and its button, as "Trying…", until the points come, then the section heading takes
  // keyboard focus (issue #247): `keep` stops the loading line from replacing the message meanwhile
  const [retrying, setRetrying] = useState(false)
  // the camera shown alone at full width (Enlarge), or null for all of them side by side
  const [enlarged, setEnlarged] = useState<string | null>(null)
  // a flagged stretch that names a camera shows that camera: if another one is enlarged, all of them come back
  // (scan item 2). A layout effect, so the camera is showing before the page scrolls to it in the next frame
  useLayoutEffect(() => {
    setEnlarged((id) => enlargedAfterPick(id, picked))
  }, [picked, pickCount])
  const keep = useRef(false)
  const retryFocus = useRetryFocus()
  const heading = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    if (!results) {
      setLoad(resultsProblem ? { kind: 'missing', reason: 'The camera points could not be loaded. Try again.' } : { kind: 'loading' })
      return
    }
    if (!results.has_points2d) {
      keep.current = false
      setRetrying(false)
      setLoad({ kind: 'missing', reason: results.points2d_reason ?? 'This version has no camera points.' })
      return
    }
    const controller = new AbortController()
    if (!keep.current) setLoad({ kind: 'loading' })
    getVersionPoints2d(motionId, number, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        keep.current = false
        setRetrying(false)
        const problem = checkPoints2dFile(data, frames)
        setLoad(problem ? { kind: 'missing', reason: `The camera points can't be shown: ${problem}.` } : { kind: 'ready', file: data as Points2dFile })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        keep.current = false
        setRetrying(false)
        const status = err instanceof ApiError ? err.status : undefined
        setLoad({
          kind: 'missing',
          reason:
            status === 401 || status === 403
              ? 'Your login session has ended, so the camera points could not be loaded. Log in again to see them.'
              : 'The camera points could not be loaded. Try again.',
        })
      })
    return () => controller.abort()
  }, [motionId, number, results, resultsProblem, frames, attempt])

  // the parent's retry of the results call failed again: the message stays, the button is ready again
  useEffect(() => {
    if (!retryingResults && !results) {
      keep.current = false
      setRetrying(false)
    }
  }, [retryingResults, results])

  // after a Try again pressed from the keyboard: the section heading when the points came, the button when it failed
  useEffect(() => {
    // the button again only when it is still offered; any other answer (points, or a reason there are none) is read
    // from the heading
    const offered = load.kind === 'missing' && load.reason.endsWith('Try again.')
    if (!retrying) retryFocus.settle(offered ? null : heading.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retrying])

  // an enlarged camera that is no longer in the file (another version) shows them all again
  const alone = load.kind === 'ready' ? cameraShownAlone(load.file.cameras.map((c) => c.id), enlarged) : null

  return (
    <section className="ctiles" aria-labelledby="ctiles-title">
      <h2 ref={heading} id="ctiles-title" className="qtimeline__title">
        What each camera saw
      </h2>
      {load.kind === 'loading' && (
        <p className="results__muted" role="status">
          Loading the camera points…
        </p>
      )}
      {load.kind === 'missing' && (
        <div className="results__muted" role="status">
          <p>{load.reason}</p>
          {load.reason.endsWith('Try again.') && (
            <RetryButton
              focus={retryFocus}
              busy={retrying || retryingResults}
              onRetry={() => {
                keep.current = true
                setRetrying(true)
                if (results) setAttempt((n) => n + 1)
                else onRetryResults()
              }}
            />
          )}
        </div>
      )}
      {load.kind === 'ready' && (
        <>
          <p className="qtimeline__sub">
            Each camera&apos;s video in step with the skeleton, with the points its pose model found. The thin line
            runs to where the 3D joint lands in that picture: the longer it is, the more this camera disagrees.
          </p>
          <ul className="ctiles__legend" aria-label="What the points mean">
            <li>
              <PointKey cls="sure" /> Sure ({Math.round(SURE * 100)}% or more)
            </li>
            <li>
              <PointKey cls="used" /> Used, less sure ({Math.round(load.file.min_confidence * 100)}% to {Math.round(SURE * 100)}%)
            </li>
            <li>
              <PointKey cls="unsure" /> Too unsure to be used (under {Math.round(load.file.min_confidence * 100)}%)
            </li>
          </ul>
          <div className={alone ? 'ctiles__grid ctiles__grid--alone' : 'ctiles__grid'}>
            {load.file.cameras.map((camera) => (
              <CameraTile
                key={camera.id}
                file={load.file}
                camera={camera}
                video={results?.video_cameras[camera.id] ?? null}
                playback={playback}
                picked={picked === camera.id}
                // hidden, not removed, while another camera is enlarged: its video keeps its place in time
                hidden={alone !== null && alone !== camera.id}
                enlarged={alone === camera.id}
                onEnlarge={
                  load.file.cameras.length > 1 ? () => setEnlarged((id) => nextEnlarged(id, camera.id)) : undefined
                }
              />
            ))}
          </div>
        </>
      )}
    </section>
  )
}

/**
 * The key's symbols sit on a small dark chip, so in light mode they keep the exact colours of the points drawn
 * over the (dark) video and still show on the page (scan 258, F3 and its check).
 */
function PointKey({ cls }: { cls: keyof typeof POINT_COLOUR }) {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <rect width="14" height="14" rx="3" fill="#0e1116" />
      {cls === 'sure' && <circle cx="7" cy="7" r="5" fill={POINT_COLOUR.sure} stroke="#0e1116" strokeWidth="1" />}
      {cls === 'used' && <circle cx="7" cy="7" r="4.2" fill="none" stroke={POINT_COLOUR.used} strokeWidth="2.4" />}
      {cls === 'unsure' && <path d="M3 3 11 11M11 3 3 11" stroke={POINT_COLOUR.unsure} strokeWidth="2.6" />}
    </svg>
  )
}

function drawPoint(ctx: CanvasRenderingContext2D, p: DrawnPoint, sx: (x: number) => number, sy: (y: number) => number) {
  const x = sx(p.x)
  const y = sy(p.y)
  if (p.rx !== null && p.ry !== null) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(sx(p.rx), sy(p.ry))
    ctx.stroke()
  }
  ctx.lineWidth = p.cls === 'sure' ? 1 : 2.4
  if (p.cls === 'sure') {
    ctx.fillStyle = POINT_COLOUR.sure
    ctx.strokeStyle = '#0e1116'
    ctx.beginPath()
    ctx.arc(x, y, 4.5, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  } else if (p.cls === 'used') {
    ctx.strokeStyle = POINT_COLOUR.used
    ctx.beginPath()
    ctx.arc(x, y, 4, 0, Math.PI * 2)
    ctx.stroke()
  } else {
    ctx.strokeStyle = POINT_COLOUR.unsure
    ctx.beginPath()
    ctx.moveTo(x - 4, y - 4)
    ctx.lineTo(x + 4, y + 4)
    ctx.moveTo(x + 4, y - 4)
    ctx.lineTo(x - 4, y + 4)
    ctx.stroke()
  }
}

/** Why a tile's video failed, found by asking the server for its first byte (scan F4: every failure read as HEVC). */
async function videoFailure(recording: string): Promise<string> {
  try {
    const response = await fetch(recordingVideoUrl(recording), { credentials: 'include', headers: { Range: 'bytes=0-0' } })
    if (response.status === 401 || response.status === 403) {
      return 'Your login session has ended, so this video could not be loaded. Log in again to see it; the points are drawn on a plain background.'
    }
    if (response.status === 404) return "This camera's video is missing on the server, so the points are drawn on a plain background."
    if (!response.ok) return 'This video could not be loaded. Reload the page to try again; the points are drawn on a plain background.'
    return CANNOT_PLAY
  } catch {
    return 'This video could not be loaded (the connection dropped). Reload the page to try again; the points are drawn on a plain background.'
  }
}

function CameraTile({
  file,
  camera,
  video,
  playback,
  picked = false,
  hidden = false,
  enlarged = false,
  onEnlarge,
}: {
  file: Points2dFile
  camera: CameraPoints
  video: { recording: string; slot: number; label: string } | null
  playback: Playback
  picked?: boolean
  /** another camera is enlarged */
  hidden?: boolean
  /** this camera is shown alone at full width */
  enlarged?: boolean
  /** Enlarge or Show all cameras; no button when there is only one camera */
  onEnlarge?: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const videoEl = useRef<HTMLVideoElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const missingText = useRef<HTMLParagraphElement>(null)
  const [videoProblem, setVideoProblem] = useState<string | null>(
    video ? null : 'The video for this camera could not be matched to a recording, so the points are drawn on a plain background.',
  )
  // the read-out under the pointer: the pointer's place in image pixels, kept so the words follow playback
  const [hover, setHover] = useState<string | null>(null)
  const pointer = useRef<{ x: number; y: number; reach: number } | null>(null)
  // the points shown now, for the pointer read-out
  const shown = useRef<DrawnPoint[]>([])
  // the word list: the frame it lists, following the player while it is paused
  const [listOpen, setListOpen] = useState(false)
  const [listFrame, setListFrame] = useState(0)
  const [playing, setPlaying] = useState(playback.get().playing)
  // the latest draw, for the video's own events (scan F1: a video loading while paused was never moved)
  const sync = useRef<() => void>(() => undefined)
  const seekStarted = useRef<number | null>(null)
  const seekDelay = useRef(0)
  const lastSeek = useRef<number | null>(null)
  // off screen, a tile's video waits (scan F9)
  const visible = useRef(true)

  useEffect(() => {
    let lastFrame = -1
    let lastSize = ''
    const draw = () => {
      const el = box.current
      const c = canvas.current
      if (!el || !c) return
      const state = playback.get()
      setPlaying(state.playing)
      const frame = frameAt(state.time, playback.fps, file.times.length)

      const v = videoEl.current
      if (v && !videoProblem && v.readyState >= 1) {
        if (!visible.current) {
          if (!v.paused) v.pause()
          // a hidden or off-screen video does not follow the player, so its last jump no longer holds (scan item 1)
          if (state.playing) lastSeek.current = null
        } else {
          const action = syncAction({
            playing: state.playing,
            seeking: v.seeking,
            current: v.currentTime,
            target: videoTime(file, camera, state.time),
            fps: camera.fps,
            seekDelay: seekDelay.current,
            rate: v.playbackRate,
          })
          const end = Number.isFinite(v.duration) ? v.duration - 0.05 : Infinity
          const seek = seekToSend(action, { playing: state.playing, lastSeek: lastSeek.current, end })
          lastSeek.current = seek.lastSeek
          if (seek.send !== null) v.currentTime = seek.send
          if (action.kind === 'rate') v.playbackRate = action.rate
          if (state.playing && v.paused && !v.ended) void v.play().catch(() => undefined)
          if (!state.playing && !v.paused) v.pause()
        }
      }

      // the list follows a paused player; before the early return, since pausing keeps the frame (fix check 1)
      if (!state.playing) setListFrame(frame)
      const w = el.clientWidth
      const h = el.clientHeight
      const size = `${w}x${h}`
      if (frame === lastFrame && size === lastSize) return
      const ratio = window.devicePixelRatio || 1
      // resizing a canvas clears and rebuilds it, so only when its size changes (scan flag B)
      if (size !== lastSize) {
        c.width = Math.round(w * ratio)
        c.height = Math.round(h * ratio)
      }
      lastFrame = frame
      lastSize = size
      const ctx = c.getContext('2d')
      if (!ctx) return
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
      ctx.clearRect(0, 0, w, h)
      const fit = containFit(camera.width, camera.height, w, h)
      const { points, missing } = pointsAt(file, camera, frame)
      shown.current = points
      for (const p of points) drawPoint(ctx, p, (x) => fit.dx + x * fit.scale, (y) => fit.dy + y * fit.scale)
      if (missingText.current) {
        missingText.current.textContent = missing.length
          ? `Not found at this moment: ${missing.map(jointLabel).join(', ')}.`
          : 'Every joint found at this moment.'
      }
      // the read-out follows the frame under a resting pointer, and the list follows a paused player
      const at = pointer.current
      if (at) {
        const p = nearestPoint(points, at.x, at.y, at.reach)
        setHover(p ? pointText(p) : null)
      }
    }
    sync.current = draw
    draw()
    const unsubscribe = playback.subscribe(draw)
    const observer = new ResizeObserver(draw)
    if (box.current) observer.observe(box.current)
    const seen = new IntersectionObserver((entries) => {
      visible.current = entries.some((e) => e.isIntersecting)
      draw()
    })
    if (box.current) seen.observe(box.current)
    return () => {
      unsubscribe()
      observer.disconnect()
      seen.disconnect()
      sync.current = () => undefined
    }
  }, [file, camera, playback, videoProblem])

  // the video's source is set here and taken away when the tile closes, so the browser stops downloading it
  // (scan F9). Set in the same effect it is removed in: React runs an effect, its cleanup and the effect again
  // in development, and a source given as an attribute would not come back after that cleanup
  const src = video && !videoProblem ? recordingVideoUrl(video.recording) : null
  useEffect(() => {
    const v = videoEl.current
    if (!v || !src) return
    v.src = src
    return () => {
      v.pause()
      v.removeAttribute('src')
      v.load()
    }
  }, [src])

  // Escape closes the pointer read-out (WCAG 2.2, 1.4.13)
  useEffect(() => {
    if (!hover) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // this Escape is used: Big view stays (bigView.ts)
        e.preventDefault()
        pointer.current = null
        setHover(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hover])

  const onMove = (e: MouseEvent<HTMLDivElement>) => {
    const el = box.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const fit = containFit(camera.width, camera.height, r.width, r.height)
    if (!fit.scale) return
    const at = { x: (e.clientX - r.left - fit.dx) / fit.scale, y: (e.clientY - r.top - fit.dy) / fit.scale, reach: 14 / fit.scale }
    pointer.current = at
    const p = nearestPoint(shown.current, at.x, at.y, at.reach)
    setHover(p ? pointText(p) : null)
  }

  const onVideoError = (code: number | undefined) => {
    if (!video) return
    // the browser's own reason first: a dropped download or a picture it could not decode (fix check 4)
    if (code === 2) {
      setVideoProblem('This video stopped loading (the connection dropped). Reload the page to try again; the points are drawn on a plain background.')
      return
    }
    if (code === 3) {
      setVideoProblem("This video could not be decoded: the file may be damaged, or in a format this browser can't play. The points are drawn on a plain background.")
      return
    }
    void videoFailure(video.recording).then(setVideoProblem)
  }

  const title = video?.label ?? camera.id
  const listed = listOpen ? pointsAt(file, camera, listFrame) : null

  return (
    <figure
      className={['ctile', picked && 'ctile--picked', enlarged && 'ctile--enlarged'].filter(Boolean).join(' ')}
      id={`ctile-${camera.id}`}
      hidden={hidden}
    >
      {/* the caption stays the figure's first child (its name); the button sits beside it by CSS grid */}
      <figcaption className="ctile__name">
        {title}
        {picked && <span className="ctile__picked"> · picked from the timeline</span>}
      </figcaption>
      {onEnlarge && (
        <button type="button" className="btn btn--ghost btn--sm ctile__enlarge" onClick={onEnlarge}>
          {enlarged ? 'Show all cameras' : 'Enlarge'}
        </button>
      )}
      <div
        className={onEnlarge ? 'ctile__screen ctile__screen--zoom' : 'ctile__screen'}
        ref={box}
        // --ctile-ar lets Big view size the box from the window's height and the card's width (scan item 5)
        style={{ aspectRatio: `${camera.width} / ${camera.height}`, ['--ctile-ar' as string]: camera.width / camera.height }}
        // a pointer shortcut for the Enlarge button above it
        onClick={onEnlarge}
        onMouseMove={onMove}
        onMouseLeave={() => {
          pointer.current = null
          setHover(null)
        }}
      >
        {video && !videoProblem && (
          <video
            ref={videoEl}
            className="ctile__video"
            crossOrigin="use-credentials"
            muted
            playsInline
            preload="metadata"
            aria-label={`${title}: its video`}
            onError={(e) => onVideoError(e.currentTarget.error?.code)}
            // put at the right moment as soon as it can be, also while paused (scan F1)
            onLoadedMetadata={() => sync.current()}
            onSeeking={() => {
              seekStarted.current = performance.now()
            }}
            onSeeked={() => {
              if (seekStarted.current !== null) seekDelay.current = (performance.now() - seekStarted.current) / 1000
              seekStarted.current = null
              sync.current()
            }}
            // a browser without the video's codec may load the file and play only its sound: no picture size
            onLoadedData={(e) => {
              if (e.currentTarget.videoWidth === 0) setVideoProblem(CANNOT_PLAY)
              else sync.current()
            }}
          />
        )}
        <canvas ref={canvas} className="ctile__canvas" aria-hidden="true" />
      </div>
      {/* under the picture, so it covers no joint; mouse only, the list below gives the same words (fix check 6) */}
      <p className="ctile__hover" aria-hidden="true">
        {hover ?? '\u00a0'}
      </p>
      {videoProblem && <p className="ctile__note">{videoProblem}</p>}
      <p ref={missingText} className="ctile__missing" />
      <details className="ctile__list" onToggle={(e) => setListOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>Every point at this moment, in words</summary>
        {listed && (
          <>
            <p className="ctile__note">
              {playing
                ? 'The player is running: pause it (K or Space) and this list shows the moment on screen.'
                : `At ${clockText(listFrame / playback.fps)}.`}
            </p>
            <ul>
              {listed.points.map((p) => (
                <li key={p.joint}>{pointText(p)}</li>
              ))}
              {listed.missing.map((j) => (
                <li key={j}>{jointLabel(j)}: not found</li>
              ))}
            </ul>
          </>
        )}
      </details>
    </figure>
  )
}
