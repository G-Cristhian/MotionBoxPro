import { useCallback, useEffect, useRef, useState } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { motionPath } from '@/features/motions/crumbs'
import { AlertIcon } from '@/components/ui/Icons'
import { ApiError } from '@/lib/django'
import {
  getMotion,
  getVersionResults,
  versionLabel,
  type ApiMotion,
  type ApiVersionResults,
  type ExportFormat,
} from '@/lib/motions'
import { createReplyGate, loadTake } from './loadTake'
import { pollFailureIsFinal, viewState } from './resultsState'
import type { MotionLoad } from './resultsState'
import { VersionResults, type SideTab } from './VersionResults'
import { CalibrationBadge } from './CameraList'
import { cameraSpec, camerasByRecording } from './cameras'
import { ExportIcon } from '@/components/ui/Icons'
import { ExportPanel } from '@/features/motions/ExportPanel'
import { EXPORT_FORMAT_ID } from '@/lib/motions'
import { useFitToWindow } from '@/lib/useFitToWindow'
import { RenderSettingsSummary } from '@/features/motions/RenderSettingsSummary'

import '@/features/projects/projects.css'
import './results.css'

/** How often a take that is still processing is asked about again. */
const POLL_MS = 3000

function errorLoad(err: unknown): MotionLoad {
  if (err instanceof ApiError) return { kind: 'error', status: err.status ?? null, message: err.message }
  return { kind: 'error', status: 0, message: err instanceof Error ? err.message : String(err) }
}

function camerasFailed(err: unknown) {
  return `Camera positions and whether this animation may be inaccurate could not be loaded (${err instanceof Error ? err.message : String(err)}).`
}

/**
 * The results view of one take (a motion version): its skeleton playing in 3D on the desktop
 * preview's floor grid, with the desktop preview's transport. Reached at
 * /motions/:motionId/versions/:number/results. The motion page shows the same results in place
 * (VersionResults); this address stays as a direct link to one version.
 */
export function TakeResultsPage() {
  const { motionId, number: numberParam } = useParams()
  const [searchParams] = useSearchParams()
  const [load, setLoad] = useState<MotionLoad>({ kind: 'loading' })
  const [detail, setDetail] = useState<ApiMotion | null>(null)
  // cameras and progress; the view still works without them, so a failure here is only a notice
  const [results, setResults] = useState<ApiVersionResults | null>(null)
  const [resultsProblem, setResultsProblem] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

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

  // Try again keeps the problem and its button ("Trying…") until the answer, so keyboard focus stays (issue #247)
  const [retrying, setRetrying] = useState(false)
  const keepProblem = useRef(false)
  const retryFocus = useRetryFocus()
  const title = useRef<HTMLHeadingElement>(null)

  // the motion, again on "Try again"
  useEffect(() => {
    const signal = { cancelled: false }
    if (!keepProblem.current) setLoad({ kind: 'loading' })
    keepProblem.current = false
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

  const retry = () => {
    keepProblem.current = true
    setRetrying(true)
    setAttempt((n) => n + 1)
  }
  // any new answer ends a retry: the page heading takes keyboard focus once the take loaded, the button when it failed
  useEffect(() => {
    setRetrying(false)
  }, [load])
  useEffect(() => {
    if (!retrying) retryFocus.settle(load.kind === 'loaded' ? title.current : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retrying])
  const version = detail?.versions.find((v) => String(v.number) === numberParam) ?? null
  // keeps the project the motion was opened from, so its breadcrumb still leads back there (issue #260)
  const motionLink = motionId ? motionPath(motionId, searchParams.get('project')) : '/motions'
  const cameraNames = (detail?.recordings ?? []).map((r) => `Cam ${r.camera_slot + 1}`)
  const calibrationFor = camerasByRecording(results)

  // the side panel's tab (tab mock-ups, 2026-11-30); the header's "Export take" opens Export with focus on the format
  const [tab, setTab] = useState<SideTab>('overview')
  const [exportFormat, setExportFormat] = useState<ExportFormat>('bvh')
  // the two columns fill the window under the header, each scrolling inside itself (results.css, .fitcols)
  const columnsRef = useRef<HTMLDivElement>(null)
  useFitToWindow(columnsRef, state.kind === 'ready')

  const openExport = () => {
    setTab('export')
    requestAnimationFrame(() => document.getElementById(EXPORT_FORMAT_ID)?.focus())
  }

  return (
    <>
      <div className="ws__bar">
        <nav className="ws__crumbs" aria-label="Breadcrumb">
          <Link to="/motions">Motions</Link>
          <span className="results__sep" aria-hidden="true">
            /
          </span>
          {detail ? <Link to={motionLink}>{detail.name}</Link> : <span>Motion</span>}
          <span className="ws__crumbdiv" aria-hidden="true" />
          <b className="ws__crumbtitle" aria-current="page">
            {numberParam ? `Version ${numberParam} results` : 'Results'}
          </b>
        </nav>
        <span className="spacer" />
        {/* the version this page shows; other versions are picked on the motion page */}
        {version && <span className="ws__version">{versionLabel(version)}</span>}
        {state.kind === 'ready' && (
          <button type="button" className="btn btn--primary btn--sm" onClick={openExport}>
            <ExportIcon />
            Export take
          </button>
        )}
      </div>

      <div className="results">
        {/* the header names the take once it shows (tab mock-ups, 2026-11-30), so the heading is then for screen
            readers and keyboard focus only; it stays visible above a message */}
        <h1 ref={title} className={state.kind === 'ready' ? 'sr-only' : 'results__title'} tabIndex={-1}>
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
              <RetryButton focus={retryFocus} busy={retrying} onRetry={retry} />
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
        {state.kind === 'cancelled' && (
          <div className="results__notice" role="status">
            <p>
              <b>This render was cancelled.</b> <Link to={motionLink}>Back to the motion</Link> to render it again.
            </p>
          </div>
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

        {state.kind === 'ready' && motionId && (
          <div className="results__layout fitcols" ref={columnsRef}>
            <VersionResults
              key={`${motionId}-${state.number}-${attempt}`}
              motionId={motionId}
              number={state.number}
              results={results}
              resultsProblem={resultsProblem}
              onRetryResults={() => void retryCameras()}
              retryingResults={retryingCameras}
              mainClassName="results__main"
              sideClassName="results__side"
              tab={tab}
              onTabChange={setTab}
              overviewTop={
                <section className="tcard" aria-labelledby="take-facts-title">
                  <h2 id="take-facts-title" className="tcard__title">
                    Take
                  </h2>
                  <dl className="tcard__rows">
                    {version && (
                      <div>
                        <dt>Version</dt>
                        <dd>{versionLabel(version)}</dd>
                      </div>
                    )}
                    {detail && (
                      <div>
                        <dt>Cameras</dt>
                        <dd>{detail.recordings.length}</dd>
                      </div>
                    )}
                  </dl>
                </section>
              }
              overviewBottom={
                <>
                  {/* the settings it was made with; a rerun starts from the motion page, where renders are run */}
                  {version && <RenderSettingsSummary version={version} cameraNames={cameraNames} />}
                  <p className="results__back">
                    <Link to={motionLink}>Back to the motion</Link>
                  </p>
                </>
              }
              // this page shows one finished version: its cameras and performer as they were, read only; they
              // are changed, and new versions rendered, on the motion page
              setup={
                <>
                  <section className="tcard" aria-labelledby="take-cameras-title">
                    <h2 id="take-cameras-title" className="tcard__title">
                      Cameras
                    </h2>
                    <div className="takelist">
                      {(detail?.recordings ?? []).map((r, i) => (
                        <div key={r.uuid} className="takelist__row takelist__row--order">
                          <div className="takelist__text">
                            <p className="takelist__name">
                              <span className="ws__cam">Cam {r.camera_slot + 1}</span>{' '}
                              <Link to={`/recordings/${r.recording}`}>{r.name || 'Untitled recording'}</Link>
                            </p>
                            <p className="takelist__specs">
                              {i === 0 && (detail?.recordings.length ?? 0) > 1 ? 'Reference · ' : ''}
                              {cameraSpec(r)}
                            </p>
                          </div>
                          <CalibrationBadge
                            camera={calibrationFor.get(r.recording)}
                            goodPx={results?.calibration_good_px ?? 3}
                            versionNumber={state.number}
                          />
                        </div>
                      ))}
                    </div>
                  </section>
                  {version?.height_m != null && (
                    <section className="tcard" aria-labelledby="take-performer-title">
                      <h2 id="take-performer-title" className="tcard__title">
                        Performer
                      </h2>
                      <p className="takelist__specs">{version.height_m.toFixed(2)} m tall in this version</p>
                    </section>
                  )}
                  <p className="tcard results__muted">
                    To change the cameras, the performer or the render settings, or to render a new version, go to{' '}
                    <Link to={motionLink}>the motion page</Link>.
                  </p>
                </>
              }
              exportPanel={
                detail ? (
                  <ExportPanel
                    key={version?.uuid ?? 'none'}
                    motionUuid={motionId}
                    motionName={detail.name}
                    version={version}
                    latestDone={[...detail.versions].reverse().find((v) => v.status === 'done') ?? null}
                    format={exportFormat}
                    onFormatChange={setExportFormat}
                  />
                ) : null
              }
            />
          </div>
        )}
      </div>
    </>
  )
}
