import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { MOTION_STATUS_LABEL, motionStatusLabel } from '@/lib/motions'
import type { Motion } from '@/types'
import { AddToProjectDialog } from './AddToProjectDialog'
import { AlertIcon, CheckIcon, MoreIcon } from './Icons'
import { StickFigure } from './StickFigure'
import { useOutsideClick } from '@/components/ui/outsidePress'
import { motionPath } from '@/features/motions/crumbs'
import './cards.css'

/** The motion's status as a chip on the stage: the word, plus an icon for done and failed. */
function StatusChip({ status }: { status: string }) {
  // unknown statuses get the plain draft look, so the chip never depends on a style that does not exist
  const tone = status in MOTION_STATUS_LABEL ? status : 'other'

  return (
    <span className={`mcard__status mcard__status--${tone}`}>
      {status === 'done' && <CheckIcon size={13} />}
      {status === 'failed' && <AlertIcon size={13} />}
      {(status === 'queued' || status === 'running') && <span className="mcard__status-dot" aria-hidden="true" />}
      <span className="sr-only">Status: </span>
      {motionStatusLabel(status)}
    </span>
  )
}

/** `fromProject`: the project being shown, so the motion page's breadcrumb leads back to it (issue #260). */
export function MotionCard({ motion, fromProject }: { motion: Motion; fromProject?: string }) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)

  // a whole click anywhere else (pressed and released outside) closes the menu (outsidePress.ts)
  useOutsideClick([menuRef], () => setMenuOpen(false), menuOpen, menuButtonRef)

  return (
    <div className="mcard-wrap">
      <Link className="mcard" to={motionPath(motion.id, fromProject)}>
        <div className="mcard__stage">
          <StatusChip status={motion.status} />
          <StickFigure pose={motion.pose} color={`var(--${motion.accent})`} size={112} strokeWidth={6} />
          {motion.duration && <span className="mcard__time">{motion.duration}</span>}
        </div>
        <p className="mcard__name">{motion.name}</p>
      </Link>
      {/* the projects it is in, each a link (Gianni, 2026-11-29: "We can access the motions of a project, but not the
          project of a motion"); outside the card's own link, since a link cannot hold another */}
      <p className="mcard__project">
        {motion.projects.length === 0
          ? 'No project'
          : motion.projects.map((p, i) => (
              <span key={p.id}>
                {i > 0 && ' · '}
                <Link to={`/projects/${p.id}`}>{p.name}</Link>
              </span>
            ))}
      </p>

      <div className="mcard-menu" ref={menuRef}>
        <button
          type="button"
          ref={menuButtonRef}
          className="mcard-menu__btn"
          aria-label={`Actions for ${motion.name}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <MoreIcon />
        </button>
        {menuOpen && (
          <div className="mcard-menu__list" role="menu">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false)
                // the menu item goes away with the menu, so the Actions button is what the dialog
                // returns focus to when it closes
                menuButtonRef.current?.focus()
                setAdding(true)
              }}
            >
              Add to project
            </button>
          </div>
        )}
      </div>

      {adding && <AddToProjectDialog motion={motion} onClose={() => setAdding(false)} />}
    </div>
  )
}
