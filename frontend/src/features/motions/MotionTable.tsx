import { Link } from 'react-router-dom'
import { MotionActions } from '@/components/ui/MotionActions'
import { MotionProjects, StatusChip } from '@/components/ui/MotionCard'
import { StickFigure } from '@/components/ui/StickFigure'
import { updatedText } from '@/lib/projects'
import type { Motion } from '@/types'
import { motionPath } from './crumbs'

/** The Motions page's list view: one row per motion, with the same "…" menu as the cards. */
export function MotionTable({
  motions,
  projectId,
  onGone,
}: {
  motions: Motion[]
  projectId?: string
  onGone?: () => void
}) {
  return (
    <table className="mtable">
      <thead>
        <tr>
          <th className="mtable__thumbcol">
            <span className="sr-only">Thumbnail</span>
          </th>
          <th>Name</th>
          <th>Project</th>
          <th>Status</th>
          <th className="mtable__optional">Duration</th>
          <th className="mtable__optional">Last updated</th>
          <th>
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {motions.map((motion) => (
          <tr key={motion.id}>
            <td className="mtable__thumbcol">
              <div className="mtable__thumb" aria-hidden="true">
                <StickFigure pose={motion.pose} color={`var(--${motion.accent})`} size={30} strokeWidth={5} />
              </div>
            </td>
            <td>
              <Link className="mtable__name" to={motionPath(motion.id, projectId)}>
                {motion.name}
              </Link>
            </td>
            <td className="mrow__project">
              <MotionProjects motion={motion} />
            </td>
            <td>
              <StatusChip status={motion.status} />
            </td>
            <td className="mtable__optional mtable__muted mtable__num">{motion.duration || '—'}</td>
            <td className="mtable__optional mtable__muted">{motion.lastEdited ? updatedText(motion.lastEdited) : '—'}</td>
            <td className="mtable__actions">
              <MotionActions motion={motion} projectId={projectId} onGone={onGone} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
