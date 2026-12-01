import { useCallback, useEffect, useRef, useState } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { motionPath } from '@/features/motions/crumbs'
import { AlertIcon } from '@/components/ui/Icons'
import { ApiError } from '@/lib/django'
import {
  getMotion,
  getVersionResults,
  POSE_LABEL,
  SOURCE_LABEL,
  type ApiMotion,
  type ApiVersionResults,
} from '@/lib/motions'
import { createReplyGate, loadTake } from './loadTake'
import { pollFailureIsFinal, viewState } from './resultsState'
import type { MotionLoad } from './resultsState'
import { VersionResults } from './VersionResults'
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
        <h1 ref={title} className="results__title">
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
          <div className="results__layout">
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
              sideTop={
                <>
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
                  </dl>
                </>
              }
              sideBottom={
                <p className="results__back">
                  <Link to={motionLink}>Back to the motion</Link>
                </p>
              }
            />
          </div>
        )}
      </div>
    </>
  )
}
