import { useRef, useState } from 'react'
import { MoreVerticalIcon, TrashIcon } from '@/components/ui/Icons'
import { useOutsideClick } from '@/components/ui/outsidePress'
import '@/components/ui/cards.css'
import '@/components/ui/popout.css'

/**
 * The motion page's "⋮" menu (tab mock-ups, 2026-11-30): Delete version and Delete motion, which used to sit in the
 * header and at the bottom of the left column. Same look and behaviour as a motion card's menu (MotionActions): a
 * whole click outside or Escape closes it. (The run log is a card on the page, not in here.)
 */
export function MotionPageMenu({
  versionNumber,
  canDeleteVersion,
  onDeleteVersion,
  deleteMotionBlocked,
  onDeleteMotion,
}: {
  /** the version shown; null when the motion has none */
  versionNumber: number | null
  /** the shown version can be deleted (it is not waiting or running) */
  canDeleteVersion: boolean
  onDeleteVersion: () => void
  /** why the motion can't be deleted now, or null when it can */
  deleteMotionBlocked: string | null
  onDeleteMotion: () => void
}) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useOutsideClick([wrap], () => setOpen(false), open, button)

  // the item goes away with the menu, so focus goes back to the button before the action runs
  const pick = (action: () => void) => {
    setOpen(false)
    button.current?.focus()
    action()
  }

  return (
    <div
      className="mactions"
      ref={wrap}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation()
          setOpen(false)
          button.current?.focus()
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className="ws__iconbtn"
        aria-label="More actions for this motion"
        title="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <MoreVerticalIcon />
      </button>
      {open && (
        <div className="mactions__list pop-menu" role="menu" aria-label="More actions for this motion">
          {versionNumber !== null && canDeleteVersion && (
            <>
              <button
                type="button"
                role="menuitem"
                className="pop-menu__item pop-menu__danger"
                onClick={() => pick(onDeleteVersion)}
              >
                <TrashIcon />
                <span className="pop-menu__label">Delete version {versionNumber}</span>
              </button>
              <div className="pop-menu__sep" role="separator" />
            </>
          )}
          <button
            type="button"
            role="menuitem"
            className="pop-menu__item pop-menu__danger"
            aria-disabled={deleteMotionBlocked !== null}
            aria-describedby={deleteMotionBlocked ? 'motion-delete-blocked' : undefined}
            onClick={() => {
              if (!deleteMotionBlocked) pick(onDeleteMotion)
            }}
          >
            <TrashIcon />
            <span className="pop-menu__label">Delete motion</span>
          </button>
          {deleteMotionBlocked && (
            <p id="motion-delete-blocked" className="pop-menu__caption">
              {deleteMotionBlocked}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
