import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useStudio } from '@/app/StudioProvider'
import { ConfirmDeleteDialog } from '@/components/ui/ConfirmDeleteDialog'
import { isNotFound } from '@/lib/django'
import {
  cancelRender,
  deleteMotion,
  deleteVersion,
  getMotion,
  getVersionResults,
  listReusableCalibrations,
  setCameraOrder,
  POSE_LABEL,
  startRendering,
  type ApiMotion,
  type ApiVersionResults,
  type ApiReusableCalibrations,
  type ApiVideoCheck,
  type ExportFormat,
} from '@/lib/motions'
import { CompareVersions } from './CompareVersions'
import { RenderSettingsForm } from './RenderSettingsForm'
import { RenderSettingsSummary } from './RenderSettingsSummary'
import {
  checkSettings,
  followCameras,
  formFrom,
  loudnessLabel,
  normalise,
  otherSmoother,
  rerunSettings,
  SMOOTHER_LABEL,
  toRequest,
  type SettingsForm,
} from './renderSettings'
import { AddRecordingDialog } from './AddRecordingDialog'
import { ExportPanel } from './ExportPanel'
import { LogPanel } from './LogPanel'
import { PerformerDialog } from './PerformerDialog'
import { RenderProgress } from './RenderProgress'
import { VideoCheck } from './VideoCheck'
import { VersionPicker } from './VersionPicker'
import { VersionResults, type SideTab } from '@/features/results/VersionResults'
import { crumbProject, motionCrumbs } from './crumbs'
import { nextStepText, renderBlockers } from './nextStep'
import { Breadcrumbs } from '@/components/ui/Breadcrumbs'
import { BackLink } from '@/components/ui/BackLink'
import { StatusChip } from '@/components/ui/MotionCard'
import { CalibrationBadge } from '@/features/results/CameraList'
import { cameraSpec, camerasByRecording } from '@/features/results/cameras'
import { ExportIcon, InfoIcon } from '@/components/ui/Icons'
import { EXPORT_FORMAT_ID } from '@/lib/motions'
import { headerExportStyle } from './headerExport'
import { MotionPageMenu } from './MotionPageMenu'
import { useFitToWindow } from '@/lib/useFitToWindow'
import '@/features/projects/projects.css'

/** What the 3D scene says before a finished take is in it: a status, and a failed render's last log lines. */
interface ViewerState {
  message?: string
  /** lines shown under the message in a collapsed "Details" */
  details?: string[]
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
  // the project it was opened from, for the breadcrumb (issue #260)
  const [searchParams] = useSearchParams()
  const fromProject = searchParams.get('project')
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
  const [choosingPerformer, setChoosingPerformer] = useState(false)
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
  // the side panel's tab (tab mock-ups, 2026-11-30): Overview once the motion has a finished version, Setup before
  const [tab, setTab] = useState<SideTab>('setup')
  const tabChosenFor = useRef<string | null>(null)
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
  const motionName = detail?.name ?? ''
  const [viewer, setViewer] = useState<ViewerState>({ message: 'Loading motion…' })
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

    // a finished version: VersionResults loads its skeleton into the same scene (scan C-F9)
    setViewer({})
  }, [motionId, currentNumber, currentStatus, currentError, currentLog, currentQueuePosition, lostWhilePending])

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
  // it sits in the Setup tab, so that tab opens first; focus goes to the pose model, as the menu item that led here
  // closes (and a render error said there is read from it)
  function showProcessing() {
    setTab('setup')
    requestAnimationFrame(() => {
      const panel = document.getElementById('processing')
      // when rendering is blocked, the Next note at the top of the tab says why, so it is what comes into view
      ;(document.getElementById('setup-next') ?? panel)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      // the pose model when "More settings" is open, otherwise its button
      panel?.querySelector<HTMLElement>('select, .rsettings__toggle')?.focus({ preventScroll: true })
    })
  }

  // the header's "Export take": the Export tab, with focus on the format (tab mock-ups, 2026-11-30)
  function openExport() {
    setTab('export')
    requestAnimationFrame(() => document.getElementById(EXPORT_FORMAT_ID)?.focus())
  }

  // a motion opens on Overview when it has a finished version, otherwise on Setup, where a render starts; once per
  // motion, so a poll or a finished render doesn't take the reader off the tab they chose
  useEffect(() => {
    if (!detail || tabChosenFor.current === detail.uuid) return
    tabChosenFor.current = detail.uuid
    setTab(detail.versions.some((v) => v.status === 'done') ? 'overview' : 'setup')
  }, [detail])

  // the two columns fill the window under the header, each scrolling inside itself (results.css, .fitcols)
  const columnsRef = useRef<HTMLDivElement>(null)
  useFitToWindow(columnsRef, detail !== null)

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
          <Link className="btn btn--primary" to="/motions">
            Back to motions
          </Link>
        </p>
      </div>
    )
  }


  const crumb = crumbProject(detail.projects, fromProject)
  // what the motion still needs before Start rendering works, said once at the top of the Setup tab
  const nextStep = nextStepText(
    renderBlockers(detail.recordings.length, renderHeight !== null, detail.performer?.full_name ?? null, locked),
  )

  // each camera's calibration error in the shown version, by recording: the results name cameras by their video
  const calibrationFor = camerasByRecording(results)
  const calibrationGoodPx = results?.calibration_good_px ?? 3

  // the Setup tab, laid out as the tab mock-ups draw it (2026-11-30): a Cameras card, a Performer card, a Render
  // settings card with the next render's choices as rows, then Start rendering
  const nextSmoother = SMOOTHER_LABEL[settingsForm.smoother] ?? settingsForm.smoother
  const nextSync = `${settingsForm.syncSignal === 'chirp' ? 'Chirp' : 'Clap'} · ${loudnessLabel(settingsForm.clapLoudness)} loudness`
  const typedTimes = settingsForm.clapTimes.some((t) => t.trim() !== '')
  // "Rerun with <the other smoother>" on the shown finished render (SPEC-wave2.md item 4)
  const canRerun = Boolean(current && showResults && current.source === 'pipeline')
  const rerunWith = current ? SMOOTHER_LABEL[otherSmoother(normalise(current.settings).smoother)] : ''
  const rerunHeightChanged =
    current !== null && renderHeight !== null && current.height_m !== null && Math.abs(renderHeight.height_m - current.height_m) > 0.005
  const setupPanel = (
    <>
      {/* what the motion still needs before Start rendering works: the only place it is said, so a screen reader
          hears it once; the button stays disabled until it is done */}
      {nextStep && (
        <p className="note setup__next" id="setup-next">
          <InfoIcon />
          <span>
            <b>Next:</b> {nextStep}
          </span>
        </p>
      )}
      <section className="tcard" aria-labelledby="setup-cameras">
        <h2 id="setup-cameras" className="tcard__title">
          Cameras
        </h2>
        {/* the status itself is the chip beside the motion's name in the header */}
        {lost && <p className="ws__note">Lost connection with the server.</p>}
        <div className="setup__cams">
          {detail.recordings.map((r, i) => (
            <div key={r.uuid} className="setup__cam">
              <div className="setup__camtext">
                <p className="setup__camname">
                  {/* the project goes along, so the recording's link back to this motion keeps it (issue #260, scan F2) */}
                  <Link
                    to={
                      fromProject
                        ? `/recordings/${r.recording}?project=${encodeURIComponent(fromProject)}`
                        : `/recordings/${r.recording}`
                    }
                  >
                    Cam {r.camera_slot + 1} · {r.name || 'Untitled recording'}
                  </Link>
                  {i === 0 && detail.recordings.length > 1 && <span> (Reference)</span>}
                </p>
                <p className="setup__camspec">{cameraSpec(r)}</p>
              </div>
              {/* the shown version's calibration error for this camera */}
              <CalibrationBadge camera={calibrationFor.get(r.recording)} goodPx={calibrationGoodPx} versionNumber={currentNumber} />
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
        {detail.recordings.length === 0 && <p className="ws__note">No recordings in this motion yet.</p>}
        {recordingError && (
          <p role="alert" className="setup__error">
            {recordingError}
          </p>
        )}
        <button type="button" className="btn btn--ghost btn--block setup__btn" disabled={locked} onClick={() => setAddingRecording(true)}>
          Choose recordings
        </button>
        {locked ? (
          // the way to unlock it stays visible, not only in a hover title (scan 3, A-F6)
          <p className="ws__note">Locked while this motion has versions (delete them from the ⋮ menu to change it)</p>
        ) : (
          detail.recordings.length > 1 && (
            <p className="ws__note">Cam 1 is the reference the others are placed from. The arrows change the order.</p>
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

      {/* one performer for every camera (Gianni, 2026-11-29: "It should be a performer per motion") */}
      <section className="tcard" aria-labelledby="setup-performer">
        <h2 id="setup-performer" className="tcard__title">
          Performer
        </h2>
        <div className="setup__performer">
          <p title={detail.performer?.full_name ?? undefined}>
            {detail.performer?.full_name ?? (detail.performer_height !== null ? 'Height only' : 'No performer yet')}
            {renderHeight !== null ? ` · ${renderHeight.height_m.toFixed(2)} m` : ''}
            {renderHeight === null && <span className="setup__camspec"> · height not set</span>}
          </p>
          {/* stays enabled when the motion is locked: each version keeps the height it rendered with */}
          <button
            type="button"
            className="btn btn--ghost setup__btn"
            // the visible word alone says nothing to a screen reader (scan 2 check, flag A)
            aria-label={detail.performer || detail.performer_height !== null ? 'Change performer' : 'Set performer'}
            onClick={() => setChoosingPerformer(true)}
          >
            {detail.performer || detail.performer_height !== null ? 'Change' : 'Set performer'}
          </button>
        </div>
      </section>

      {/* the next render's settings as rows; "More settings" opens the form. The shown version's own settings are in
          Overview ("was made with") */}
      <section id="processing" className="tcard" aria-labelledby="setup-render">
        <h2 id="setup-render" className="tcard__title">
          Render settings
        </h2>
        <dl className="tcard__rows" aria-describedby="setup-render-note">
          <div>
            <dt>Pose model</dt>
            <dd>{POSE_LABEL[poseModel] ?? poseModel}</dd>
          </div>
          <div>
            <dt>Smoother</dt>
            <dd>{nextSmoother}</dd>
          </div>
          <div>
            <dt>Sync</dt>
            <dd>{nextSync}</dd>
          </div>
          {typedTimes && (
            <div>
              <dt>{settingsForm.syncSignal === 'chirp' ? 'Chirp' : 'Clap'} times</dt>
              <dd>Typed</dd>
            </div>
          )}
          {settingsForm.calibrationFrom && (
            <div>
              <dt>Calibration</dt>
              <dd>Reused</dd>
            </div>
          )}
        </dl>
        <p id="setup-render-note" className="sr-only">
          The settings the next version you render will use.
        </p>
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
          before={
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
          }
        />
        {canRerun && current && (
          <>
            <button
              type="button"
              className="btn btn--ghost btn--block setup__btn"
              aria-label={`Rerun version ${current.number} with ${rerunWith}`}
              disabled={busy || lost || rendering}
              onClick={() => void onRerunOtherSmoother()}
            >
              {rendering ? 'Starting…' : `Rerun with ${rerunWith}`}
            </button>
            {rerunHeightChanged && renderHeight && (
              <p className="ws__note">
                The rerun uses the height set now, {renderHeight.height_m.toFixed(2)} m, not this render&apos;s{' '}
                {current.height_m?.toFixed(2)} m.
              </p>
            )}
          </>
        )}
        {!settingsCheck.ok && (
          <ul role="alert" className="setup__error">
            {settingsCheck.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
      </section>

      {/* the reason it is disabled is the Next note at the top of this tab: read with the button, and pointed to here,
          since the tab scrolls and the note can be out of view (scan of the page details change, F1) */}
      <button
        type="button"
        className="btn btn--primary btn--block setup__start"
        disabled={!canRender || !settingsCheck.ok}
        aria-describedby={nextStep ? 'setup-next' : undefined}
        onClick={onStartRendering}
      >
        {rendering ? 'Starting…' : 'Start rendering'}
      </button>
      {nextStep && (
        <p className="ws__note" aria-hidden="true">
          Not ready yet: see Next at the top of this tab.
        </p>
      )}
      {busy && (
        <p className="ws__note">
          {runningQueuePosition
            ? 'A render is waiting for a free slot; rerun or render again once it has finished.'
            : 'A render is running; rerun or render again once it has finished.'}
        </p>
      )}
      {lostNotice && (
        <p role="alert" className="setup__error">
          Lost connection with server.
        </p>
      )}
      {renderError && (
        <p role="alert" className="setup__error">
          {renderError}
        </p>
      )}
    </>
  )

  // lines above the player: a lost connection (the Setup tab may not be open to say so) and a cancel that came late
  const notices = [
    lost ? "Lost connection with the server. The render's progress is unknown until it answers again." : null,
    current?.cancel_requested ? 'Cancel arrived after this render had finished, so its result is kept.' : null,
  ].filter(Boolean)

  return (
    <>
      <div className="ws__bar">
        <div>
          <BackLink to="/motions" label="Back to projects" />
          {/* the project it was opened from, else the first it is in, or none (issue #260); then a divider and the
              motion's name as the page's title (tab mock-ups, 2026-11-30) */}
          <Breadcrumbs items={motionCrumbs(detail.name, crumb)} titled />
        </div>
        {/* the same status chip as the motion's card on the Motions page, beside its name; hidden while the server
            is lost, since the status may be out of date (the Setup tab and the player say the connection is lost) */}
        {!lost && <StatusChip status={detail.status} />}
        <span className="spacer" />
        <VersionPicker
          versions={versions}
          current={current}
          lost={lost}
          onSelect={setSelectedVersion}
          onNewVersion={showProcessing}
        />
        {/* Delete version, Delete motion and the run log (tab mock-ups, 2026-11-30) */}
        <MotionPageMenu
          versionNumber={current?.number ?? null}
          // any render that is not waiting or running can go (SPEC-wave2.md item 1)
          canDeleteVersion={current !== null && current.status !== 'queued' && current.status !== 'running'}
          onDeleteVersion={() => setConfirming('version')}
          deleteMotionBlocked={busy ? 'A render is waiting or running. Cancel it first to delete the motion.' : null}
          onDeleteMotion={() => setConfirming('motion')}
        />
        {/* opens the Export tab, where the format is chosen and any reason it can't export is shown; plain until
            the version on screen is finished, so Start rendering is the one purple button (headerExport.ts) */}
        <button type="button" className={`btn ${headerExportStyle(current)} btn--sm`} onClick={openExport}>
          <ExportIcon />
          Export take
        </button>
      </div>

      <div className="ws ws--two fitcols" ref={columnsRef}>
        {motionId && (
          // one 3D scene for every state: before a render finishes it shows the empty floor and the status,
          // and the finished skeleton loads into the same scene (Gianni, 2026-11-29: "Get rid of the preview")
          <VersionResults
            // keyed on the motion only, so the scene stays through a first render, a rerun, a switch to
            // another version or a deletion; VersionResults resets its per-version state itself (scan 1, F4)
            key={motionId}
            motionId={motionId}
            number={currentNumber}
            stage={showResults ? null : { message: viewer.message ?? '', details: viewer.details }}
            results={results}
            resultsProblem={resultsProblem}
            onRetryResults={() => {
              keepResultsProblem.current = true
              setRetryingResults(true)
              setResultsAttempt((n) => n + 1)
            }}
            retryingResults={retryingResults}
            mainClassName="ws__center results__inpage"
            sideClassName="ws__right results__side"
            notice={notices.length > 0 ? notices.join(' ') : null}
            // where a render has got, or where it stopped (desktop port SPEC done checks 3 and 4), under the view; a
            // finished one shows its results instead
            banner={
              !showResults && current && (current.status === 'queued' || current.status === 'running' || current.progress) ? (
                <RenderProgress
                  key={current.uuid}
                  lost={lost}
                  onReconnect={() => void reloadDetail('user', setRenderError)}
                  version={current}
                  recordings={detail.recordings}
                  waitingText={current.status === 'queued' && currentQueuePosition ? waitingMessage(currentQueuePosition) : null}
                  onCancel={onCancelRender}
                />
              ) : null
            }
            tab={tab}
            onTabChange={setTab}
            // the settings the shown version was made with and its rerun, then the comparison of finished versions
            overviewBottom={
              <>
                {current && showResults && (
                  // what the shown version was made with; its rerun is in the Setup tab, as the mock-ups draw it
                  <RenderSettingsSummary version={current} cameraNames={cameraNames} />
                )}
                {motionId && (
                  <CompareVersions
                    motionId={motionId}
                    doneCount={doneCount}
                    doneKey={doneKey}
                    currentUuid={current?.uuid ?? null}
                    onSelect={setSelectedVersion}
                  />
                )}
              </>
            }
            // the run's log, pinned at the bottom of the right column under the side panel, always on the page once there
            // is a version (desktop port SPEC done check 6; tab mock-ups follow-up, 2026-11-30: "keep that visible", and
            // out of the left column so it fits one screen)
            sideBelow={<LogPanel motionId={motionId} version={current} />}
            setup={setupPanel}
            exportPanel={
              // keyed on the version, so a download still running for another version can't leave its message or its
              // busy button on this one
              <ExportPanel
                key={current?.uuid ?? 'none'}
                motionUuid={motionId}
                motionName={motionName}
                version={current}
                latestDone={[...versions].reverse().find((v) => v.status === 'done') ?? null}
                format={exportFormat}
                onFormatChange={setExportFormat}
              />
            }
          />
        )}
      </div>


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
            const back = crumbProject(detail.projects, fromProject)
            navigate(back ? `/projects/${back.uuid}` : '/motions', { replace: true })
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

      {choosingPerformer && motionId && (
        <PerformerDialog
          motionId={motionId}
          performerId={detail.performer?.id ?? null}
          performerHeight={detail.performer_height}
          onSaved={() => void reloadDetail('user')}
          onClose={() => setChoosingPerformer(false)}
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
