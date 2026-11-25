import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useSettings } from '@/app/SettingsProvider'
import {
  AlertIcon,
  ExportIcon,
  InfoIcon,
  PauseIcon,
  PlayIcon,
} from '@/components/ui/Icons'
import { rigParts } from '@/lib/data'
import { isNotFound } from '@/lib/django'
import {
  getMotion,
  loadVersionBvh,
  MOTION_STATUS_LABEL,
  POSE_LABEL,
  startRendering,
  type ApiMotion,
  type ApiMotionRecording,
} from '@/lib/motions'
import { AddRecordingDialog } from './AddRecordingDialog'
import { PerformerDialog } from './PerformerDialog'
import { VersionPicker } from './VersionPicker'
import type { Source } from '@/types'
import type { MotionInfo } from '@/features/viewer/MotionViewport'
import { JOINT_COLORS, MARKER_RIM, type ViewerState } from '@/features/viewer/viewerState'
import '@/features/projects/projects.css'

// the 3D viewer pulls in three.js, so it loads only when a motion is opened
const MotionViewport = lazy(() =>
  import('@/features/viewer/MotionViewport').then((m) => ({ default: m.MotionViewport })),
)

// No suit entry: every rig part comes from the cameras now, so a part is either fine or needs checking
const LEGEND: { source: Source; label: string }[] = [
  { source: 'ai', label: 'High confidence' },
  { source: 'review', label: 'Needs review' },
]

/** One camera's device line under its recording: its size and frame rate, as far as the recording knows them. */
function cameraSpec(r: ApiMotionRecording) {
  const size = r.width && r.height ? `${r.width}×${r.height}` : 'size unknown'
  const rate = r.fps ? ` · ${Math.round(r.fps)} fps` : ''

  return `${size}${rate}`
}

// a running render is polled this often. With no successful reload for LOST_AFTER_MS the connection
// counts as lost; matches STALE_AFTER_SECONDS in the backend's apps/motions/rendering.py
const POLL_MS = 2000
const LOST_AFTER_MS = 60_000
// a poll with no answer by then is given up on (fetch itself never times out), so a hung request
// can't stall polling; the next tick asks again
const POLL_TIMEOUT_MS = 15_000

/** The viewer's message while a render waits for one of the server's render slots; 1 = next to start. */
function waitingMessage(position: number) {
  return position === 1
    ? 'Waiting for a free render slot: next in line…'
    : `Waiting for a free render slot: ${position} in line…`
}

export function MotionPage() {
  const { motionId } = useParams()
  const { settings } = useSettings()

  const [detail, setDetail] = useState<ApiMotion | null>(null)
  // null while loading; otherwise why the motion could not be loaded. Only a 404 means it is not there.
  const [loadError, setLoadError] = useState<{ notFound: boolean; message: string } | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [addingRecording, setAddingRecording] = useState(false)
  // the motion recording whose performer is being set, if any
  const [performerFor, setPerformerFor] = useState<ApiMotionRecording | null>(null)
  // processing settings for the next version; not wired to the pipeline yet
  const [source, setSource] = useState<'pipeline' | 'manual'>('pipeline')
  const [poseModel, setPoseModel] = useState('mediapipe')
  // manual edits need a processed version to edit
  const hasOutput = detail?.versions.some((v) => v.status === 'done') ?? false
  // once a version exists, the motion's recordings are fixed
  const locked = (detail?.versions.length ?? 0) > 0
  const [recordingError, setRecordingError] = useState<string | null>(null)
  // the versions, and the one the viewer shows: the newest until another is picked
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null)
  const [rendering, setRendering] = useState(false)
  const [renderError, setRenderError] = useState<string | null>(null)
  const versions = detail?.versions ?? []
  const current = versions.find((v) => v.uuid === selectedVersion) ?? versions[versions.length - 1] ?? null
  // the version being rendered: queued or running. The server renders one per motion at a time
  const runningUuid = versions.find((v) => v.status === 'queued' || v.status === 'running')?.uuid ?? null
  // that version's place in the server-wide line while it waits for a render slot, otherwise null
  const runningQueuePosition = versions.find((v) => v.uuid === runningUuid)?.queue_position ?? null
  // no successful reload for LOST_AFTER_MS while polling: the render's progress is unknown, so the page
  // counts as not busy and polling stops. Only a successful reload changes `detail`, and it also ends the
  // lost state, so while lost runningUuid is still the version that was running then
  const [lost, setLost] = useState(false)
  // "Lost connection with server." in the processing panel. Start rendering clears it at once, so it never
  // shows next to a render error
  const [lostNotice, setLostNotice] = useState(false)
  const busy = runningUuid !== null && !lost
  // each reload takes the next number, and only the newest one's answer is applied
  const reloadSeq = useRef(0)
  // the motion on screen now. Handlers keep the motionId of the render they came from, so one still
  // running after a switch to another motion checks this before it touches the page. Set in a layout
  // effect so it changes the moment the new motion is shown, before any awaited code can resume
  const openMotion = useRef(motionId)
  useLayoutEffect(() => {
    openMotion.current = motionId
  }, [motionId])
  // when a reload last succeeded; polling counts the lost-connection window from it
  const lastSuccess = useRef(Date.now())
  const renderHeight = detail?.render_height ?? null
  // a render needs at least two cameras, a height, and no other render going
  const canRender = !busy && !rendering && (detail?.recordings.length ?? 0) >= 2 && renderHeight !== null
  // recordings without a height don't count as a different one
  const heightsDiffer =
    new Set(detail?.recordings.map((r) => r.performer_height).filter((h) => h !== null)).size > 1
  const motionName = detail?.name ?? ''
  // the transport's clock: the motion's length until a file loads
  const take = { name: motionName, duration: '0:24' }
  const [viewer, setViewer] = useState<ViewerState>({ message: 'Loading motion…' })
  const [tab, setTab] = useState<'rig' | 'cameras' | 'streaming' | 'export'>('rig')
  const [selectedPart, setSelectedPart] = useState('left-forearm')
  const [hidden, setHidden] = useState<Source[]>([])
  const [playing, setPlaying] = useState(false)
  const [frozen, setFrozen] = useState(settings.freezeViewport)
  const [position, setPosition] = useState(0)
  const [motion, setMotion] = useState<MotionInfo | null>(null)
  const [rotation, setRotation] = useState(0)

  const takeName = take.name

  // the motion itself, with its project and the recordings it uses
  useEffect(() => {
    if (!motionId) return
    let cancelled = false
    // a reload of the previous motion still on its way is no longer the newest, so it's dropped
    reloadSeq.current += 1
    setDetail(null)
    setLoadError(null)
    // errors belong to the motion they came from
    setRecordingError(null)
    setRenderError(null)
    // a Start rendering still waiting on the previous motion doesn't keep this one's button disabled
    setRendering(false)
    setLost(false)
    setLostNotice(false)
    getMotion(motionId)
      .then((d) => {
        if (!cancelled) setDetail(d)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError({
            notFound: isNotFound(err),
            message: err instanceof Error ? err.message : "Couldn't load this motion.",
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [motionId, loadAttempt])

  // reloads the motion after it changes; the page stays up meanwhile. Only the newest reload's answer is
  // applied, so an older reload never overwrites a newer one. A background poll fails silently; a user
  // action shows its error, under Recordings unless `showError` says otherwise. Returns the motion when
  // this was the newest reload and it succeeded, otherwise null. Called for a motion that is no longer
  // on screen (a handler that started before a switch), it does nothing: it doesn't take a number,
  // so it can't make the open motion's own reloads count as old. `by` defaults to 'user' so the function
  // can be passed as a plain callback (e.g. a dialog's onSaved), which is always a user action
  async function reloadDetail(
    by: 'poll' | 'user' = 'user',
    showError: (message: string) => void = setRecordingError,
  ): Promise<ApiMotion | null> {
    if (!motionId || motionId !== openMotion.current) return null
    const seq = ++reloadSeq.current
    try {
      const fresh = await getMotion(motionId, by === 'poll' ? AbortSignal.timeout(POLL_TIMEOUT_MS) : undefined)
      if (seq !== reloadSeq.current) return null
      setDetail(fresh)
      setRecordingError(null)
      lastSuccess.current = Date.now()
      // a late answer after the cutoff brings the page back; polling resumes if the render is still busy
      setLost(false)
      setLostNotice(false)

      return fresh
    } catch (err) {
      if (seq === reloadSeq.current && by === 'user') {
        showError(err instanceof Error ? err.message : 'Could not reload the motion.')
      }

      return null
    }
  }

  // the viewer shows the chosen version: its skeleton once rendered, otherwise its status
  const currentNumber = current?.number
  const currentStatus = current?.status
  const currentError = current?.error
  const currentQueuePosition = current?.queue_position ?? null
  useEffect(() => {
    if (!motionId) return
    if (currentNumber === undefined || currentStatus === undefined) {
      setViewer({ message: 'Start rendering to see the skeleton here.' })
      return
    }
    if (currentStatus === 'failed') {
      setViewer({ message: `The render failed: ${currentError || 'unknown error'}` })
      return
    }
    if (currentStatus !== 'done') {
      // with the connection lost the render's progress is unknown, so the page reads as not busy
      if (lost) setViewer({ message: 'Start rendering to see the skeleton here.' })
      else if (currentStatus === 'running') setViewer({ message: 'Rendering…' })
      else if (currentQueuePosition) setViewer({ message: waitingMessage(currentQueuePosition) })
      else setViewer({ message: 'Queued…' })
      return
    }

    let url: string | null = null
    let cancelled = false
    setViewer({ message: 'Loading the skeleton…' })
    loadVersionBvh(motionId, currentNumber)
      .then((objectUrl) => {
        if (cancelled) {
          URL.revokeObjectURL(objectUrl)
          return
        }
        url = objectUrl
        setViewer({ src: { url: objectUrl, name: `${motionName}-v${currentNumber}.bvh` } })
      })
      .catch((err: unknown) => {
        if (!cancelled) setViewer({ message: err instanceof Error ? err.message : 'Could not load the skeleton.' })
      })

    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [motionId, currentNumber, currentStatus, currentError, currentQueuePosition, motionName, lost])

  // while a render runs, the motion is asked for again until it has finished. The lost-connection
  // window is counted in time, not failures: a poll that times out after POLL_TIMEOUT_MS is just
  // retried on the next tick. A render that comes back failed needs no banner; the viewer already
  // says "The render failed: …"
  useEffect(() => {
    if (!runningUuid || lost) return
    // a fresh window each time polling starts or resumes
    lastSuccess.current = Date.now()
    // one poll at a time. The flag belongs to this run of the effect, so a request left over from
    // before a lost connection can't block the polling that resumes after it
    let inFlight = false
    const id = window.setInterval(() => {
      // checked on every tick, skipped ones too
      if (Date.now() - lastSuccess.current > LOST_AFTER_MS) {
        setLost(true)
        setLostNotice(true)
        // the lost message replaces any earlier render error, so the two never stack
        setRenderError(null)
        return
      }
      if (inFlight) return
      inFlight = true
      void reloadDetail('poll').finally(() => {
        inFlight = false
      })
    }, POLL_MS)

    return () => window.clearInterval(id)
  }, [runningUuid, lost])

  // "New version" renders nothing by itself: the pose model and the start button are in the processing panel
  function showProcessing() {
    document.getElementById('processing')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  async function onStartRendering() {
    if (!motionId) return
    setRendering(true)
    setRenderError(null)
    try {
      if (lost) {
        // after a lost connection the render that was running may still be going, or may have ended
        // unseen: ask the server before starting another. This reload is the newest request, so a late
        // poll answer is dropped
        setLostNotice(false)
        const remembered = runningUuid
        const fresh = await reloadDetail('user', setRenderError)
        // failed: its message is the render error and the button stays enabled. Or a newer reload answered
        if (!fresh) return
        // still queued or running: it shows again and polling resumes. Done or failed: its result shows,
        // and another press renders anew. Gone: render as usual
        if (fresh.versions.some((v) => v.uuid === remembered)) {
          setSelectedVersion(remembered)
          return
        }
      }
      await startRendering(motionId, poseModel)
      // switched to another motion while the request was out: the render has started, but the page
      // now belongs to the other motion, so nothing here is touched
      if (motionId !== openMotion.current) return
      setSelectedVersion(null)
      await reloadDetail('user')
    } catch (err) {
      if (motionId === openMotion.current) {
        setRenderError(err instanceof Error ? err.message : 'Could not start the render.')
      }
    } finally {
      // after a switch, `rendering` belongs to the other motion (cleared on the switch, maybe set again)
      if (motionId === openMotion.current) setRendering(false)
    }
  }
  const length = useMemo(() => {
    // the loaded file's length; the mocked take length until one loads
    if (motion) return motion.duration
    const [m, s] = (take?.duration ?? '0:24').split(':').map(Number)
    return m * 60 + s
  }, [take, motion])

  useEffect(() => setFrozen(settings.freezeViewport), [settings.freezeViewport])

  // with a file loaded the 3D viewport runs the clock; this is only the fallback
  useEffect(() => {
    if (!playing || motion) return
    const id = window.setInterval(() => {
      setPosition((p) => (p + 1 > length ? 0 : p + 1))
    }, 1000)
    return () => window.clearInterval(id)
  }, [playing, length, motion])

  if (!detail && loadError === null) {
    return (
      <div className="page">
        <p className="page-sub">Loading motion…</p>
      </div>
    )
  }

  if (!detail && loadError && !loadError.notFound) {
    return (
      <div className="page">
        <h1 className="page-title">Couldn't load this motion</h1>
        <p className="page-sub" role="alert">
          {loadError.message}
        </p>
        <p style={{ marginTop: 20 }}>
          <button type="button" className="btn btn--primary" onClick={() => setLoadAttempt((n) => n + 1)}>
            Try again
          </button>
        </p>
      </div>
    )
  }

  if (!detail) {
    return (
      <div className="page">
        <h1 className="page-title">Motion not found</h1>
        <p className="page-sub">It may have been renamed or removed.</p>
        <p style={{ marginTop: 20 }}>
          <Link className="btn btn--primary" to="/projects">
            Back to projects
          </Link>
        </p>
      </div>
    )
  }

  const part = rigParts.find((p) => p.id === selectedPart)!
  const clock = (seconds: number) => {
    const n = Math.floor(seconds)
    return `${Math.floor(n / 60)
      .toString()
      .padStart(2, '0')}:${(n % 60).toString().padStart(2, '0')}`
  }

  return (
    <>
      <div className="ws__bar">
        <nav className="ws__crumbs" aria-label="Breadcrumb">
          {/* the first project it is in, or none */}
          {detail.projects[0] ? (
            <>
              <Link to="/projects">Projects</Link>
              <span style={{ color: 'var(--muted-2)' }}>/</span>
              <Link to={`/projects/${detail.projects[0].uuid}`}>{detail.projects[0].name}</Link>
            </>
          ) : (
            <>
              <Link to="/motions">Motions</Link>
            </>
          )}
          <span style={{ color: 'var(--muted-2)' }}>/</span>
          <b>{detail.name}</b>
        </nav>
        <span className="spacer" />
        <VersionPicker
          versions={versions}
          current={current}
          lost={lost}
          onSelect={setSelectedVersion}
          onNewVersion={showProcessing}
        />
      </div>

      <div className="ws">
        {/* ---------------- recordings / performer / devices ---------------- */}
        <aside className="ws__left">
          <section>
            <p className="eyebrow">Recordings</p>
            <p style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 8 }}>
              {lost ? 'Lost connection' : (MOTION_STATUS_LABEL[detail.status] ?? detail.status)} ·{' '}
              {detail.recording_count}{' '}
              {detail.recording_count === 1 ? 'recording' : 'recordings'}
            </p>
            <div className="takelist">
              {detail.recordings.map((r) => (
                <div key={r.uuid} className="takelist__row">
                  <p className="takelist__specs">
                    Cam {r.camera_slot + 1} · {cameraSpec(r)}
                  </p>
                  <p className="takelist__name">
                    <Link to={`/recordings/${r.recording}`}>{r.name || 'Untitled recording'}</Link>
                  </p>
                </div>
              ))}
            </div>
            {motion && detail.recordings.length > 0 && (
              <p className="takelist__specs">
                Processed at {Math.round(motion.fps)} fps · {motion.frames.toLocaleString()} frames
              </p>
            )}
            {detail.recordings.length === 0 && (
              <p style={{ color: 'var(--muted-2)', fontSize: 13, marginTop: 10 }}>
                No recordings in this motion yet.
              </p>
            )}
            {recordingError && (
              <p role="alert" style={{ color: 'var(--pink)', fontSize: 13, marginTop: 10 }}>
                {recordingError}
              </p>
            )}
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              style={{ marginTop: 12 }}
              disabled={locked}
              onClick={() => setAddingRecording(true)}
            >
              Choose recordings
            </button>
            {locked && (
              <p style={{ color: 'var(--muted-2)', fontSize: 13, marginTop: 10 }}>
                Locked: this motion has versions, so its recordings can no longer change.
              </p>
            )}
          </section>

          <section className="ws__performers">
            <p className="eyebrow">Performer height</p>
            {renderHeight === null && detail.recordings.length > 0 && (
              <p style={{ color: 'var(--muted-2)', fontSize: 13, marginTop: 10 }}>
                No height yet. Use a camera's button below to pick a performer or set a height.
              </p>
            )}
            <div className="takelist">
              {detail.recordings.map((r) => (
                <div key={r.uuid} className="takelist__row takelist__row--action">
                  <div className="takelist__text">
                    {/* a long name is cut short with "…"; the title shows all of it on hover */}
                    <p
                      className="takelist__name"
                      title={`Cam ${r.camera_slot + 1} · ${r.performer?.full_name ?? 'None'}`}
                    >
                      Cam {r.camera_slot + 1} · {r.performer?.full_name ?? 'None'}
                    </p>
                    <p className="takelist__specs">
                      {r.performer_height !== null ? `${r.performer_height.toFixed(2)} m` : 'height not set'}
                    </p>
                  </div>
                  {/* stays enabled when the motion is locked: each version keeps the height it rendered with */}
                  <button
                    type="button"
                    className="takelist__action"
                    aria-label={`${r.performer || r.performer_height !== null ? 'Change' : 'Set'} performer for Cam ${r.camera_slot + 1}`}
                    onClick={() => setPerformerFor(r)}
                  >
                    {r.performer || r.performer_height !== null ? 'Change' : 'Set performer'}
                  </button>
                </div>
              ))}
            </div>
            {heightsDiffer && renderHeight && (
              <div className="alert" style={{ alignItems: 'flex-start', fontSize: 13, marginTop: 10 }}>
                <AlertIcon />
                <span>
                  <b>Heights don't match.</b> Rendering uses {renderHeight.height_m.toFixed(2)} m from Cam{' '}
                  {renderHeight.camera_slot + 1}. Set the same height on every recording if that's wrong.
                </span>
              </div>
            )}
          </section>

          <section id="processing">
            <p className="eyebrow">Processing</p>
            <div className="stack" style={{ gap: 12, marginTop: 10 }}>
              <label className="field">
                <span className="field__label">Source</span>
                <select
                  className="select"
                  value={source}
                  onChange={(e) => setSource(e.target.value as 'pipeline' | 'manual')}
                >
                  <option value="pipeline">Pipeline</option>
                  <option value="manual" disabled={!hasOutput}>
                    Manual edit
                  </option>
                </select>
              </label>

              {source === 'pipeline' ? (
                <>
                  <label className="field">
                    <span className="field__label">Pose model</span>
                    <select className="select" value={poseModel} onChange={(e) => setPoseModel(e.target.value)}>
                      {Object.entries(POSE_LABEL).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button type="button" className="btn btn--primary" disabled={!canRender} onClick={onStartRendering}>
                    {rendering ? 'Starting…' : 'Start rendering'}
                  </button>
                  {(detail.recordings.length < 2) && (
                    <p style={{ color: 'var(--muted-2)', fontSize: 13 }}>Add at least 2 recordings to render.</p>
                  )}
                  {renderHeight === null && (
                    <p style={{ color: 'var(--muted-2)', fontSize: 13 }}>
                      Set a height on one of the recordings to render.
                    </p>
                  )}
                  {busy && (
                    <p style={{ color: 'var(--muted-2)', fontSize: 13 }}>
                      {runningQueuePosition ? 'A render is waiting for a free slot.' : 'A render is running.'}
                    </p>
                  )}
                  {lostNotice && (
                    <p role="alert" style={{ color: 'var(--pink)', fontSize: 13 }}>
                      Lost connection with server.
                    </p>
                  )}
                  {renderError && (
                    <p role="alert" style={{ color: 'var(--pink)', fontSize: 13 }}>
                      {renderError}
                    </p>
                  )}
                </>
              ) : (
                <button type="button" className="btn btn--primary" disabled title="Manual editing is not connected yet">
                  Start editing
                </button>
              )}

              {!hasOutput && (
                <p style={{ color: 'var(--muted-2)', fontSize: 13 }}>
                  Manual edit becomes available once a pipeline run has finished.
                </p>
              )}
            </div>
          </section>
        </aside>

        {/* ---------------- viewport ---------------- */}
        <section className="ws__center">
          <div className="viewport">
            <div className="viewport__legend">
              {LEGEND.map((l) => (
                <button
                  key={l.source}
                  className="legend"
                  aria-pressed={!hidden.includes(l.source)}
                  onClick={() =>
                    setHidden((h) =>
                      h.includes(l.source) ? h.filter((s) => s !== l.source) : [...h, l.source],
                    )
                  }
                >
                  <i style={{ background: JOINT_COLORS[l.source], boxShadow: `0 0 0 1.5px ${MARKER_RIM}` }} />
                  {l.label}
                </button>
              ))}
            </div>

            <Suspense fallback={<span style={{ color: 'var(--muted)' }}>Loading the 3D viewer…</span>}>
              <MotionViewport
                parts={rigParts}
                selectedId={selectedPart}
                onSelect={setSelectedPart}
                hidden={hidden}
                playing={playing && !frozen}
                time={position}
                onTimeChange={setPosition}
                onMotionLoaded={(info) => {
                  setMotion(info)
                  setPosition(0)
                }}
                src={viewer.src}
                message={viewer.message}
              />
            </Suspense>

            {frozen && (
              <div className="viewport__frozen">
                <span>The viewport is frozen until you press play.</span>
                <button
                  className="btn btn--primary btn--sm"
                  onClick={() => {
                    setFrozen(false)
                    setPlaying(true)
                  }}
                >
                  Play the take
                </button>
              </div>
            )}
          </div>

          <div className="transport">
            <button
              className="transport__play"
              aria-label={playing ? 'Pause' : 'Play'}
              onClick={() => {
                setFrozen(false)
                setPlaying((p) => !p)
              }}
            >
              {playing ? <PauseIcon /> : <PlayIcon />}
            </button>
            <span className="transport__name">{takeName}</span>
            <input
              type="range"
              min={0}
              max={length}
              step={motion ? 0.01 : 1}
              value={position}
              aria-label="Playhead"
              onChange={(e) => setPosition(Number(e.target.value))}
              style={{ flex: 1 }}
            />
            <span className="transport__time">
              {clock(position)} / {clock(length)}
            </span>
          </div>
        </section>

        {/* ---------------- inspector ---------------- */}
        <aside className="ws__right">
          <div className="tabs" role="tablist" aria-label="Inspector">
            <button role="tab" aria-selected={tab === 'rig'} onClick={() => setTab('rig')}>
              Rig
            </button>
            <button role="tab" aria-selected={tab === 'cameras'} onClick={() => setTab('cameras')}>
              Cameras
            </button>
            <button role="tab" aria-selected={tab === 'streaming'} onClick={() => setTab('streaming')}>
              Streaming
            </button>
            <button role="tab" aria-selected={tab === 'export'} onClick={() => setTab('export')}>
              Export
            </button>
          </div>

          {tab === 'rig' && (
            <>
              <h3 style={{ fontSize: 17 }}>Rig parts</h3>
              <p style={{ color: 'var(--muted)', fontSize: 13.5, marginTop: 4 }}>
                Pick a part to see where its motion came from.
              </p>
              <div className="rigparts">
                {rigParts.map((p) => (
                  <button
                    key={p.id}
                    aria-pressed={p.id === selectedPart}
                    onClick={() => setSelectedPart(p.id)}
                  >
                    {p.name}
                    {/* every part is AI now, so only a part that needs checking gets a tag */}
                    {p.status === 'review' && (
                      <>
                        <span className="spacer" />
                        <span className="badge badge--review">Review</span>
                      </>
                    )}
                  </button>
                ))}
              </div>

              <div className="partcard">
                <div className="partcard__head">
                  <h3 style={{ fontSize: 17 }}>{part.name}</h3>
                  {part.status === 'review' && <span className="badge badge--review">Review</span>}
                </div>

                <div>
                  <p style={{ fontWeight: 700, marginBottom: 8 }}>Tracking confidence</p>
                  <div className="row">
                    <span className="meter">
                      <span style={{ width: `${part.confidence}%` }} />
                    </span>
                    <b className="mono">{part.confidence}%</b>
                  </div>
                  <p style={{ color: 'var(--muted)', fontSize: 13.5, marginTop: 8 }}>{part.origin}</p>
                </div>

                <div>
                  <p style={{ fontWeight: 700 }}>Rotation offset</p>
                  <p style={{ color: 'var(--muted)', fontSize: 13.5, marginTop: 2 }}>
                    Nudge this joint if it reads twisted against the video.
                  </p>
                  <div className="row" style={{ marginTop: 10 }}>
                    <input
                      className="numinput"
                      type="number"
                      value={rotation}
                      aria-label="Rotation offset in degrees"
                      onChange={(e) => setRotation(Number(e.target.value))}
                    />
                    <span>degrees</span>
                  </div>
                </div>

                <div className="note">
                  <InfoIcon />
                  <span>
                    <b>You can change this later</b> — edits apply to this take only and never touch
                    the raw capture.
                  </span>
                </div>
              </div>
            </>
          )}

          {tab === 'cameras' && (
            <div className="stack" style={{ gap: 14 }}>
              <h3 style={{ fontSize: 17 }}>What each camera saw</h3>
              <p style={{ color: 'var(--muted)', fontSize: 13.5 }}>
                The 2D joints the detector found in every video, at the time the transport shows. Faint bones
                mean low confidence; a missing figure means no person was found in that frame.
              </p>
              <p style={{ color: 'var(--muted-2)', fontSize: 13 }}>
                The 2D view of each camera is not connected to motion versions yet.
              </p>
            </div>
          )}

          {tab === 'streaming' && (
            <div className="stack" style={{ gap: 18 }}>
              <h3 style={{ fontSize: 17 }}>Live streaming</h3>
              <p style={{ color: 'var(--muted)', fontSize: 13.5 }}>
                Push this rig to an engine while you record.
              </p>
              <label className="field">
                <span className="field__label">Target</span>
                <select className="select" defaultValue="unreal">
                  <option value="unreal">Unreal Engine 5 — Live Link</option>
                  <option value="unity">Unity — Mocap Relay</option>
                  <option value="blender">Blender — Rokoko bridge</option>
                </select>
              </label>
              <label className="field">
                <span className="field__label">Address</span>
                <input className="input mono" defaultValue="192.168.1.24:14043" />
              </label>
              <label className="check">
                <input type="checkbox" defaultChecked />
                Stream the AI-inferred parts too
              </label>
              <label className="check">
                <input type="checkbox" />
                Drop frames instead of buffering
              </label>
              <button className="btn btn--primary">
                Start streaming
              </button>
            </div>
          )}

          {tab === 'export' && (
            <div className="stack" style={{ gap: 18 }}>
              <h3 style={{ fontSize: 17 }}>Export take</h3>
              <p style={{ color: 'var(--muted)', fontSize: 13.5 }}>
                {take?.name} · {take?.duration} · 60 fps
              </p>
              <label className="field">
                <span className="field__label">Format</span>
                <select className="select" defaultValue="fbx">
                  <option value="fbx">FBX — skeleton and animation</option>
                  <option value="bvh">BVH — animation only</option>
                  <option value="csv">CSV — joint positions per frame</option>
                  <option value="glb">glTF / GLB</option>
                </select>
              </label>
              <label className="field">
                <span className="field__label">Frame rate</span>
                <select className="select" defaultValue="60">
                  <option value="60">60 fps (native)</option>
                  <option value="30">30 fps</option>
                  <option value="24">24 fps</option>
                </select>
              </label>
              <label className="check">
                <input type="checkbox" defaultChecked />
                Bake the rotation offsets
              </label>
              <label className="check">
                <input type="checkbox" defaultChecked />
                Include parts marked “needs review”
              </label>
              <button className="btn btn--primary">
                <ExportIcon />
                Export take
              </button>
            </div>
          )}
        </aside>
      </div>

      {performerFor && (
        <PerformerDialog
          key={performerFor.recording}
          recordingId={performerFor.recording}
          cameraLabel={`Cam ${performerFor.camera_slot + 1}`}
          onSaved={reloadDetail}
          onClose={() => setPerformerFor(null)}
        />
      )}

      {addingRecording && motionId && (
        <AddRecordingDialog
          motionId={motionId}
          inMotion={detail.recordings.map((r) => r.recording)}
          onSaved={() => void reloadDetail('user')}
          onClose={() => setAddingRecording(false)}
        />
      )}
    </>
  )
}
