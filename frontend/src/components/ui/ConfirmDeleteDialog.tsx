import { useState, type ReactNode } from 'react'
import { AlertIcon, TrashIcon } from './Icons'
import { Modal } from './Modal'

/**
 * "Delete … ?" with Cancel and Delete (SPEC-wave2.md item 1). Cancel has focus first, so Enter alone never
 * deletes. While the delete runs both buttons wait; a refusal from the server (a render still going, a
 * recording a rendered motion uses) shows in the dialog, which stays open so it can be read.
 */
export function ConfirmDeleteDialog({
  title,
  children,
  confirmLabel = 'Delete',
  preview,
  irreversible = false,
  onConfirm,
  onClose,
}: {
  title: string
  /** what goes with it, in plain words */
  children: ReactNode
  confirmLabel?: string
  /** what is being deleted, shown above the text (a motion's thumbnail and name) */
  preview?: ReactNode
  /** shows "This action cannot be undone." as a warning box; leave "can't be undone" out of the text then */
  irreversible?: boolean
  /** does the delete; throws with a readable message when it fails */
  onConfirm: () => Promise<void>
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function confirm() {
    setBusy(true)
    setError(null)
    try {
      await onConfirm()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete it. Try again.')
      setBusy(false)
    }
  }

  return (
    <Modal title={title} icon={<TrashIcon size={20} />} tone="danger" onClose={busy ? () => {} : onClose}>
      {preview && <div style={{ marginBottom: 14 }}>{preview}</div>}
      <div style={{ color: 'var(--ink-2)', fontSize: 14, lineHeight: 1.5 }}>{children}</div>
      {irreversible && (
        <p className="pop__alert">
          <AlertIcon size={18} />
          This action cannot be undone.
        </p>
      )}
      {error && (
        <p role="alert" className="pop__error">
          {error}
        </p>
      )}
      <div className="pop__foot">
        <div className="pop__btns">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy} autoFocus>
            Cancel
          </button>
          <button type="button" className="btn btn--pink" onClick={() => void confirm()} disabled={busy}>
            {busy ? 'Deleting…' : confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  )
}
