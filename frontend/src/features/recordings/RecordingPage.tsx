import { useEffect, useState, type CSSProperties } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useAuth } from '@/app/AuthProvider'
import { useStudio } from '@/app/StudioProvider'
import { ConfirmDeleteDialog } from '@/components/ui/ConfirmDeleteDialog'
import { StickFigure } from '@/components/ui/StickFigure'
import { deleteRecording, getRecording, recordingVideoUrl } from '@/lib/recordings'
import { isNotFound } from '@/lib/django'
import type { Recording } from '@/types'
import './recordings.css'

function clock(seconds: number) {
  const m = Math.floor(seconds / 60)
    .toString()
    .padStart(2, '0')
  const s = (seconds % 60).toString().padStart(2, '0')

  return `${m}:${s}`
}

/** Shown in place of a camera detail the server did not measure. */
const UNKNOWN = '–'

/** A positive, finite number, or null for anything else (missing, zero, NaN). */
function measured(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/** "1920 × 1080", or a dash when either side is unknown. */
function formatResolution(width: number | null | undefined, height: number | null | undefined) {
  const w = measured(width)
  const h = measured(height)

  return w && h ? `${Math.round(w)} × ${Math.round(h)}` : UNKNOWN
}

/** "30 fps" or "59.94 fps": at most two decimals, no trailing zeros. A dash when unknown. */
function formatFrameRate(fps: number | null | undefined) {
  const rate = measured(fps)

  return rate ? `${Number(rate.toFixed(2))} fps` : UNKNOWN
}

/**
 * One video from one camera. Opened as /recordings/new it records from that camera;
 * opened as /recordings/:id it plays a stored video and lets you choose its performer.
 */
export function RecordingPage() {
  const { recordingId } = useParams()
  const { user } = useAuth()
  const { recordings, recordingsLoading, recordingsError, refreshRecordings, refreshMotions } = useStudio()
  const navigate = useNavigate()
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const isNew = recordingId === 'new'
  const found = isNew ? undefined : recordings.find((r) => r.id === recordingId)
  // Always fetch the recording itself: the studio list may be pending, failed, missing a recent upload,
  // or out of date (a performer set from a motion's dialog, or on this page before a trip away and back).
  // The list's copy fills the page while the fetch runs.
  const [fetched, setFetched] = useState<Recording | null>(null)
  // Why the fetch failed. Only a 404 means the recording is not there; other errors can be retried.
  const [fetchError, setFetchError] = useState<{ notFound: boolean; message: string } | null>(null)
  const [fetchAttempt, setFetchAttempt] = useState(0)
  useEffect(() => {
    setFetched(null)
    setFetchError(null)
    if (isNew || !recordingId) return
    let cancelled = false
    getRecording(recordingId)
      .then((result) => { if (!cancelled) setFetched(result) })
      .catch((err: unknown) => {
        if (!cancelled) {
          setFetchError({
            notFound: isNotFound(err),
            message: err instanceof Error ? err.message : "Couldn't load this recording.",
          })
        }
      })
    return () => { cancelled = true }
  }, [isNew, recordingId, user, fetchAttempt])
  const fresh = fetched?.id === recordingId ? fetched : undefined
  const recording = fresh ?? found
  // the motions this recording is a camera of, as the server listed them
  const inMotions = recording?.motions ?? []

  const [live, setLive] = useState(false)
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    if (!live) return
    const id = window.setInterval(() => setElapsed((s) => s + 1), 1000)
    return () => window.clearInterval(id)
  }, [live])

  const recordingsStatus = (
    <>
      {recordingsLoading && <p className="page-sub" role="status">Loading recordings…</p>}
      {recordingsError && (
        <p className="page-sub" role="alert">
          {recordingsError}{' '}
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void refreshRecordings()}>
            Retry recordings
          </button>
        </p>
      )}
    </>
  )

  if (!isNew && !recording) {
    if (!fetchError) return (
      <div className="page">
        {recordingsStatus}
        <p className="page-sub">Loading recording…</p>
      </div>
    )

    if (!fetchError.notFound) return (
      <div className="page">
        {recordingsStatus}
        <h1 className="page-title">Couldn't load this recording</h1>
        <p className="page-sub" role="alert">{fetchError.message}</p>
        <p style={{ marginTop: 20 }}>
          <button type="button" className="btn btn--primary" onClick={() => setFetchAttempt((n) => n + 1)}>
            Try again
          </button>
        </p>
      </div>
    )

    return (
      <div className="page">
        {recordingsStatus}
        <h1 className="page-title">Recording not found</h1>
        <p className="page-sub">It may have been removed.</p>
        <p style={{ marginTop: 20 }}>
          <Link className="btn btn--primary" to="/recordings">
            Back to recordings
          </Link>
        </p>
      </div>
    )
  }

  const title = isNew ? 'New recording' : recording?.name ?? ''

  return (
    <div className="page">
      {recordingsStatus}
      <nav className="recording__crumbs" aria-label="Breadcrumb">
        <Link to="/recordings">Recordings</Link>
        <span style={{ color: 'var(--muted-2)' }}>/</span>
        <b>{title}</b>
      </nav>

      <div className="page-head" style={{ marginTop: 16 }}>
        <div>
          <h1 className="page-title">{title}</h1>
          <p className="page-sub">
            {isNew ? 'One camera.' : `${recording?.duration} · ${recording?.origin === 'stream' ? 'Streamed' : 'Uploaded'}`}
          </p>
        </div>
      </div>

      <div className="recording__layout">
        <section>
          <div
            className="recording__screen"
            // the clip's measured shape (width over height, already turned the way the phone was held)
            style={
              recording?.width && recording?.height
                ? ({ '--clip-ratio': String(recording.width / recording.height) } as CSSProperties)
                : undefined
            }
          >
            {recording ? (
              <video
                className="recording__video"
                controls
                crossOrigin="use-credentials"
                src={recordingVideoUrl(recording.id)}
              />
            ) : (
              <StickFigure pose="stand" color="rgba(255, 255, 255, 0.85)" size={220} strokeWidth={5} />
            )}
            {live && (
              <span className="recording__rec">
                <span className="dot dot--rec" /> REC {clock(elapsed)}
              </span>
            )}
          </div>
        </section>

        <aside className="recording__side">
          <dl>
            {/* what the server measured; a dash where it has no value (e.g. no video loaded) */}
            <dt>Resolution</dt>
            <dd>{formatResolution(recording?.width, recording?.height)}</dd>
            <dt>Frame rate</dt>
            <dd>{formatFrameRate(recording?.fps)}</dd>
            <dt>Duration</dt>
            <dd>{isNew ? '—' : recording?.duration}</dd>
          </dl>

          {/* every motion that uses this clip, as tags (Gianni, 2026-11-29: "It should be something like tags
              for the motions they are in"); the performer is set on each motion, for all its cameras */}
          {!isNew && (
            <section className="recording__motions" aria-labelledby="recording-motions">
              <h2 className="eyebrow" id="recording-motions">
                In motions
              </h2>
              {inMotions.length === 0 ? (
                <p className="recording__none">Not in a motion yet.</p>
              ) : (
                <ul className="tags">
                  {inMotions.map((m) => (
                    <li key={m.id}>
                      <Link className="tag" to={`/motions/${m.id}`} title={m.name}>
                        {m.name}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
              <p className="recording__note">The performer and their height are set on each motion.</p>
            </section>
          )}

          {isNew && (
            <button
              className={`btn btn--block ${live ? 'btn--ghost' : 'btn--pink'}`}
              onClick={() => {
                if (live) {
                  setLive(false)
                } else {
                  setElapsed(0)
                  setLive(true)
                }
              }}
            >
              {live ? `Stop · ${clock(elapsed)}` : 'Start recording'}
            </button>
          )}

          {/* SPEC-wave2.md item 1; the server refuses while a motion with renders uses it, and says which */}
          {recording && !isNew && (
            <button
              type="button"
              className="btn btn--danger btn--sm"
              style={{ marginTop: 16, alignSelf: 'flex-start' }}
              onClick={() => setConfirmingDelete(true)}
            >
              Delete recording
            </button>
          )}
        </aside>
      </div>

      {confirmingDelete && recording && (
        <ConfirmDeleteDialog
          title={`Delete "${recording.name || 'Untitled recording'}"?`}
          confirmLabel="Delete recording"
          onClose={() => setConfirmingDelete(false)}
          onConfirm={async () => {
            await deleteRecording(recording.id)
            void refreshRecordings()
            void refreshMotions()
            navigate('/recordings', { replace: true })
          }}
        >
          <p>The recording and its video go, which frees the space it takes on your plan. This can't be undone.</p>
          {inMotions.length > 0 && (
            <p style={{ marginTop: 8 }}>
              It is used by {inMotions.map((m) => `"${m.name}"`).join(', ')}. It is taken out of a motion with no
              versions; while a motion has versions, the delete is refused until they are deleted.
            </p>
          )}
        </ConfirmDeleteDialog>
      )}
    </div>
  )
}
