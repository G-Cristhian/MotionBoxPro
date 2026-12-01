import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useStudio } from '@/app/StudioProvider'
import { deleteMotion, removeMotionFromProject } from '@/lib/motions'
import type { Motion } from '@/types'
import { AddToProjectDialog } from './AddToProjectDialog'
import { ConfirmDeleteDialog } from './ConfirmDeleteDialog'
import { AlertIcon, ArrowRightIcon, FolderIcon, InfoIcon, LayersIcon, MoreIcon, OpenIcon, PencilIcon, TrashIcon } from './Icons'
import { Modal } from './Modal'
import { MotionIdentity } from './MotionIdentity'
import { MotionInfoDialog } from './MotionInfoDialog'
import { RenameMotionDialog } from './RenameMotionDialog'
import { useOutsideClick } from './outsidePress'
import { motionPath } from '@/features/motions/crumbs'

type Dialog = 'info' | 'rename' | 'add' | 'delete' | { error: string } | null

/**
 * A motion's "…" menu, on its card and on its row in the list view: Open, Motion information, Rename, Add to project,
 * Remove from project (only when a project is picked, `projectId`) and Delete.
 * `onGone` runs once the motion has left the list being shown (deleted, or taken out of this project),
 * so the page can move focus somewhere that still exists.
 * Items that open a dialog asking for more (information, a name, projects) end in "…" (the team's style guide);
 * Delete does not, since its confirmation asks nothing more (Apple's rule for the ellipsis).
 */
export function MotionActions({
  motion,
  projectId,
  onGone,
}: {
  motion: Motion
  projectId?: string
  onGone?: () => void
}) {
  const { projects, refreshMotions } = useStudio()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [busy, setBusy] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)

  // a whole click anywhere else (pressed and released outside) closes the menu (outsidePress.ts)
  useOutsideClick([menuRef], () => setOpen(false), open, buttonRef)

  const inProject = projectId ? motion.projects.some((p) => p.id === projectId) : false
  const projectName = projects.find((p) => p.id === projectId)?.name ?? 'this project'

  // the menu item goes away with the menu, so the Actions button is what a dialog returns focus to
  function pick(action: () => void) {
    setOpen(false)
    buttonRef.current?.focus()
    action()
  }

  async function removeFromProject() {
    if (!projectId) return
    setBusy(true)
    try {
      await removeMotionFromProject(motion.id, projectId)
      await refreshMotions()
      onGone?.()
    } catch (err) {
      setDialog({ error: err instanceof Error ? err.message : 'Could not take the motion out of the project.' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div
        className="mactions"
        ref={menuRef}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && open) {
            e.stopPropagation()
            setOpen(false)
            buttonRef.current?.focus()
          }
        }}
      >
        <button
          type="button"
          ref={buttonRef}
          className="mactions__btn"
          aria-label={`Actions for ${motion.name}`}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={busy}
          onClick={() => setOpen((o) => !o)}
        >
          <MoreIcon />
        </button>
        {open && (
          <div className="mactions__list pop-menu" role="menu" aria-label={`Actions for ${motion.name}`}>
            <div className="pop-menu__head">
              <MotionIdentity motion={motion} small />
            </div>
            <div className="pop-menu__sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="pop-menu__item mactions__primary"
              onClick={() => pick(() => navigate(motionPath(motion.id, projectId)))}
            >
              <OpenIcon />
              <span className="pop-menu__label">Open motion</span>
              <ArrowRightIcon size={16} />
            </button>
            <button type="button" role="menuitem" className="pop-menu__item" onClick={() => pick(() => setDialog('info'))}>
              <InfoIcon size={18} />
              <span className="pop-menu__label">Motion information…</span>
            </button>
            <button type="button" role="menuitem" className="pop-menu__item" onClick={() => pick(() => setDialog('rename'))}>
              <PencilIcon />
              <span className="pop-menu__label">Rename…</span>
            </button>
            <button type="button" role="menuitem" className="pop-menu__item" onClick={() => pick(() => setDialog('add'))}>
              <LayersIcon />
              <span className="pop-menu__label">Add to project…</span>
            </button>
            {inProject && (
              <button
                type="button"
                role="menuitem"
                className="pop-menu__item"
                onClick={() => pick(() => void removeFromProject())}
              >
                <FolderIcon size={18} />
                <span className="pop-menu__label">Remove from project</span>
              </button>
            )}
            <div className="pop-menu__sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="pop-menu__item pop-menu__danger"
              onClick={() => pick(() => setDialog('delete'))}
            >
              <TrashIcon />
              <span className="pop-menu__label">Delete motion</span>
            </button>
          </div>
        )}
      </div>

      {dialog === 'info' && (
        <MotionInfoDialog motion={motion} onClose={() => setDialog(null)} onEdit={() => setDialog('rename')} />
      )}
      {dialog === 'rename' && <RenameMotionDialog motion={motion} onClose={() => setDialog(null)} />}
      {dialog === 'add' && <AddToProjectDialog motion={motion} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && (
        <ConfirmDeleteDialog
          title="Delete motion"
          confirmLabel="Delete motion"
          preview={<MotionIdentity motion={motion} />}
          irreversible
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await deleteMotion(motion.id)
            await refreshMotions()
            setDialog(null)
            onGone?.()
          }}
        >
          <p>
            The motion and all its renders go. Its recordings stay in Recordings.
          </p>
        </ConfirmDeleteDialog>
      )}
      {dialog !== null && typeof dialog === 'object' && (
        <Modal title={`Couldn't remove it from ${projectName}`} icon={<AlertIcon size={20} />} tone="danger" onClose={() => setDialog(null)}>
          <p role="alert" style={{ color: 'var(--ink-2)', fontSize: 14 }}>
            {dialog.error}
          </p>
          <div className="pop__foot">
            <div className="pop__btns">
              <button type="button" className="btn btn--ghost" onClick={() => setDialog(null)} autoFocus>
                Close
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  )
}
