import { useState, type ReactNode } from 'react'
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
  onConfirm,
  onClose,
}: {
  title: string
  /** what goes with it, in plain words */
  children: ReactNode
  confirmLabel?: string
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
    <Modal title={title} onClose={busy ? () => {} : onClose}>
      <div style={{ color: 'var(--ink-2)', fontSize: 14, lineHeight: 1.5 }}>{children}</div>
      {error && (
        <p role="alert" style={{ color: 'var(--pink-strong)', fontSize: 14, marginTop: 14 }}>
          {error}
        </p>
      )}
      <div className="modal__actions">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy} autoFocus>
          Cancel
        </button>
        <button type="button" className="btn btn--pink" onClick={() => void confirm()} disabled={busy}>
          {busy ? 'Deleting…' : confirmLabel}
        </button>
      </div>
    </Modal>
  )
}
