import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useStudio } from '@/app/StudioProvider'
import { deleteMotion, removeMotionFromProject } from '@/lib/motions'
import type { Motion } from '@/types'
import { AddToProjectDialog } from './AddToProjectDialog'
import { ConfirmDeleteDialog } from './ConfirmDeleteDialog'
import { MoreIcon } from './Icons'
import { Modal } from './Modal'
import { RenameMotionDialog } from './RenameMotionDialog'
import { useOutsideClick } from './outsidePress'

type Dialog = 'rename' | 'add' | 'delete' | { error: string } | null

/**
 * A motion's "…" menu, on its card and on its row in the list view: Open, Rename, Add to project,
 * Remove from project (only when a project is picked, `projectId`) and Delete.
 * `onGone` runs once the motion has left the list being shown (deleted, or taken out of this project),
 * so the page can move focus somewhere that still exists.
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
          <div className="mactions__list" role="menu">
            <button type="button" role="menuitem" onClick={() => pick(() => navigate(`/motions/${motion.id}`))}>
              Open
            </button>
            <button type="button" role="menuitem" onClick={() => pick(() => setDialog('rename'))}>
              Rename
            </button>
            <button type="button" role="menuitem" onClick={() => pick(() => setDialog('add'))}>
              Add to project
            </button>
            {inProject && (
              <button type="button" role="menuitem" onClick={() => pick(() => void removeFromProject())}>
                Remove from project
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="mactions__danger"
              onClick={() => pick(() => setDialog('delete'))}
            >
              Delete
            </button>
          </div>
        )}
      </div>

      {dialog === 'rename' && <RenameMotionDialog motion={motion} onClose={() => setDialog(null)} />}
      {dialog === 'add' && <AddToProjectDialog motion={motion} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && (
        <ConfirmDeleteDialog
          title={`Delete the motion "${motion.name}"?`}
          confirmLabel="Delete motion"
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await deleteMotion(motion.id)
            await refreshMotions()
            setDialog(null)
            onGone?.()
          }}
        >
          <p>
            The motion and all its renders go. Its recordings stay in the Library. This can't be undone.
          </p>
        </ConfirmDeleteDialog>
      )}
      {dialog !== null && typeof dialog === 'object' && (
        <Modal title={`Couldn't remove it from ${projectName}`} onClose={() => setDialog(null)}>
          <p role="alert" style={{ color: 'var(--ink-2)', fontSize: 14 }}>
            {dialog.error}
          </p>
          <div className="modal__actions">
            <button type="button" className="btn btn--ghost" onClick={() => setDialog(null)} autoFocus>
              Close
            </button>
          </div>
        </Modal>
      )}
    </>
  )
}
