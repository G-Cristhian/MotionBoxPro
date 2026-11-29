import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useSettings } from '@/app/SettingsProvider'
import { useStudio } from '@/app/StudioProvider'
import { ConfirmDeleteDialog } from '@/components/ui/ConfirmDeleteDialog'
import { AlertIcon, PauseIcon, PlayIcon } from '@/components/ui/Icons'
import { isNotFound } from '@/lib/django'
import {
  cancelRender,
  deleteMotion,
  deleteVersion,
  getMotion,
  getVersionResults,
  loadVersionBvh,
  MOTION_STATUS_LABEL,
  listReusableCalibrations,
  setCameraOrder,
  POSE_LABEL,
  startRendering,
  type ApiMotion,
  type ApiMotionRecording,
  type ApiVersionResults,
  type ApiReusableCalibrations,
  type ApiVideoCheck,
  type ExportFormat,
} from '@/lib/motions'
import { CompareVersions } from './CompareVersions'
import { RenderSettingsForm } from './RenderSettingsForm'
import { RenderSettingsSummary } from './RenderSettingsSummary'
import { checkSettings, followCameras, formFrom, rerunSettings, toRequest, type SettingsForm } from './renderSettings'
import { AddRecordingDialog } from './AddRecordingDialog'
import { ExportPanel } from './ExportPanel'
import { LIMBS } from './limbs'
import { LogPanel } from './LogPanel'
import { PerformerDialog } from './PerformerDialog'
import { RenderProgress } from './RenderProgress'
import { VideoCheck } from './VideoCheck'
import { VersionPicker } from './VersionPicker'
import { VersionResults } from '@/features/results/VersionResults'
import type { MotionInfo } from '@/features/viewer/MotionViewport'
import type { ViewerState } from '@/features/viewer/viewerState'
import '@/features/projects/projects.css'

// the 3D viewer pulls in three.js, so it loads only when a motion is opened
const MotionViewport = lazy(() =>
  import('@/features/viewer/MotionViewport').then((m) => ({ default: m.MotionViewport })),
)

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
  const { refreshRecordings, refreshMotions } = useStudio()
  const navigate = useNavigate()
  // which delete is waiting for its confirmation (SPEC-wave2.md item 1)
  const [confirming, setConfirming] = useState<'version' | 'motion' | null>(null)

  const [detail, setDetail] = useState<ApiMotion | null>(null)
  // null while loading; otherwise why the motion could not be loaded. Only a 404 means it is not there.
  const [loadError, setLoadError] = useState<{ notFound: boolean; message: string } | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  // Try again keeps the error page and its button ("Trying…") until the answer, so keyboard focus stays (issue #247)
  const [loadRetrying, setLoadRetrying] = useState(false)
  const keepLoadError = useRef(false)
  const loadFocus = useRetryFocus()
  const [addingRecording, setAddingRecording] = useState(false)
  // the motion recording whose performer is being set, if any
  const [performerFor, setPerformerFor] = useState<ApiMotionRecording | null>(null)
  // the pose model the next render uses
  const [poseModel, setPoseModel] = useState('mediapipe')
  // "More settings" for the next render (SPEC-wave2.md item 3): from the last render's settings until edited
  const [settingsForm, setSettingsForm] = useState<SettingsForm>(() => formFrom(null, []))
  // the motion and the newest render the form was last filled from, and whether the user has edited it since
  const settingsFor = useRef<{ motion: string; newest: string | null; edited: boolean } | null>(null)
  // the video check's latest answer, for "Use the video check's times" and which cameras have lens data
  const [checkResult, setCheckResult] = useState<ApiVideoCheck | null>(null)
  // the cameras (recording ids in order) that answer is for
  const [checkedOrder, setCheckedOrder] = useState<string[] | null>(null)
  // once a version exists, the motion's recordings are fixed
  const locked = (detail?.versions.length ?? 0) > 0
  const [recordingError, setRecordingError] = useState<string | null>(null)
  // the versions, and the one the viewer shows: the newest until another is picked
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null)
  const [rendering, setRendering] = useState(false)
  const [renderError, setRenderError] = useState<string | null>(null)
  const versions = detail?.versions ?? []
  // the Export tab's format, here so it survives the tab's reset when another version is shown
  const [exportFormat, setExportFormat] = useState<ExportFormat>('bvh')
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
  const [viewer, setViewer] = useState<ViewerState>({ message: 'Loading motion…' })
  // the limb picked by clicking a joint in the viewer, highlighted there; none at first
  const [selectedPart, setSelectedPart] = useState('')
  const [playing, setPlaying] = useState(false)
  const [frozen, setFrozen] = useState(settings.freezeViewport)
  const [position, setPosition] = useState(0)
  const [motion, setMotion] = useState<MotionInfo | null>(null)
  // a finished version's results (cameras, quality, at a glance), shown in place of the plain viewer
  const [results, setResults] = useState<ApiVersionResults | null>(null)
  const [resultsProblem, setResultsProblem] = useState<string | null>(null)
  const [resultsAttempt, setResultsAttempt] = useState(0)
  const [retryingResults, setRetryingResults] = useState(false)
  // a Try again keeps the failure message (and its buttons, as "Trying…") until the answer, so keyboard focus is not
  // dropped (issue #247)
  const keepResultsProblem = useRef(false)

  // the motion itself, with its project and the recordings it uses
  useEffect(() => {
    if (!motionId) return
    let cancelled = false
    // a reload of the previous motion still on its way is no longer the newest, so it's dropped
    reloadSeq.current += 1
    setDetail(null)
    if (!keepLoadError.current) setLoadError(null)
    keepLoadError.current = false
    // errors belong to the motion they came from
    setRecordingError(null)
    setRenderError(null)
    // a Start rendering still waiting on the previous motion doesn't keep this one's button disabled
    setRendering(false)
    setLost(false)
    setLostNotice(false)
    getMotion(motionId)
      .then((d) => {
        if (cancelled) return
        setDetail(d)
        setLoadError(null)
        setLoadRetrying(false)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError({
            notFound: isNotFound(err),
            message: err instanceof Error ? err.message : "Couldn't load this motion.",
          })
          setLoadRetrying(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [motionId, loadAttempt])

  // after a Try again pressed from the keyboard: the page's heading when it loaded, the button when it failed again
  useEffect(() => {
    if (!loadRetrying) loadFocus.settle(loadError ? null : (document.querySelector<HTMLElement>('#main h1') ?? document.getElementById('main')))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadRetrying])

  // the next render's settings start from the newest render's (done check 6), or the defaults, and are filled again
  // when a newer render appears (a rerun) unless the user has edited them. When the cameras are moved, added or
  // removed, each camera's boxes go with it and every other choice stays (fix plan items 1, 6 and 16)
  const order = (detail?.recordings ?? []).map((r) => r.recording)
  const orderKey = order.join(',')
  const newestPipeline = [...(detail?.versions ?? [])].reverse().find((v) => v.source === 'pipeline') ?? null
  useEffect(() => {
    if (!detail) return
    const was = settingsFor.current
    const newest = newestPipeline?.uuid ?? null
    if (!was || was.motion !== detail.uuid || (!was.edited && was.newest !== newest)) {
      settingsFor.current = { motion: detail.uuid, newest, edited: false }
      setSettingsForm(formFrom(newestPipeline?.settings ?? null, order))
    } else {
      settingsFor.current = { ...was, newest }
      setSettingsForm((f) => followCameras(f, order))
    }
    // not on every poll: only when the motion, its cameras or its newest render change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.uuid, orderKey, newestPipeline?.uuid])
  const cameraNames = (detail?.recordings ?? []).map((r) => `Cam ${r.camera_slot + 1}`)
  // the calibrations a render of this motion can reuse (SPEC-wave2.md item 7); asked again when the cameras or the
  // number of finished renders change. A choice no longer offered (its render deleted) goes back to a new one
  const [calibrations, setCalibrations] = useState<ApiReusableCalibrations | null>(null)
  const cameraKey = (detail?.recordings ?? []).map((r) => `${r.recording}:${r.camera_slot}`).join(',')
  // finished renders (manual edits are not in the comparison)
  const doneVersions = (detail?.versions ?? []).filter((v) => v.status === 'done' && v.source === 'pipeline')
  const doneCount = doneVersions.length
  // which renders are finished, so a delete plus a new render (same count) still reloads the comparison
  const doneKey = doneVersions.map((v) => v.uuid).join(',')
  useEffect(() => {
    if (!motionId || !detail) return
    let cancelled = false
    // the previous list stays while this one loads, so a chosen calibration keeps its option on screen
    listReusableCalibrations(motionId)
      .then((list) => {
        if (cancelled) return
        setCalibrations(list)
        setSettingsForm((f) =>
          f.calibrationFrom && !list.calibrations.some((c) => c.uuid === f.calibrationFrom && c.usable)
            ? { ...f, calibrationFrom: null }
            : f,
        )
      })
      .catch(() => {
        if (cancelled) return
        // nothing offered, and no choice kept that the list could not confirm (fix plan item 26)
        setCalibrations({ calibrations: [], sizes_known: true })
        setSettingsForm((f) => (f.calibrationFrom ? { ...f, calibrationFrom: null } : f))
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [motionId, detail?.uuid, cameraKey, doneKey, renderHeight?.height_m])
  // the cameras the video check found iPhone lens data for (its answer is dropped when the cameras change)
  const hasLens = checkResult && checkResult.videos.length === order.length ? checkResult.videos.map((v) => Boolean(v.lens)) : []
  const settingsCheck = toRequest(settingsForm, cameraNames, hasLens)
  const forCheck = checkSettings(settingsForm, settingsCheck)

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
  // joined, so a reload that brings the same lines does not count as a change (and reload the skeleton)
  const currentLog = current?.log_tail?.join('\n') ?? ''
  const currentQueuePosition = current?.queue_position ?? null
  // the lost connection changes only what a render still going shows; a finished skeleton, or a failed
  // render's reason, stays as it is (it used to be reloaded, and replaced by a load error, while lost)
  const lostWhilePending =
    lost && currentStatus !== undefined && currentStatus !== 'done' && currentStatus !== 'failed' && currentStatus !== 'cancelled'
  useEffect(() => {
    if (!motionId) return
    if (currentNumber === undefined || currentStatus === undefined) {
      setViewer({ message: 'Start rendering to see the skeleton here.' })
      return
    }
    if (currentStatus === 'cancelled') {
      setViewer({ message: 'This render was cancelled. Start rendering to make a new version.' })
      return
    }
    if (currentStatus === 'failed') {
      const details = currentLog ? currentLog.split('\n') : undefined
      let message = `The render failed.\n${currentError}`
      if (!currentError) {
        message = details
          ? 'The render failed without giving a reason. The details below show how far it got.'
          : 'The render failed without giving a reason, and printed nothing before it stopped.'
      }
      setViewer({ message, details })
      return
    }
    if (currentStatus !== 'done') {
      // with the connection lost the render's progress is unknown, so the page reads as not busy
      if (lostWhilePending) setViewer({ message: 'Start rendering to see the skeleton here.' })
      else if (currentStatus === 'running') setViewer({ message: 'Rendering…' })
      else if (currentQueuePosition) setViewer({ message: waitingMessage(currentQueuePosition) })
      else setViewer({ message: 'Queued…' })
      return
    }

    // a finished version shows its results (VersionResults), which load the skeleton themselves (scan C-F9)
    if (currentStatus === 'done') return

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
  }, [motionId, currentNumber, currentStatus, currentError, currentLog, currentQueuePosition, motionName, lostWhilePending])

  // a finished version's results: asked once per version, and again on "Try again"
  const showResults = currentStatus === 'done' && currentNumber !== undefined
  useEffect(() => {
    setResults(null)
    if (!keepResultsProblem.current) setResultsProblem(null)
    keepResultsProblem.current = false
    if (!motionId || !showResults || currentNumber === undefined) return
    let cancelled = false
    getVersionResults(motionId, currentNumber)
      .then((reply) => {
        if (cancelled) return
        setResults(reply)
        setResultsProblem(null)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setResultsProblem(
            `Camera positions, quality numbers and whether this animation may be inaccurate could not be loaded (${err instanceof Error ? err.message : String(err)}).`,
          )
        }
      })
      .finally(() => {
        if (!cancelled) setRetryingResults(false)
      })
    return () => {
      cancelled = true
    }
  }, [motionId, showResults, currentNumber, resultsAttempt])

  // while a render runs, the motion is asked for again until it has finished. The lost-connection
  // window is counted in time, not failures: a poll that times out after POLL_TIMEOUT_MS is just
  // retried on the next tick. A render that comes back failed needs no banner; the viewer already
  // says "The render failed." and why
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

  // Cancel on a waiting or running render: the answer is the motion as it is now. Errors go back to the button
  async function onCancelRender() {
    if (!motionId || !current) return
    // the newest answer, as a reload is: an older poll still on its way is dropped (scan C-F3)
    const seq = ++reloadSeq.current
    const fresh = await cancelRender(motionId, current.number)
    if (motionId !== openMotion.current || seq !== reloadSeq.current) return
    setDetail(fresh)
    lastSuccess.current = Date.now()
    // the server answered, so the connection is back and polling resumes while the render stops
    setLost(false)
    setLostNotice(false)
  }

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
      if (!settingsCheck.ok) {
        setRenderError(settingsCheck.problems.join(' '))
        return
      }
      // with the camera order the boxes were filled for, so a start for an older order is refused (fix plan item 1)
      await startRendering(motionId, poseModel, settingsCheck.settings, settingsForm.cameras)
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
  // camera order while the motion has no versions (SPEC-wave2.md item 5): moves one camera up or down, the first
  // being the reference camera. Focus stays on the same button of the camera that moved
  const [ordering, setOrdering] = useState(false)
  // the button to focus once the moved camera's row is back on the page and enabled: [recording, direction]
  const focusAfterMove = useRef<[string, 'up' | 'down'] | null>(null)
  useEffect(() => {
    if (ordering || !focusAfterMove.current) return
    const [recording, direction] = focusAfterMove.current
    focusAfterMove.current = null
    const same = document.getElementById(`cam-${recording}-${direction}`) as HTMLButtonElement | null
    const other = document.getElementById(`cam-${recording}-${direction === 'up' ? 'down' : 'up'}`) as HTMLButtonElement | null
    // at the top or bottom the same arrow is off, so the other one takes focus
    ;(same && !same.disabled ? same : other)?.focus()
  }, [ordering, detail])
  async function moveCamera(index: number, by: -1 | 1) {
    if (!motionId || !detail) return
    const order = detail.recordings.map((r) => r.recording)
    const to = index + by
    if (to < 0 || to >= order.length) return
    const moved = order[index]
    ;[order[index], order[to]] = [order[to], order[index]]
    setOrdering(true)
    setRecordingError(null)
    try {
      const fresh = await setCameraOrder(motionId, order)
      if (motionId !== openMotion.current) return
      reloadSeq.current += 1
      setDetail(fresh)
      setCheckResult(null)
      focusAfterMove.current = [moved, by < 0 ? 'up' : 'down']
    } catch (err) {
      if (motionId === openMotion.current) {
        setRecordingError(err instanceof Error ? err.message : 'Could not change the order.')
        // focus stays on the arrow that was pressed once it is enabled again
        focusAfterMove.current = [moved, by < 0 ? 'up' : 'down']
      }
    } finally {
      setOrdering(false)
    }
  }

  // "Rerun with <the other smoother>" on a finished render (SPEC-wave2.md item 4): a new render with the same pose
  // model and settings but the other smoother
  async function onRerunOtherSmoother() {
    if (!motionId || !current) return
    const source = current
    const settings = rerunSettings(source.settings)
    // a reused calibration whose render has been deleted can't be reused again (fix plan item 26)
    if (settings.calibration_from) {
      const listed = calibrations?.calibrations.find((c) => c.uuid === settings.calibration_from)
      const problem = !calibrations
        ? 'The calibrations are still loading. Try again in a moment.'
        : !listed
          ? 'This render reused the calibration of a render that is no longer there (or no longer fits these cameras). Choose a calibration under "More settings" and start rendering there.'
          : !listed.usable
            ? `This render's calibration can't be reused now: ${listed.why_not}. Choose another under "More settings" and start rendering there.`
            : null
      if (problem) {
        setRenderError(problem)
        showProcessing()
        return
      }
    }
    setRendering(true)
    setRenderError(null)
    try {
      await startRendering(motionId, source.pose_model, settings)
      if (motionId !== openMotion.current) return
      setSelectedVersion(null)
      await reloadDetail('user')
    } catch (err) {
      if (motionId === openMotion.current) {
        setRenderError(err instanceof Error ? err.message : 'Could not start the render.')
        showProcessing()
      }
    } finally {
      if (motionId === openMotion.current) setRendering(false)
    }
  }
  // the loaded skeleton's length. Until one loads there is nothing to play, so the transport is off
  const length = motion?.duration ?? 0

  useEffect(() => setFrozen(settings.freezeViewport), [settings.freezeViewport])

  // a different skeleton (another version, or none) starts stopped at the beginning
  useEffect(() => {
    if (!viewer.src) {
      setMotion(null)
      setPlaying(false)
      setPosition(0)
    }
  }, [viewer.src])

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
          <RetryButton
            className="btn btn--primary"
            focus={loadFocus}
            busy={loadRetrying}
            onRetry={() => {
              keepLoadError.current = true
              setLoadRetrying(true)
              setLoadAttempt((n) => n + 1)
            }}
          />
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
        {/* any render that is not waiting or running can go (SPEC-wave2.md item 1) */}
        {current && current.status !== 'queued' && current.status !== 'running' && (
          <button
            type="button"
            className="btn btn--danger btn--sm"
            style={{ marginLeft: 8 }}
            onClick={() => setConfirming('version')}
          >
            Delete v{current.number}
          </button>
        )}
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
              {detail.recordings.map((r, i) => (
                <div key={r.uuid} className="takelist__row takelist__row--order">
                  <div className="takelist__text">
                    <p className="takelist__specs">
                      Cam {r.camera_slot + 1}
                      {i === 0 && detail.recordings.length > 1 ? ' · reference camera' : ''} · {cameraSpec(r)}
                    </p>
                    <p className="takelist__name">
                      <Link to={`/recordings/${r.recording}`}>{r.name || 'Untitled recording'}</Link>
                    </p>
                  </div>
                  {/* the order is locked with the recordings once a version exists */}
                  {!locked && detail.recordings.length > 1 && (
                    <div className="takelist__move">
                      <button
                        type="button"
                        id={`cam-${r.recording}-up`}
                        className="takelist__action"
                        disabled={i === 0 || ordering}
                        aria-label={`Move Cam ${r.camera_slot + 1} up${i === 1 ? ', making it the reference camera' : ''}`}
                        onClick={() => void moveCamera(i, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        id={`cam-${r.recording}-down`}
                        className="takelist__action"
                        disabled={i === detail.recordings.length - 1 || ordering}
                        aria-label={`Move Cam ${r.camera_slot + 1} down`}
                        onClick={() => void moveCamera(i, 1)}
                      >
                        ↓
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
            {current?.status === 'done' && current.fps && current.frame_count && detail.recordings.length > 0 && (
              <p className="takelist__specs">
                Processed at {Math.round(current.fps)} fps · {current.frame_count.toLocaleString()} frames
              </p>
            )}
            {detail.recordings.length === 0 && (
              <p style={{ color: 'var(--ink-2)', fontSize: 13, marginTop: 10 }}>
                No recordings in this motion yet.
              </p>
            )}
            {recordingError && (
              <p role="alert" style={{ color: 'var(--pink-strong)', fontSize: 13, marginTop: 10 }}>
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
            {locked ? (
              <p style={{ color: 'var(--ink-2)', fontSize: 13, marginTop: 10 }}>
                Locked while this motion has versions: delete its versions to change its recordings or their order.
              </p>
            ) : (
              detail.recordings.length > 1 && (
                <p style={{ color: 'var(--ink-2)', fontSize: 13, marginTop: 10 }}>
                  The first camera is the reference: the others are placed relative to it. Use the arrows to change the
                  order.
                </p>
              )
            )}
            {motionId && (
              <VideoCheck
                motionId={motionId}
                recordingKey={detail.recordings.map((r) => r.uuid).join(',')}
                count={detail.recordings.length}
                settings={forCheck.settings}
                partial={forCheck.partial}
                onResult={(result) => {
                  setCheckResult(result)
                  setCheckedOrder(result ? order : null)
                }}
              />
            )}
          </section>

          <section className="ws__performers">
            <p className="eyebrow">Performer height</p>
            {renderHeight === null && detail.recordings.length > 0 && (
              <p style={{ color: 'var(--ink-2)', fontSize: 13, marginTop: 10 }}>
                No height yet. Use a camera's button below to pick a performer or set a height.
              </p>
            )}
            <div className="takelist">
              {detail.recordings.map((r) => (
                <div key={r.uuid} className="takelist__row takelist__row--action">
                  <div className="takelist__text">
                    {/* a long name wraps (projects.css .takelist__name), so all of it shows */}
                    <p
                      className="takelist__name"
                      title={`Cam ${r.camera_slot + 1} · ${r.performer?.full_name ?? 'No performer'}`}
                    >
                      Cam {r.camera_slot + 1} · {r.performer?.full_name ?? 'No performer'}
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
                  <RenderSettingsForm
                    form={settingsForm}
                    onChange={(next) => {
                      if (settingsFor.current) settingsFor.current = { ...settingsFor.current, edited: true }
                      setSettingsForm(next)
                    }}
                    cameraNames={cameraNames}
                    check={checkResult}
                    checkedCameras={checkResult ? checkedOrder : null}
                    hasLens={hasLens}
                    calibrations={calibrations}
                  />
                  {!settingsCheck.ok && (
                    <ul role="alert" style={{ color: 'var(--pink-strong)', fontSize: 13, margin: 0, paddingLeft: 18 }}>
                      {settingsCheck.problems.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                  )}
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={!canRender || !settingsCheck.ok}
                    onClick={onStartRendering}
                  >
                    {rendering ? 'Starting…' : 'Start rendering'}
                  </button>
                  {(detail.recordings.length < 2) && (
                    <p style={{ color: 'var(--ink-2)', fontSize: 13 }}>Add at least 2 recordings to render.</p>
                  )}
                  {renderHeight === null && (
                    <p style={{ color: 'var(--ink-2)', fontSize: 13 }}>
                      Set a height on one of the recordings to render.
                    </p>
                  )}
                  {busy && (
                    <p style={{ color: 'var(--ink-2)', fontSize: 13 }}>
                      {runningQueuePosition ? 'A render is waiting for a free slot.' : 'A render is running.'}
                    </p>
                  )}
                  {lostNotice && (
                    <p role="alert" style={{ color: 'var(--pink-strong)', fontSize: 13 }}>
                      Lost connection with server.
                    </p>
                  )}
                  {renderError && (
                    <p role="alert" style={{ color: 'var(--pink-strong)', fontSize: 13 }}>
                      {renderError}
                    </p>
                  )}
              </>
            </div>
          </section>

          <section>
            <button
              type="button"
              className="btn btn--danger btn--sm"
              disabled={busy}
              onClick={() => setConfirming('motion')}
            >
              Delete motion
            </button>
            {busy && (
              <p style={{ color: 'var(--ink-2)', fontSize: 13, marginTop: 8 }}>
                A render is waiting or running. Cancel it first to delete the motion.
              </p>
            )}
          </section>
        </aside>

        {showResults && motionId && currentNumber !== undefined ? (
          // a finished version: its results in place of the plain viewer (desktop port SPEC, "B, inside the
          // motion page"), with the Export panel at the top of the side column
          <VersionResults
            key={`${motionId}-${currentNumber}`}
            motionId={motionId}
            number={currentNumber}
            results={results}
            resultsProblem={resultsProblem}
            onRetryResults={() => {
              keepResultsProblem.current = true
              setRetryingResults(true)
              setResultsAttempt((n) => n + 1)
            }}
            retryingResults={retryingResults}
            mainClassName="ws__center results__inpage"
            above={
              <CompareVersions
                motionId={motionId}
                doneCount={doneCount}
                doneKey={doneKey}
                currentUuid={current?.uuid ?? null}
                onSelect={setSelectedVersion}
              />
            }
            notice={
              current?.cancel_requested
                ? 'Cancel arrived after this render had finished, so its result is kept.'
                : null
            }
            sideClassName="ws__right results__side"
            sideTop={
              <>
                {motionId && (
                  // keyed on the version, so a download still running for another version can't leave its
                  // message or its busy button on this one
                  <ExportPanel
                    key={current?.uuid ?? 'none'}
                    motionUuid={motionId}
                    motionName={motionName}
                    version={current}
                    latestDone={[...versions].reverse().find((v) => v.status === 'done') ?? null}
                    format={exportFormat}
                    onFormatChange={setExportFormat}
                  />
                )}
                {current && (
                  <RenderSettingsSummary
                    version={current}
                    cameraNames={cameraNames}
                    onRerun={() => void onRerunOtherSmoother()}
                    currentHeight={renderHeight?.height_m ?? null}
                    rerunDisabled={busy || lost}
                    rerunning={rendering}
                  />
                )}
              </>
            }
          />
        ) : (
          <>
          {/* ---------------- viewport ---------------- */}
          <section className="ws__center">
            {/* where a render has got, or where it stopped (desktop port SPEC done checks 3 and 4) */}
            {current && (current.status === 'queued' || current.status === 'running' || current.progress) && (
              <RenderProgress
                key={current.uuid}
                lost={lost}
                onReconnect={() => void reloadDetail('user', setRenderError)}
                version={current}
                recordings={detail.recordings}
                waitingText={current.status === 'queued' && currentQueuePosition ? waitingMessage(currentQueuePosition) : null}
                onCancel={onCancelRender}
              />
            )}
            <div className="viewport">
              <Suspense fallback={<span style={{ color: 'var(--muted)' }}>Loading the 3D viewer…</span>}>
                <MotionViewport
                  parts={LIMBS}
                  selectedId={selectedPart}
                  onSelect={setSelectedPart}
                  playing={playing && !frozen}
                  time={position}
                  onTimeChange={setPosition}
                  onMotionLoaded={(info) => {
                    setMotion(info)
                    setPosition(0)
                    // nothing loaded (a local file cleared, or no skeleton yet): nothing is playing, so the next
                    // skeleton doesn't start on its own
                    if (!info) setPlaying(false)
                  }}
                  src={viewer.src}
                  message={viewer.message}
                  details={viewer.details}
                />
              </Suspense>

              {/* only once a skeleton has loaded: before that there is nothing to play */}
              {frozen && motion && (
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
                disabled={!motion}
                aria-label={playing ? 'Pause' : 'Play'}
                onClick={() => {
                  setFrozen(false)
                  setPlaying((p) => !p)
                }}
              >
                {playing ? <PauseIcon /> : <PlayIcon />}
              </button>
              <span className="transport__name">{motionName}</span>
              <input
                type="range"
                min={0}
                max={length}
                step={0.01}
                disabled={!motion}
                value={position}
                aria-label="Playhead"
                onChange={(e) => setPosition(Number(e.target.value))}
                style={{ flex: 1 }}
              />
              <span className="transport__time">{motion ? `${clock(position)} / ${clock(length)}` : '--:-- / --:--'}</span>
            </div>
          </section>

          {/* ---------------- inspector ---------------- */}
          <aside className="ws__right">
            {motionId && (
              // keyed on the version, so a download still running for another version can't leave its
              // message or its busy button on this one
              <ExportPanel
                key={current?.uuid ?? 'none'}
                motionUuid={motionId}
                motionName={motionName}
                version={current}
                latestDone={[...versions].reverse().find((v) => v.status === 'done') ?? null}
                format={exportFormat}
                onFormatChange={setExportFormat}
              />
            )}
          </aside>
          </>
        )}
      </div>

      {/* the run's log, closed until opened (desktop port SPEC done check 6) */}
      {motionId && <LogPanel motionId={motionId} version={current} />}

      {confirming === 'version' && current && motionId && (
        <ConfirmDeleteDialog
          title={`Delete version ${current.number}?`}
          confirmLabel={`Delete v${current.number}`}
          onClose={() => setConfirming(null)}
          onConfirm={async () => {
            await deleteVersion(motionId, current.number)
            setConfirming(null)
            setSelectedVersion(null)
            await reloadDetail('user')
            // the Delete button may be gone with the version; focus goes to the version picker (fix plan item 18)
            requestAnimationFrame(() => (document.querySelector('.version__link') as HTMLElement | null)?.focus())
            // the motion cards show the motion's status
            void refreshMotions()
          }}
        >
          <p>
            Version {current.number} ({current.status === 'done' ? 'finished' : current.status}) and all its results
            go: the 3D motion, its quality data and its log. This can't be undone.
          </p>
          {versions.length === 1 && (
            <p style={{ marginTop: 8 }}>It is this motion's only version, so its recordings can be changed again afterwards.</p>
          )}
        </ConfirmDeleteDialog>
      )}

      {confirming === 'motion' && motionId && (
        <ConfirmDeleteDialog
          title={`Delete the motion "${detail.name}"?`}
          confirmLabel="Delete motion"
          onClose={() => setConfirming(null)}
          onConfirm={async () => {
            await deleteMotion(motionId)
            void refreshMotions()
            // the recording cards say which motions each recording is in
            void refreshRecordings()
            navigate(detail.projects[0] ? `/projects/${detail.projects[0].uuid}` : '/motions', { replace: true })
          }}
        >
          <p>
            {versions.length === 0
              ? 'The motion goes (it has no versions yet).'
              : `The motion and its ${versions.length === 1 ? 'version' : `${versions.length} versions`} go.`}{' '}
            Its recordings stay in Recordings. This can't be undone.
          </p>
        </ConfirmDeleteDialog>
      )}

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
          onSaved={() => {
            void reloadDetail('user')
            // the recordings list and pages show which motions each recording is in
            void refreshRecordings()
          }}
          onClose={() => setAddingRecording(false)}
        />
      )}
    </>
  )
}
