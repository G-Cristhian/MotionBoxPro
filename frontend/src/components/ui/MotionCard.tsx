import { Link } from 'react-router-dom'
import { MOTION_STATUS_LABEL, motionStatusLabel } from '@/lib/motions'
import type { Motion } from '@/types'
import { MotionActions } from './MotionActions'
import { StickFigure } from './StickFigure'
import { motionPath } from '@/features/motions/crumbs'
import './cards.css'

/** The motion's status as a tinted chip: Draft, Queued, Running, Done, Failed or Cancelled. */
export function StatusChip({ status }: { status: string }) {
  // unknown statuses get the plain draft look, so the chip never depends on a style that does not exist
  const tone = status in MOTION_STATUS_LABEL ? status : 'other'

  return (
    <span className={`status-chip status-chip--${tone}`}>
      {(status === 'queued' || status === 'running') && <span className="status-chip__dot" aria-hidden="true" />}
      <span className="sr-only">Status: </span>
      {motionStatusLabel(status)}
    </span>
  )
}

/** The projects a motion is in, each a link, or "No project". */
export function MotionProjects({ motion }: { motion: Motion }) {
  if (motion.projects.length === 0) return <span className="mcard__noproject">No project</span>

  return (
    <>
      {motion.projects.map((p, i) => (
        <span key={p.id}>
          {i > 0 && ', '}
          <Link to={`/projects/${p.id}`}>{p.name}</Link>
        </span>
      ))}
    </>
  )
}

/**
 * A motion on the Motions page: its thumbnail, name, project and status, and the "…" menu.
 * `projectId` is the project picked on the page, if any, so the menu can offer "Remove from project" and the
 * motion page's breadcrumb leads back to it (issue #260).
 */
export function MotionCard({ motion, projectId, onGone }: { motion: Motion; projectId?: string; onGone?: () => void }) {
  return (
    <article className="mcard">
      {/* the thumbnail and name are one link; the project links and the menu sit outside it, since a link
          cannot hold another */}
      <Link className="mcard__link" to={motionPath(motion.id, projectId)}>
        <div className="mcard__stage">
          <StickFigure pose={motion.pose} color={`var(--${motion.accent})`} size={112} strokeWidth={6} />
        </div>
        <h3 className="mcard__name">{motion.name}</h3>
      </Link>
      <p className="mcard__project">
        <MotionProjects motion={motion} />
      </p>
      <div className="mcard__foot">
        <StatusChip status={motion.status} />
        <MotionActions motion={motion} projectId={projectId} onGone={onGone} />
      </div>
    </article>
  )
}
