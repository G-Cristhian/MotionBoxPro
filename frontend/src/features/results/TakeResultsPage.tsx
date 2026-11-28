import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useSettings } from '@/app/SettingsProvider'
import { AlertIcon } from '@/components/ui/Icons'
import { ApiError } from '@/lib/django'
import {
  getMotion,
  getVersionResults,
  loadVersionBvhText,
  POSE_LABEL,
  SOURCE_LABEL,
  type ApiMotion,
  type ApiVersionResults,
} from '@/lib/motions'
import type { Motion } from '@/features/viewer/motion'
import { createReplyGate, loadTake } from './loadTake'
import { panelRows, sceneReadout } from './panel'
import type { PanelRow, SceneTarget } from './panel'
import { frameAt } from './playback'
import { buildQualityTable } from './quality'
import { QualityPanel } from './QualityPanel'
import { QualityLegend } from './QualityLegend'
import { JointSummary } from './JointSummary'
import { useVersionQuality } from './useVersionQuality'
import { createPlayback } from './playback'
import type { Playback } from './playback'
import { startPlaybackLoop } from './playbackLoop'
import { playbackKey } from './playbackKeys'
import type { KeyTarget } from './playbackKeys'
import { pollFailureIsFinal, viewState } from './resultsState'
import type { MotionLoad } from './resultsState'
import { hasWebGL, SceneErrorBoundary } from './sceneSupport'
import type { ViewControls } from './sceneSupport'
import { CameraList } from './CameraList'
import { clockText, Transport } from './Transport'
import { ViewButtons } from './ViewButtons'
import '@/features/projects/projects.css'
import './results.css'

// the 3D scene and the skeleton parser pull in three.js, so they load only when a take is shown
const ResultsScene = lazy(() => import('./ResultsScene').then((m) => ({ default: m.ResultsScene })))

/** How often a take that is still processing is asked about again. */
const POLL_MS = 3000

type SkeletonLoad =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; motion: Motion; playback: Playback }

function errorLoad(err: unknown): MotionLoad {
  if (err instanceof ApiError) return { kind: 'error', status: err.status ?? null, message: err.message }
  return { kind: 'error', status: 0, message: err instanceof Error ? err.message : String(err) }
}

function camerasFailed(err: unknown) {
  return `Camera positions could not be loaded (${err instanceof Error ? err.message : String(err)}).`
}

/** True when the user asked for less movement, in the browser or in this site's settings. */
function wantsLessMotion(animation: string) {
  const media = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  return animation !== 'full' || Boolean(media)
}

function keyTarget(target: EventTarget): KeyTarget {
  if (target instanceof HTMLButtonElement) return 'button'
  if (target instanceof HTMLInputElement && target.type === 'range') return 'range'
  return 'other'
}

/**
 * The results view of one take (a motion version): its skeleton playing in 3D on the desktop
 * preview's floor grid, with the desktop preview's transport. Reached at
 * /motions/:motionId/versions/:number/results, linked from the motion page.
 */
export function TakeResultsPage() {
  const { motionId, number: numberParam } = useParams()
  const { settings } = useSettings()
  const [load, setLoad] = useState<MotionLoad>({ kind: 'loading' })
  const [detail, setDetail] = useState<ApiMotion | null>(null)
  // cameras and progress; the view still works without them, so a failure here is only a notice
  const [results, setResults] = useState<ApiVersionResults | null>(null)
  const [resultsProblem, setResultsProblem] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [skeleton, setSkeleton] = useState<SkeletonLoad>({ kind: 'idle' })
  const controlsRef = useRef<ViewControls | null>(null)
  // the 3D view crashed: its buttons would do nothing, so they go
  const [sceneCrashed, setSceneCrashed] = useState(false)
  const webgl = useMemo(hasWebGL, [])

  // each load gets a number; a reply that arrives after a newer one has been applied is dropped,
  // so a slow poll cannot put an old status back on screen, and a slow server cannot starve the page
  const gate = useRef(createReplyGate())
  // the version the address names now, for replies that land after the user has moved on
  const currentNumber = useRef(numberParam)
  currentNumber.current = numberParam
  const currentMotion = useRef(motionId)
  currentMotion.current = motionId
  // a poll that failed while waiting: the page keeps waiting and keeps asking, and says so
  const [pollProblem, setPollProblem] = useState<string | null>(null)

  const fetchMotion = useCallback(
    async (signal: { cancelled: boolean }, mode: 'load' | 'poll') => {
      if (!motionId) return
      const id = gate.current.issue()
      const out = await loadTake(
        { getMotion: () => getMotion(motionId), getResults: (number) => getVersionResults(motionId, number) },
        numberParam,
      )
      if (signal.cancelled || !gate.current.accept(id)) return
      if (!out.motion) {
        const status = out.motionError instanceof ApiError ? (out.motionError.status ?? null) : null
        if (mode === 'poll' && !pollFailureIsFinal(status)) {
          const reason = out.motionError
          setPollProblem(
            `Lost contact with the server (${reason instanceof Error ? reason.message : String(reason)}). Still trying every few seconds.`,
          )
        } else {
          setLoad(errorLoad(out.motionError))
        }
        return
      }
      setPollProblem(null)
      setDetail(out.motion)
      if (out.results) {
        setResults(out.results)
        setResultsProblem(null)
      } else if (out.resultsError !== undefined) {
        setResults(null)
        setResultsProblem(camerasFailed(out.resultsError))
      }
      setLoad({ kind: 'loaded', versions: out.motion.versions })
    },
    [motionId, numberParam],
  )

  // the motion, again on "Try again"
  useEffect(() => {
    const signal = { cancelled: false }
    setLoad({ kind: 'loading' })
    // a different motion's name must not stay on screen while this one loads (round 3, 3.9)
    setDetail(null)
    setResults(null)
    setResultsProblem(null)
    setPollProblem(null)
    void fetchMotion(signal, 'load')
    return () => {
      signal.cancelled = true
    }
  }, [fetchMotion, attempt])

  // "Try again" on the cameras: asks results/ alone, leaving the skeleton playing
  const [retryingCameras, setRetryingCameras] = useState(false)
  const retryCameras = async () => {
    if (!motionId || !numberParam) return
    const asked = numberParam
    const askedMotion = motionId
    // a reply for a version or motion the user has since left (Back or Forward) is not shown
    const stillHere = () => currentNumber.current === asked && currentMotion.current === askedMotion
    setRetryingCameras(true)
    try {
      const reply = await getVersionResults(motionId, Number(asked))
      if (!stillHere()) return
      setResults(reply)
      setResultsProblem(null)
    } catch (err) {
      if (stillHere()) setResultsProblem(camerasFailed(err))
    } finally {
      setRetryingCameras(false)
    }
  }

  const state = viewState(load, numberParam)

  // a take still processing is asked about again until it has finished or failed
  const processing = state.kind === 'processing'
  useEffect(() => {
    if (!processing) return
    const signal = { cancelled: false }
    const id = window.setInterval(() => void fetchMotion(signal, 'poll'), POLL_MS)
    return () => {
      signal.cancelled = true
      window.clearInterval(id)
    }
  }, [processing, fetchMotion])

  // the skeleton, once the version is done
  const readyNumber = state.kind === 'ready' ? state.number : null
  const lessMotion = wantsLessMotion(settings.animation)
  useEffect(() => {
    if (!motionId || readyNumber === null) {
      setSkeleton({ kind: 'idle' })
      return
    }
    const controller = new AbortController()
    setSkeleton({ kind: 'loading' })
    Promise.all([loadVersionBvhText(motionId, readyNumber, controller.signal), import('@/features/viewer/motion')])
      .then(([text, { motionFromBvh }]) => {
        if (controller.signal.aborted) return
        const motion = motionFromBvh(text, `v${readyNumber}`)
        const playback = createPlayback({ frames: motion.times.length, fps: motion.fps })
        // a one-frame take has nothing to play, so it does not start "playing" (round 3, 3.B)
        if (!lessMotion && playback.duration > 0) playback.play()
        setSkeleton({ kind: 'ready', motion, playback })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        const message = err instanceof Error ? err.message : String(err)
        setSkeleton({ kind: 'error', message: `The skeleton could not be shown. ${message}` })
      })
    return () => controller.abort()
    // lessMotion only decides whether a newly loaded take starts playing, so it is left out
  }, [motionId, readyNumber, attempt])

  // the page moves the clock, so playback works with or without the 3D view
  const loadedPlayback = skeleton.kind === 'ready' ? skeleton.playback : null
  useEffect(() => {
    if (!loadedPlayback) return
    setSceneCrashed(false)
    return startPlaybackLoop(loadedPlayback)
  }, [loadedPlayback])

  // per-frame quality: the version's stored file, the development sample, or a reason (useVersionQuality.ts)
  const { quality, retry: retryQuality } = useVersionQuality({
    motionId,
    number: readyNumber,
    frames: skeleton.kind === 'ready' ? skeleton.playback.frames : null,
    results,
    resultsProblem,
  })

  // every joint's and bone's class on every frame, built once per take
  const table = useMemo(() => {
    // the file carries its own joint table, so colours never wait on the cameras call (round 2, 2.6)
    if (quality.kind !== 'ready' || skeleton.kind !== 'ready') return null
    return buildQualityTable(quality.file, skeleton.motion.joints, skeleton.motion.bones)
  }, [quality, skeleton])
  const thresholds =
    quality.kind === 'ready' ? quality.file.thresholds_px : (results?.thresholds_px ?? { good: 3, bad: 10 })

  // the panel's rows, and the joint picked in it (drawn larger in the 3D view)
  const rows = useMemo(() => (skeleton.kind === 'ready' ? panelRows(skeleton.motion.joints) : []), [skeleton])
  const [selectedJoint, setSelectedJoint] = useState<number | null>(null)
  // the joint or bone under the pointer in the 3D view, and its words, kept current during playback
  const [pointed, setPointed] = useState<SceneTarget | null>(null)
  const pointedText = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (!pointed || skeleton.kind !== 'ready') return
    const { motion, playback } = skeleton
    const show = () => {
      if (pointedText.current) {
        const f = frameAt(playback.get().time, playback.fps, playback.frames)
        pointedText.current.textContent = sceneReadout(table, motion.joints, motion.bones, pointed, f)
      }
    }
    show()
    return playback.subscribe(show)
  }, [pointed, skeleton, table])
  // a pick in the whole-take table also moves the panel's cursor and read-out there; it is stamped
  // with its take, so another version opened in place never starts on it (check round 1, flag A)
  const [panelGoTo, setPanelGoTo] = useState<{ row: number; frame: number; seq: number; take: Motion } | null>(null)
  const jumpFromTable = (row: PanelRow, frame: number) => {
    if (skeleton.kind !== 'ready') return
    jumpTo(row, frame)
    const take = skeleton.motion
    setPanelGoTo((g) => ({ row: rows.indexOf(row), frame, seq: (g?.seq ?? 0) + 1, take }))
  }
  const viewerRef = useRef<HTMLDivElement>(null)
  const showPlayer = () => {
    const viewer = viewerRef.current
    if (!viewer) return
    viewer.scrollIntoView({ block: 'start', behavior: lessMotion ? 'auto' : 'smooth' })
    viewer.querySelector<HTMLElement>('.results__canvaswrap, button')?.focus({ preventScroll: true })
  }
  const jumpTo = (row: PanelRow, frame: number) => {
    if (skeleton.kind !== 'ready') return
    skeleton.playback.scrub(frame / skeleton.playback.fps)
    setSelectedJoint(row.jointIndex)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (skeleton.kind !== 'ready') return
    const action = playbackKey(e, keyTarget(e.target))
    if (!action) return
    e.preventDefault()
    const { playback } = skeleton
    if (action.kind === 'swallow') return
    if (action.kind === 'toggle') playback.toggle()
    else if (action.kind === 'jump') playback.jump(action.seconds)
    else playback.step(action.frames)
  }

  const retry = () => setAttempt((n) => n + 1)
  // why no cameras are drawn, if none are
  const cameraProblem = results ? results.cameras_problem : resultsProblem
  const version = detail?.versions.find((v) => String(v.number) === numberParam) ?? null
  const motionLink = motionId ? `/motions/${motionId}` : '/motions'

  return (
    <>
      <div className="ws__bar">
        <nav className="ws__crumbs" aria-label="Breadcrumb">
          <Link to="/motions">Motions</Link>
          <span className="results__sep" aria-hidden="true">
            /
          </span>
          {detail ? <Link to={motionLink}>{detail.name}</Link> : <span>Motion</span>}
          <span className="results__sep" aria-hidden="true">
            /
          </span>
          <b aria-current="page">{numberParam ? `Version ${numberParam} results` : 'Results'}</b>
        </nav>
      </div>

      <div className="results">
        <h1 className="results__title">
          {detail ? `${detail.name}: version ${numberParam} results` : 'Take results'}
        </h1>

        {state.kind === 'loading' && (
          <p className="results__notice" role="status">
            Loading the take…
          </p>
        )}
        {state.kind === 'not-found' && (
          <div className="results__notice results__notice--problem" role="alert">
            <AlertIcon />
            <div>
              <p>
                <b>This take was not found, or it is not yours.</b>
              </p>
              <p>
                <Link to="/motions">Back to your motions</Link>
              </p>
            </div>
          </div>
        )}
        {state.kind === 'signed-out' && (
          <div className="results__notice results__notice--problem" role="alert">
            <AlertIcon />
            <div>
              <p>
                <b>Your login session has ended.</b>
              </p>
              <p>
                {/* a full page load, so the site checks the login again and shows the login page */}
                <a href="/login">Log in again</a> to see this take.
              </p>
            </div>
          </div>
        )}
        {(state.kind === 'unreachable' || state.kind === 'error') && (
          <div className="results__notice results__notice--problem" role="alert">
            <AlertIcon />
            <div>
              <p>
                <b>{state.message}</b>
              </p>
              <button type="button" className="btn btn--ghost btn--sm" onClick={retry}>
                Try again
              </button>
            </div>
          </div>
        )}
        {state.kind === 'processing' && (
          <p className="results__notice" role="status">
            This take is still processing (
            {state.status === 'queued'
              ? 'waiting to start'
              : results?.stage_label
                ? `running: ${results.stage_label.toLowerCase()}`
                : 'running'}
            ). The results will show here when it has finished.
          </p>
        )}
        {state.kind === 'processing' && pollProblem && (
          <p className="results__notice results__notice--problem" role="alert">
            {pollProblem}
          </p>
        )}
        {state.kind === 'failed' && (
          <div className="results__notice results__notice--problem" role="alert">
            <AlertIcon />
            <div>
              <p>
                <b>Processing failed:</b> {state.error}
              </p>
              <p>
                <Link to={motionLink}>Back to the motion</Link> to try another render.
              </p>
            </div>
          </div>
        )}

        {state.kind === 'ready' && (
          <div className="results__layout">
            <div className="results__main">
            <div
              className="results__viewer"
              ref={viewerRef}
              onKeyDown={onKeyDown}
              role="group"
              aria-label="Take player"
              aria-describedby="results-keys"
            >
              <div className="results__scene">
                {/* Only the drawing itself is the image; every message sits outside it, so screen
                    readers hear them (role="img" hides its contents) */}
                {!webgl ? (
                  <div className="results__scene-message" role="alert">
                    This browser can&apos;t show the 3D view (WebGL is turned off or not supported). Try Chrome, Edge
                    or Firefox with hardware acceleration on.
                  </div>
                ) : skeleton.kind === 'ready' ? (
                  <SceneErrorBoundary onCrash={() => setSceneCrashed(true)}>
                    <Suspense
                      fallback={
                        <div className="results__scene-message" role="status">
                          Loading the 3D view…
                        </div>
                      }
                    >
                      <div
                        className="results__canvaswrap"
                        tabIndex={0}
                        role="img"
                        aria-label="3D view of the take's skeleton on a floor grid. Drag to rotate, wheel or pinch to zoom, or use the view buttons."
                      >
                        <ResultsScene
                          motion={skeleton.motion}
                          playback={skeleton.playback}
                          controlsRef={controlsRef}
                          cameras={results?.cameras ?? null}
                          calibrationGoodPx={results?.calibration_good_px ?? 3}
                          table={table}
                          selectedJoint={selectedJoint}
                          onPoint={setPointed}
                        />
                      </div>
                    </Suspense>
                  </SceneErrorBoundary>
                ) : skeleton.kind === 'error' ? null : (
                  <div className="results__scene-message" role="status">
                    Loading the skeleton…
                  </div>
                )}
                {skeleton.kind === 'error' && (
                  <div className="results__scene-message" role="alert">
                    <p>{skeleton.message}</p>
                    <button type="button" className="btn btn--white btn--sm" onClick={retry}>
                      Try again
                    </button>
                  </div>
                )}
                {webgl && !sceneCrashed && skeleton.kind === 'ready' && <ViewButtons controlsRef={controlsRef} />}
                {/* the number behind what the pointer is over; keyboard and screen-reader users get the same from the panel */}
                {pointed && <p ref={pointedText} className="results__pointed" aria-hidden="true" />}
                {skeleton.kind === 'ready' && cameraProblem && (
                  <div className="results__scene-notice" role="status">
                    <span>{cameraProblem}</span>
                    {/* a failed call can be asked again; a take without camera data cannot */}
                    {!results && resultsProblem && (
                      <button
                        type="button"
                        className="btn btn--white btn--sm"
                        onClick={() => void retryCameras()}
                        disabled={retryingCameras}
                      >
                        {retryingCameras ? 'Trying…' : 'Try again'}
                      </button>
                    )}
                  </div>
                )}
              </div>
              {skeleton.kind === 'ready' && <Transport playback={skeleton.playback} />}
              <p className="results__keys" id="results-keys">
                Keys while the player has focus: K or Space play and pause, J and L jump 10 seconds, comma and period
                step one frame, arrows on the time bar jump 5 seconds.
              </p>
            </div>
            {skeleton.kind === 'ready' && (
              <QualityPanel
                rows={rows}
                table={table}
                file={quality.kind === 'ready' ? quality.file : null}
                playback={skeleton.playback}
                missingReason={quality.kind === 'missing' ? quality.reason : 'Loading the joint quality…'}
                onJump={jumpTo}
                onPlaybackKey={onKeyDown}
                cameraLabels={Object.fromEntries((results?.cameras ?? []).map((c) => [c.camera_id, c.label]))}
                goTo={panelGoTo && skeleton.kind === 'ready' && panelGoTo.take === skeleton.motion ? panelGoTo : null}
              />
            )}
            {skeleton.kind === 'ready' && (
              <JointSummary
                table={table}
                rows={rows}
                // the stored summary stands in only once the per-frame file is known to be missing
                summary={quality.kind === 'missing' ? (results?.quality_summary ?? null) : null}
                fps={skeleton.playback.fps}
                onJump={jumpFromTable}
                onShowPlayer={showPlayer}
              />
            )}
            </div>

            <aside className="results__side" aria-label="About this take">
              <h2 className="eyebrow">Take</h2>
              <dl className="results__facts">
                {version && (
                  <>
                    <dt>Version</dt>
                    <dd>
                      v{version.number} · {SOURCE_LABEL[version.source] ?? version.source}
                      {version.source === 'pipeline' && POSE_LABEL[version.pose_model]
                        ? ` · ${POSE_LABEL[version.pose_model]}`
                        : ''}
                    </dd>
                  </>
                )}
                {detail && (
                  <>
                    <dt>Cameras</dt>
                    <dd>{detail.recordings.length}</dd>
                  </>
                )}
                {skeleton.kind === 'ready' && (
                  <>
                    <dt>Length</dt>
                    <dd className="mono">{clockText(skeleton.playback.duration)}</dd>
                    <dt>Frames</dt>
                    <dd className="mono">
                      {skeleton.playback.frames.toLocaleString()} at {Math.round(skeleton.motion.fps)} fps
                    </dd>
                  </>
                )}
              </dl>
              <h2 className="eyebrow">Joint quality</h2>
              {quality.kind === 'ready' ? (
                <p className="results__muted" role="status">
                  Recorded for {quality.file.frames.toLocaleString()} frames from {quality.file.cameras.length} cameras.
                  {quality.file.rebuilt && (
                    <> Approximate: rebuilt from an older run, so a few joints may differ from a fresh one.</>
                  )}
                  {quality.source === 'sample' && (
                    <span className="results__sample"> From a sample file (development only).</span>
                  )}
                </p>
              ) : quality.kind === 'missing' ? (
                <div className="results__muted" role="status">
                  <p>{quality.reason}</p>
                  {quality.canRetry && (
                    <button type="button" className="btn btn--ghost btn--sm" onClick={retryQuality}>
                      Try again
                    </button>
                  )}
                </div>
              ) : quality.kind === 'loading' ? (
                <p className="results__muted" role="status">
                  Loading the joint quality…
                </p>
              ) : null}
              <QualityLegend
                thresholds={thresholds}
                hasQuality={table !== null}
                calibrationGoodPx={results?.calibration_good_px ?? 3}
              />
              <h2 className="eyebrow">Cameras and calibration error</h2>
              <CameraList
                cameras={results?.cameras ?? null}
                problem={cameraProblem}
                goodPx={results?.calibration_good_px ?? 3}
              />
              <p className="results__back">
                <Link to={motionLink}>Back to the motion</Link>
              </p>
            </aside>
          </div>
        )}
      </div>
    </>
  )
}
