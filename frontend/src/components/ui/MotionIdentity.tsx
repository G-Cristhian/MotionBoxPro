import type { ReactNode } from 'react'
import type { Motion } from '@/types'
import { StatusChip } from './MotionCard'
import { StickFigure } from './StickFigure'

/**
 * Which motion a popout is about: its figure on a dark tile, its name and its status (popout concepts 01, 02, 07).
 * `children` goes under the name, after the status (the project links in Motion information).
 */
export function MotionIdentity({ motion, small = false, children }: { motion: Motion; small?: boolean; children?: ReactNode }) {
  return (
    <div className="pop__identity">
      <span className={small ? 'pop__thumb pop__thumb--sm' : 'pop__thumb'} aria-hidden="true">
        <StickFigure pose={motion.pose} color={`var(--${motion.accent})`} size={small ? 30 : 40} strokeWidth={small ? 3 : 4} />
      </span>
      <span className="pop__identity-text">
        <span className={small ? 'pop__identity-name pop__identity-name--sm' : 'pop__identity-name'}>{motion.name}</span>
        <StatusChip status={motion.status} />
        {children}
      </span>
    </div>
  )
}
