import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { useSettings } from '@/app/SettingsProvider'
import { loadVersionBvhText, type ApiVersionResults } from '@/lib/motions'
import type { Motion } from '@/features/viewer/motion'
import { KeyboardIcon } from '@/components/ui/Icons'
import { KeptTabs } from '@/components/ui/KeptTabs'
import { MarkTable } from './MarkTable'
import { PopButton } from './PopButton'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { AtAGlance } from './AtAGlance'
import { calibrationNoticeFor } from './calibrationWarning'
import { CameraTiles } from './CameraTiles'
import { CameraList } from './CameraList'
import { JointSummary } from './JointSummary'
import { panelRows, sceneReadout } from './panel'
import type { PanelRow, SceneTarget } from './panel'
import { createPlayback, frameAt } from './playback'
import type { Playback } from './playback'
import { startPlaybackLoop } from './playbackLoop'
import { playbackKey } from './playbackKeys'
import type { KeyTarget } from './playbackKeys'
import { buildQualityTable } from './quality'
import { QualityLegend } from './QualityLegend'
import { QualityPanel } from './QualityPanel'
import { QualityTimeline } from './QualityTimeline'
import { useBigView } from './bigView'
import { findAllMarks, skeletonJointFor, type TimelineMark } from './marks'
import { hasWebGL, SceneErrorBoundary } from './sceneSupport'
import type { ViewControls } from './sceneSupport'
import { clockText, Transport } from './Transport'
import { useVersionQuality } from './useVersionQuality'
import { ViewButtons } from './ViewButtons'
import './results.css'

// the 3D scene and the skeleton parser pull in three.js, so they load only when a take is shown
const ResultsScene = lazy(() => import('./ResultsScene').then((m) => ({ default: m.ResultsScene })))

type SkeletonLoad =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; motion: Motion; playback: Playback }

/** True when the user asked for less movement, in the browser or in this site's settings. */
function wantsLessMotion(animation: string) {
  const media = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  return animation !== 'full' || Boolean(media)
}

function keyTarget(target: EventTarget): KeyTarget {
  if (target instanceof HTMLButtonElement) return 'button'
  if (target instanceof HTMLInputElement && target.type === 'range') return 'range'
  // the calibration banner's summary and the gear's checkboxes take Space themselves, as a button does
  if (target instanceof HTMLInputElement && target.type === 'checkbox') return 'button'
  if (target instanceof HTMLElement && target.tagName === 'SUMMARY') return 'button'
  return 'other'
}

const KEYS_TEXT =
  'Keys while the player has focus: K or Space play and pause, J and L jump 10 seconds, comma and period step one frame, arrows on the time bar jump 5 seconds.'

/** The side panel's tabs (tab mock-ups, 2026-11-30). */
export type SideTab = 'overview' | 'setup' | 'export'

/**
 * The results of one finished version: its skeleton playing in 3D with the cameras where they stood,
 * the quality timeline (a spike graph of the worst joint that opens into a row per joint), the
 * whole-take table, and beside them the at-a-glance numbers, the legend and the camera list.
 *
 * It renders two siblings, the main column and the side column, so the motion page can put them in
 * its own grid (desktop port SPEC, "B, inside the motion page") and the version's own page in its.
 */
export function VersionResults({
  motionId,
  number,
  stage,
  results,
  resultsProblem,
  onRetryResults,
  retryingResults,
  mainClassName,
  sideClassName,
  notice,
  banner,
  sideBelow,
  tab,
  onTabChange,
  overviewTop,
  overviewBottom,
  setup,
  exportPanel,
}: {
  motionId: string
  /** the version shown; undefined when the motion has none yet */
  number: number | undefined
  /**
   * There is no finished take to show (no version yet, or it is queued, running or failed): the scene
   * shows the empty floor with this message, and the skeleton loads into the same scene once the
   * render is done. Leave it out for a finished version.
   */
  stage?: { message: string; details?: string[] } | null
  /** the results endpoint's answer; null while loading or when it failed */
  results: ApiVersionResults | null
  /** why the results endpoint could not be read, when it could not */
  resultsProblem: string | null
  onRetryResults: () => void
  retryingResults: boolean
  mainClassName: string
  sideClassName: string
  /** a line above the player, such as why a cancel did not stop this version */
  notice?: string | null
  /** between the 3D view and the transport, beside the calibration banner (the motion page's render progress) */
  banner?: ReactNode
  /** pinned under the side panel's tabs, always visible (the motion page's run log) */
  sideBelow?: ReactNode
  /**
   * The side panel's tab: Overview (this view's numbers), Setup and Export (tab mock-ups, 2026-11-30). The page
   * keeps it, so "New version" can open Setup and the header's "Export take" can open Export.
   */
  tab: SideTab
  onTabChange: (tab: SideTab) => void
  /** at the top of Overview (the version page's take facts) */
  overviewTop?: ReactNode
  /** at the bottom of Overview (the settings this version was made with, the version comparison) */
  overviewBottom?: ReactNode
  setup: ReactNode
  exportPanel: ReactNode
}) {
  const { settings, theme: themeNow, update } = useSettings()
  // the gear's "Show the cameras in the 3D view"; the camera list and the 2D views stay either way
  const [showCameras, setShowCameras] = useState(true)
  // the capture quality card's tab
  const [qualityTab, setQualityTab] = useState<'stretches' | 'joints' | 'cameras'>('stretches')
  const [attempt, setAttempt] = useState(0)
  const [skeleton, setSkeleton] = useState<SkeletonLoad>({ kind: 'idle' })
  // Try again on the skeleton keeps its message and button ("Trying…") until the answer, so keyboard focus stays;
  // the player then takes it (issue #247). The cameras' and the quality's Try again do the same.
  const [skeletonRetrying, setSkeletonRetrying] = useState(false)
  const keepSkeleton = useRef(false)
  const skeletonFocus = useRetryFocus()
  const camerasFocus = useRetryFocus()
  const qualityFocus = useRetryFocus()
  const qualityHeading = useRef<HTMLHeadingElement>(null)
  const controlsRef = useRef<ViewControls | null>(null)
  // the 3D view crashed: its buttons would do nothing, so they go
  const [sceneCrashed, setSceneCrashed] = useState(false)
  const webgl = useMemo(hasWebGL, [])
  const lessMotion = wantsLessMotion(settings.animation)
  // a render kept with a calibration error over the limit says so above the player (issue #191)
  const calibration = number === undefined ? null : calibrationNoticeFor(results, number)
  // nothing finished to load: the empty scene waits for the render
  const pending = Boolean(stage) || number === undefined

  // the skeleton
  useEffect(() => {
    if (pending || number === undefined) {
      setSkeleton({ kind: 'idle' })
      return
    }
    const controller = new AbortController()
    if (!keepSkeleton.current) setSkeleton({ kind: 'loading' })
    Promise.all([loadVersionBvhText(motionId, number, controller.signal), import('@/features/viewer/motion')])
      .then(([text, { motionFromBvh }]) => {
        if (controller.signal.aborted) return
        keepSkeleton.current = false
        setSkeletonRetrying(false)
        const motion = motionFromBvh(text, `v${number}`)
        const playback = createPlayback({ frames: motion.times.length, fps: motion.fps })
        // a one-frame take has nothing to play, so it does not start "playing" (round 3, 3.B)
        // "Freeze the 3D viewport until I press play" (Settings) also keeps it still
        if (!lessMotion && !settings.freezeViewport && playback.duration > 0) playback.play()
        setSkeleton({ kind: 'ready', motion, playback })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        keepSkeleton.current = false
        setSkeletonRetrying(false)
        const message = err instanceof Error ? err.message : String(err)
        setSkeleton({ kind: 'error', message: `The skeleton could not be shown. ${message}` })
      })
    return () => controller.abort()
    // lessMotion and the freeze setting only decide whether a newly loaded take starts playing, so they are left out
  }, [motionId, number, attempt, pending])

  // the page moves the clock, so playback works with or without the 3D view
  const loadedPlayback = skeleton.kind === 'ready' ? skeleton.playback : null
  useEffect(() => {
    if (!loadedPlayback) return
    setSceneCrashed(false)
    return startPlaybackLoop(loadedPlayback)
  }, [loadedPlayback])

  // per-frame quality: the version's stored file, the development sample, or a reason (useVersionQuality.ts)
  const { quality, retry: retryQuality, retrying: retryingQuality } = useVersionQuality({
    motionId,
    number: number ?? null,
    frames: skeleton.kind === 'ready' ? skeleton.playback.frames : null,
    results,
    resultsProblem,
  })

  // where keyboard focus goes after a Try again pressed from the keyboard (issue #247): the player, or the quality
  // heading, once the reload worked; the button again when it failed
  const player = () =>
    viewerRef.current?.querySelector<HTMLElement>('.results__canvaswrap') ?? viewerRef.current ?? null
  useEffect(() => {
    if (!skeletonRetrying) skeletonFocus.settle(skeleton.kind === 'ready' ? player() : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skeletonRetrying])
  useEffect(() => {
    if (!retryingResults) camerasFocus.settle(results ? player() : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryingResults])
  useEffect(() => {
    // the button again only while it is still offered; any other answer is read from the heading
    const offered = quality.kind === 'missing' && quality.canRetry
    if (!retryingQuality) qualityFocus.settle(offered ? null : qualityHeading.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryingQuality])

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

  // the per-joint rows under the spike graph: closed until opened (mock-up A-closed)
  const [jointsOpen, setJointsOpen] = useState(false)
  // a pick in the whole-take table or the spike graph also moves the panel's cursor and read-out there;
  // it is stamped with its take, so another version opened in place never starts on it (check round 1, flag A)
  const [panelGoTo, setPanelGoTo] = useState<{ row: number; frame: number; seq: number; take: Motion } | null>(null)
  const viewerRef = useRef<HTMLDivElement>(null)
  // the left column, which Big view shows full screen (bigView.ts)
  const mainRef = useRef<HTMLDivElement>(null)
  const bigView = useBigView(mainRef, skeleton.kind === 'ready')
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
  const pointPanelAt = (row: PanelRow, frame: number) => {
    if (skeleton.kind !== 'ready') return
    const take = skeleton.motion
    setPanelGoTo((g) => ({ row: rows.indexOf(row), frame, seq: (g?.seq ?? 0) + 1, take }))
  }
  const jumpFromTable = (row: PanelRow, frame: number) => {
    jumpTo(row, frame)
    pointPanelAt(row, frame)
    setJointsOpen(true)
  }
  // a click on the spike graph: playback goes there, and the worst joint at that moment is picked
  const jumpFromTimeline = (frame: number, jointIndex: number) => {
    if (skeleton.kind !== 'ready') return
    const row = rows.find((r) => r.jointIndex === jointIndex)
    if (row) {
      jumpTo(row, frame)
      pointPanelAt(row, frame)
    } else {
      skeleton.playback.scrub(frame / skeleton.playback.fps)
    }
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

  // why no cameras are drawn, if none are
  const cameraProblem = results ? results.cameras_problem : resultsProblem
  const jointNames = skeleton.kind === 'ready' ? skeleton.motion.joints : []
  // the timeline's marks (SPEC-wave2.md item 9) and the camera a mark picked in the 2D view
  const cameraLabelMap = useMemo(
    () => Object.fromEntries((results?.cameras ?? []).map((c) => [c.camera_id, c.label])),
    [results],
  )
  const { marks, total: totalMarks } = useMemo(
    () => (quality.kind === 'ready' ? findAllMarks(quality.file, cameraLabelMap) : { marks: [], total: 0 }),
    [quality, cameraLabelMap],
  )
  const [pickedCamera, setPickedCamera] = useState<string | null>(null)
  // counts every pick, so picking the same camera again still shows it when another camera is enlarged
  const [pickCount, setPickCount] = useState(0)
  // the page keeps this view mounted for the whole motion (one scene, scan 1 F4), so a different version
  // starts with nothing picked, as a fresh view would
  const [shownNumber, setShownNumber] = useState(number)
  if (shownNumber !== number) {
    setShownNumber(number)
    setSelectedJoint(null)
    setPointed(null)
    setJointsOpen(false)
    setPickedCamera(null)
    setPanelGoTo(null)
  }
  const jumpToMark = (mark: TimelineMark) => {
    if (quality.kind !== 'ready') return
    jumpFromTimeline(mark.start, skeletonJointFor(quality.file, jointNames, mark.joint))
    setPickedCamera(mark.camera)
    setPickCount((n) => n + 1)
    if (mark.camera) {
      // a stretch that names a camera opens the Cameras tab on that camera's view. The row pressed is now hidden,
      // so focus goes to the tab's panel, read from the top, and the camera's view is scrolled into sight
      const camera = mark.camera
      setQualityTab('cameras')
      requestAnimationFrame(() => {
        const tile = document.getElementById(`ctile-${camera}`)
        tile?.closest<HTMLElement>('[role="tabpanel"]')?.focus({ preventScroll: true })
        tile?.scrollIntoView({ behavior: lessMotion ? 'auto' : 'smooth', block: 'nearest' })
      })
    }
  }
  const missingReason = quality.kind === 'missing' ? quality.reason : 'Loading the joint quality…'

  // the joint quality note, the colour key and the camera list, behind "Colours and cameras" in the Overview tab
  const sideDetails = () => (
    <>
        <h2 ref={qualityHeading} className="eyebrow">
          Joint quality
        </h2>
        {quality.kind === 'ready' ? (
          <p className="results__muted" role="status">
            Recorded for {quality.file.frames.toLocaleString()} frames from {quality.file.cameras.length} cameras.
            {quality.file.rebuilt && <> Approximate: rebuilt from an older run, so a few joints may differ from a fresh one.</>}
            {quality.source === 'sample' && <span className="results__sample"> From a sample file (development only).</span>}
          </p>
        ) : quality.kind === 'missing' ? (
          <div className="results__muted" role="status">
            <p>{quality.reason}</p>
            {quality.canRetry && (
              <RetryButton focus={qualityFocus} busy={retryingQuality} onRetry={retryQuality} />
            )}
          </div>
        ) : quality.kind === 'loading' ? (
          <p className="results__muted" role="status">
            Loading the joint quality…
          </p>
        ) : null}
        <QualityLegend thresholds={thresholds} hasQuality={table !== null} calibrationGoodPx={results?.calibration_good_px ?? 3} />
        <h2 className="eyebrow">Cameras and calibration error</h2>
        <CameraList cameras={results?.cameras ?? null} problem={cameraProblem} goodPx={results?.calibration_good_px ?? 3} />
    </>
  )

  return (
    <>
      <div className={`${mainClassName} vr__main${bigView.big ? ' vr--bigq' : ''}`} ref={mainRef}>
        {notice && (
          <p className="results__notice" role="status">
            {notice}
          </p>
        )}
        <div
          className="results__viewer tcard tcard--flush"
          ref={viewerRef}
          onKeyDown={onKeyDown}
          role="group"
          aria-label="Take player"
          aria-describedby={skeleton.kind === 'ready' ? 'results-keys' : undefined}
        >
          <div className="results__scene">
            {/* Only the drawing itself is the image; every message sits outside it, so screen
                readers hear them (role="img" hides its contents) */}
            {!webgl ? (
              <div className="results__scene-message" role="alert">
                <p>
                  This browser can&apos;t show the 3D view (WebGL is turned off or not supported). Try Chrome, Edge or
                  Firefox with hardware acceleration on.
                </p>
                {/* the render's status goes here, not on top of this notice (scan 1, F5) */}
                {stage && <p>{stage.message}</p>}
              </div>
            ) : skeleton.kind === 'error' ? null : (
              // one scene from the first visit to the finished take: the skeleton loads into it (Gianni, 2026-11-29).
              // Keyed on the crash flag, so a crashed scene gets a fresh start when the next take loads (scan 1, F9)
              <SceneErrorBoundary key={sceneCrashed ? 'crashed' : 'ok'} onCrash={() => setSceneCrashed(true)}>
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
                    aria-label={
                      skeleton.kind === 'ready'
                        ? "3D view of the take's skeleton on a floor grid. Drag to rotate, wheel or pinch to zoom, or use the view buttons."
                        : '3D view of an empty floor grid. The skeleton appears here once the render has finished.'
                    }
                  >
                    <ResultsScene
                      motion={skeleton.kind === 'ready' ? skeleton.motion : null}
                      playback={skeleton.kind === 'ready' ? skeleton.playback : null}
                      controlsRef={controlsRef}
                      cameras={showCameras ? (results?.cameras ?? null) : null}
                      calibrationGoodPx={results?.calibration_good_px ?? 3}
                      table={table}
                      selectedJoint={selectedJoint}
                      onPoint={setPointed}
                      theme={themeNow}
                    />
                  </div>
                </Suspense>
              </SceneErrorBoundary>
            )}
            {/* always there, so a screen reader hears a new message (a failed render) without focus moving */}
            <div className="results__scene-message results__scene-message--over" role="status">
              {webgl && skeleton.kind === 'loading' && <p>Loading the skeleton…</p>}
              {webgl && !sceneCrashed && stage && (
                <div className="results__stage-text">
                  <p>{stage.message}</p>
                  {stage.details && stage.details.length > 0 && (
                    <details className="results__stage-details">
                      <summary>Details</summary>
                      <pre tabIndex={0} role="region" aria-label="Last lines the render printed">
                        {stage.details.join('\n')}
                      </pre>
                    </details>
                  )}
                </div>
              )}
            </div>
            {skeleton.kind === 'error' && (
              <div className="results__scene-message" role="alert">
                <p>{skeleton.message}</p>
                <RetryButton
                  className="btn btn--white btn--sm"
                  focus={skeletonFocus}
                  busy={skeletonRetrying}
                  onRetry={() => {
                    keepSkeleton.current = true
                    setSkeletonRetrying(true)
                    setAttempt((n) => n + 1)
                  }}
                />
              </div>
            )}
            {webgl && !sceneCrashed && skeleton.kind !== 'error' && (
              <ViewButtons
                controlsRef={controlsRef}
                viewer={{
                  freeze: settings.freezeViewport,
                  onFreeze: (freezeViewport) => update({ freezeViewport }),
                  showCameras,
                  onShowCameras: setShowCameras,
                }}
              />
            )}
            {/* the number behind what the pointer is over; keyboard and screen-reader users get the same from the panel */}
            {pointed && <p ref={pointedText} className="results__pointed" aria-hidden="true" />}
            {skeleton.kind === 'ready' && cameraProblem && (
              <div className="results__scene-notice" role="status">
                <span>{cameraProblem}</span>
                {/* a failed call can be asked again; a take without camera data cannot */}
                {!results && resultsProblem && (
                  <RetryButton
                    className="btn btn--white btn--sm"
                    focus={camerasFocus}
                    busy={retryingResults}
                    onRetry={onRetryResults}
                  />
                )}
              </div>
            )}
          </div>
          {/* a render kept with a calibration error over the limit (issue #191): a banner under the view that
              opens to say more (tab mock-ups, 2026-11-30) */}
          {calibration && (
            <details className="calbanner">
              <summary>
                <span>{calibration.headline}</span>
              </summary>
              <p>{calibration.detail}</p>
            </details>
          )}
          {banner}
          {skeleton.kind === 'ready' && (
            <Transport
              playback={skeleton.playback}
              end={
                <PopButton label="Keyboard shortcuts" icon={<KeyboardIcon size={18} />} className="results__tbtn" panelClassName="results__keyspop">
                  <p aria-hidden="true">{KEYS_TEXT}</p>
                </PopButton>
              }
            />
          )}
          {/* the keys stay in the page for screen readers (the player's description); sighted users open them above */}
          {skeleton.kind === 'ready' && (
            <p className="sr-only" id="results-keys">
              {KEYS_TEXT}
            </p>
          )}
        </div>
        {skeleton.kind === 'ready' && (
          <QualityTimeline
            table={table}
            jointNames={jointNames}
            playback={skeleton.playback}
            missingReason={missingReason}
            open={jointsOpen}
            onToggle={() => setJointsOpen((o) => !o)}
            onJump={jumpFromTimeline}
            marks={marks}
            onMark={jumpToMark}
            big={bigView.big}
            onToggleBig={bigView.toggle}
            tabs={
              <KeptTabs
                className="qtimeline__tabs"
                label="Capture quality details"
                value={qualityTab}
                onValueChange={(v) => setQualityTab(v as typeof qualityTab)}
                tabs={[
                  {
                    value: 'stretches',
                    label: 'Flagged stretches',
                    content: (
                      <MarkTable
                        marks={marks}
                        total={totalMarks}
                        fps={skeleton.playback.fps}
                        hasQuality={quality.kind === 'ready'}
                        missingReason={missingReason}
                        onMark={jumpToMark}
                      />
                    ),
                  },
                  {
                    value: 'joints',
                    label: 'Per-joint',
                    content:
                      table || (quality.kind === 'missing' && results?.quality_summary) ? (
                        <JointSummary
                          table={table}
                          rows={rows}
                          // the stored summary stands in only once the per-frame file is known to be missing
                          summary={quality.kind === 'missing' ? (results?.quality_summary ?? null) : null}
                          fps={skeleton.playback.fps}
                          onJump={jumpFromTable}
                          onShowPlayer={showPlayer}
                        />
                      ) : (
                        <p className="results__muted" role="status">
                          {missingReason}
                        </p>
                      ),
                  },
                  {
                    value: 'cameras',
                    label: 'Cameras',
                    content:
                      number !== undefined ? (
                        <CameraTiles
                          motionId={motionId}
                          number={number}
                          results={results}
                          resultsProblem={resultsProblem}
                          onRetryResults={onRetryResults}
                          retryingResults={retryingResults}
                          playback={skeleton.playback}
                          picked={pickedCamera}
                          pickCount={pickCount}
                        />
                      ) : null,
                  },
                ]}
              />
            }
          >
            <QualityPanel
              rows={rows}
              table={table}
              file={quality.kind === 'ready' ? quality.file : null}
              playback={skeleton.playback}
              missingReason={missingReason}
              onJump={jumpTo}
              onPlaybackKey={onKeyDown}
              cameraLabels={Object.fromEntries((results?.cameras ?? []).map((c) => [c.camera_id, c.label]))}
              goTo={panelGoTo && panelGoTo.take === skeleton.motion ? panelGoTo : null}
            />
          </QualityTimeline>
        )}
      </div>

      {/* the side panel: Overview, Setup and Export (tab mock-ups, 2026-11-30). Every tab stays mounted, so a
          half-filled form, a video check or a download keeps going while another tab is shown */}
      <aside className={`${sideClassName} mside vr__side`} aria-label="About this version">
        <KeptTabs
          label="Version panels"
          listClassName="ktabs__list--even"
          value={tab}
          onValueChange={(v) => onTabChange(v as SideTab)}
          tabs={[
            {
              value: 'overview',
              label: 'Overview',
              content: (
                <div className="mside__body">
                  {overviewTop}
                  {pending ? (
                    <p className="tcard results__muted">
                      The numbers for this motion show here once a version has finished rendering.
                    </p>
                  ) : (
                    <>
                      <div className="tcard">
                        <AtAGlance
                          glance={results?.glance ?? null}
                          loading={!results && !resultsProblem}
                          failed={!results && !!resultsProblem}
                          onRetry={onRetryResults}
                          retrying={retryingResults}
                        />
                      </div>
                      {skeleton.kind === 'ready' && (
                        <section className="tcard" aria-labelledby="take-details-title">
                          <h2 id="take-details-title" className="tcard__title">
                            Take details
                          </h2>
                          <dl className="tcard__rows">
                            <div>
                              <dt>Length</dt>
                              <dd className="mono">{clockText(skeleton.playback.duration)}</dd>
                            </div>
                            <div>
                              <dt>Frames</dt>
                              <dd className="mono">
                                {skeleton.playback.frames.toLocaleString()} at {Math.round(skeleton.motion.fps)} fps
                              </dd>
                            </div>
                          </dl>
                        </section>
                      )}
                      {/* the joint quality note, the colour key and the camera list, closed until opened (Gianni,
                          2026-11-29: the side bars are "very cluttered"); opened when the joint quality failed to
                          load, so its Try again is in view (scan 3, A-F3) */}
                      <details
                        className="results__more tcard"
                        open={quality.kind === 'missing' && quality.canRetry ? true : undefined}
                      >
                        <summary>Colours and cameras</summary>
                        <div className="results__morebody">{sideDetails()}</div>
                      </details>
                    </>
                  )}
                  {overviewBottom}
                </div>
              ),
            },
            { value: 'setup', label: 'Setup', content: <div className="mside__body">{setup}</div> },
            { value: 'export', label: 'Export', content: <div className="mside__body">{exportPanel}</div> },
          ]}
        />
        {sideBelow}
      </aside>
    </>
  )
}
