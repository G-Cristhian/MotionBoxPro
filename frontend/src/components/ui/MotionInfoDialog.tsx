import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { getMotion, POSE_LABEL, type ApiMotion } from '@/lib/motions'
import type { Motion } from '@/types'
import { InfoIcon } from './Icons'
import { Modal } from './Modal'
import { MotionIdentity } from './MotionIdentity'
import './MotionInfoDialog.css'

/** "Nov 30, 2026", with the time on hover */
function day(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' })
}

/** m:ss.s, or a dash when the server did not measure it */
function length(seconds: number | null | undefined): string {
  if (seconds == null) return '—'
  const m = Math.floor(seconds / 60)
  const s = (seconds % 60).toFixed(1).padStart(4, '0')

  return `${m}:${s}`
}

/**
 * The motion's details, from its "…" menu (popout concept 02): when it was made, its projects, performer,
 * cameras and renders. "Edit details" opens Rename, the one detail of a motion that can be edited from here.
 * The concept's description, format and size are left out: the server keeps none of them for a motion.
 */
export function MotionInfoDialog({ motion, onClose, onEdit }: { motion: Motion; onClose: () => void; onEdit?: () => void }) {
  const [info, setInfo] = useState<ApiMotion | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const ask = new AbortController()
    setError(null)
    getMotion(motion.id, ask.signal)
      .then(setInfo)
      .catch((err: unknown) => {
        if (!ask.signal.aborted) setError(err instanceof Error ? err.message : 'Could not load the motion.')
      })

    return () => ask.abort()
  }, [motion.id, attempt])

  const cameras = info ? [...info.recordings].sort((a, b) => a.camera_slot - b.camera_slot) : []
  const finished = info?.versions.filter((v) => v.status === 'done') ?? []
  const latest = finished[finished.length - 1]
  const lastEdited = motion.lastEdited ?? info?.updated_at

  return (
    <Modal title="Motion information" icon={<InfoIcon size={20} />} onClose={onClose}>
      <MotionIdentity motion={motion}>
        {motion.projects.length > 0 ? (
          <span className="minfo__projects">
            {motion.projects.map((p) => (
              <Link key={p.id} to={`/projects/${p.id}`} onClick={onClose}>
                {p.name}
              </Link>
            ))}
          </span>
        ) : (
          <span className="minfo__muted">No project</span>
        )}
      </MotionIdentity>

      {!info && !error && <p className="minfo__muted minfo__loading">Loading details…</p>}

      {error && (
        <div className="minfo__loading">
          <p role="alert" className="pop__error" style={{ marginTop: 0, marginBottom: 10 }}>
            {error}
          </p>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}

      {info && (
        <>
          <dl className="minfo__grid">
            <div>
              <dt>Created</dt>
              <dd title={new Date(info.created_at).toLocaleString()}>{day(info.created_at)}</dd>
            </div>
            <div>
              <dt>Last updated</dt>
              <dd title={lastEdited ? new Date(lastEdited).toLocaleString() : undefined}>{lastEdited ? day(lastEdited) : '—'}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd>{length(latest?.duration_s)}</dd>
            </div>
            <div>
              <dt>Frame rate</dt>
              <dd>{latest?.fps != null ? `${Math.round(latest.fps)} FPS` : '—'}</dd>
            </div>
            <div>
              <dt>Performer</dt>
              <dd>{info.performer?.full_name ?? 'None chosen'}</dd>
            </div>
            <div>
              <dt>Height used</dt>
              <dd>{info.render_height ? `${info.render_height.height_m.toFixed(2)} m` : 'Not set'}</dd>
            </div>
            <div>
              <dt>Pose model</dt>
              <dd>{latest ? (POSE_LABEL[latest.pose_model] ?? latest.pose_model) : '—'}</dd>
            </div>
            <div>
              <dt>Versions</dt>
              <dd>
                {info.versions.length} ({finished.length} finished)
              </dd>
            </div>
          </dl>

          <section className="minfo__section">
            <h3 className="minfo__heading">Cameras ({cameras.length})</h3>
            {cameras.length === 0 ? (
              <p className="minfo__muted">No recordings added yet.</p>
            ) : (
              <ul className="minfo__cams">
                {cameras.map((c, i) => (
                  <li key={c.uuid}>
                    <span className="minfo__cam-name">
                      Camera {i + 1}
                      {i === 0 && <span className="minfo__tag">Reference</span>}
                      <span className="minfo__muted">{c.name}</span>
                    </span>
                    <span className="minfo__muted">
                      {c.width && c.height ? `${c.width}×${c.height}` : '—'} · {c.fps ? `${Math.round(c.fps)} fps` : '—'} ·{' '}
                      {length(c.duration_s)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      <div className="pop__foot">
        <div className="pop__btns">
          <button type="button" className="btn btn--ghost" onClick={onClose} autoFocus>
            Close
          </button>
          {onEdit && (
            <button type="button" className="btn btn--primary" onClick={onEdit}>
              Edit details
            </button>
          )}
        </div>
      </div>
    </Modal>
  )
}
