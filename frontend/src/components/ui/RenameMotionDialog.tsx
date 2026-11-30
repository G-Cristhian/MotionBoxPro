import { useState, type FormEvent } from 'react'
import { useStudio } from '@/app/StudioProvider'
import { renameMotion } from '@/lib/motions'
import type { Motion } from '@/types'
import { PencilIcon } from './Icons'
import { Modal } from './Modal'

/** The longest name the server keeps (motions/models.py) */
const NAME_MAX = 100

/** Gives a motion a new name, from its card's "…" menu. */
export function RenameMotionDialog({ motion, onClose }: { motion: Motion; onClose: () => void }) {
  const { refreshMotions } = useStudio()
  const [name, setName] = useState(motion.name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    const wanted = name.trim()
    if (!wanted) return
    // nothing changed: close without saving, so the motion is not marked as just updated
    if (wanted === motion.name) {
      onClose()
      return
    }
    setSaving(true)
    setError(null)
    try {
      await renameMotion(motion.id, wanted)
      await refreshMotions()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not rename the motion.')
      setSaving(false)
    }
  }

  return (
    <Modal
      title="Rename motion"
      subtitle="Choose a clear name for this motion."
      icon={<PencilIcon size={20} />}
      onClose={saving ? () => {} : onClose}
    >
      <form onSubmit={onSubmit}>
        <label className="field">
          <span className="field__label">Motion name</span>
          <input
            className="input"
            value={name}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            maxLength={NAME_MAX}
            aria-describedby="rename-motion-count"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <p className="pop__count" id="rename-motion-count">
          {NAME_MAX - name.length} characters remaining
        </p>

        {error && (
          <p role="alert" className="pop__error">
            {error}
          </p>
        )}

        <div className="pop__foot">
          <div className="pop__btns">
            <button type="button" className="btn btn--ghost" onClick={onClose} disabled={saving}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={!name.trim() || saving}>
              {saving ? 'Saving…' : 'Save name'}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  )
}
