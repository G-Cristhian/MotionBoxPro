import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { setMotionRecordings } from '@/lib/motions'
import { deleteRecording } from '@/lib/recordings'
import type { Motion, Recording } from '@/types'
import { AddToMotionDialog } from './AddToMotionDialog'
import { ConfirmDeleteDialog } from './ConfirmDeleteDialog'
import { AlertIcon, ArrowRightIcon, FolderIcon, MoreIcon, OpenIcon, RunnerIcon, TrashIcon } from './Icons'
import { Modal } from './Modal'
import { useOutsideClick } from './outsidePress'

type Dialog = 'add' | 'delete' | { error: string } | null

/**
 * A recording's "…" menu on the Recordings page, on its card and its list row, as MotionActions is for a motion:
 * Open recording, Add to motion, Remove from motion (only in an open motion folder that has no renders, `folder`)
 * and Delete recording. `all` is every recording the page shows, for Add to motion; `onChanged` runs after any
 * change, so the page loads the recordings again.
 */
export function RecordingActions({
  recording,
  all,
  folder,
  onChanged,
}: {
  recording: Recording
  all: Recording[]
  folder?: Motion
  onChanged: () => void
}) {
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [busy, setBusy] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)

  useOutsideClick([menuRef], () => setOpen(false), open, buttonRef)

  const canRemove = folder !== undefined && folder.status === 'draft' && recording.motions.some((m) => m.id === folder.id)

  // the menu item goes away with the menu, so the Actions button is what a dialog returns focus to
  function pick(action: () => void) {
    setOpen(false)
    buttonRef.current?.focus()
    action()
  }

  async function removeFromFolder() {
    if (!folder) return
    setBusy(true)
    try {
      const keep = all.filter((r) => r.id !== recording.id && r.motions.some((m) => m.id === folder.id)).map((r) => r.id)
      await setMotionRecordings(folder.id, keep)
      onChanged()
    } catch (err) {
      setDialog({ error: err instanceof Error ? err.message : 'Could not take the recording out of the motion.' })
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
          aria-label={`Actions for ${recording.name}`}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={busy}
          onClick={() => setOpen((o) => !o)}
        >
          <MoreIcon />
        </button>
        {open && (
          <div className="mactions__list pop-menu" role="menu" aria-label={`Actions for ${recording.name}`}>
            <button
              type="button"
              role="menuitem"
              className="pop-menu__item mactions__primary"
              onClick={() => pick(() => navigate(`/recordings/${recording.id}`))}
            >
              <OpenIcon />
              <span className="pop-menu__label">Open recording</span>
              <ArrowRightIcon size={16} />
            </button>
            <button type="button" role="menuitem" className="pop-menu__item" onClick={() => pick(() => setDialog('add'))}>
              <RunnerIcon />
              <span className="pop-menu__label">{recording.motions.length > 0 ? 'Move to motion…' : 'Add to motion…'}</span>
            </button>
            {canRemove && (
              <button type="button" role="menuitem" className="pop-menu__item" onClick={() => pick(() => void removeFromFolder())}>
                <FolderIcon size={18} />
                <span className="pop-menu__label">Remove from {folder?.name}</span>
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
              <span className="pop-menu__label">Delete recording</span>
            </button>
          </div>
        )}
      </div>

      {dialog === 'add' && (
        <AddToMotionDialog adding={[recording]} all={all} onClose={() => setDialog(null)} onDone={onChanged} />
      )}
      {dialog === 'delete' && (
        <ConfirmDeleteDialog
          title="Delete recording"
          confirmLabel="Delete recording"
          irreversible
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await deleteRecording(recording.id)
            setDialog(null)
            onChanged()
          }}
        >
          <p>
            “{recording.name}” and its video go, and it leaves the motions that use it. A recording that a rendered
            motion uses is kept; delete that motion's versions first.
          </p>
        </ConfirmDeleteDialog>
      )}
      {dialog !== null && typeof dialog === 'object' && (
        <Modal title={`Couldn't remove it from ${folder?.name ?? 'the motion'}`} icon={<AlertIcon size={20} />} tone="danger" onClose={() => setDialog(null)}>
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
