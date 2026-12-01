import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { useStudio } from '@/app/StudioProvider'
import type { Motion } from '@/types'
import { RunnerIcon } from './Icons'
import { Modal } from './Modal'

/**
 * A motion can go into a project or into none. Opened from a project (projectId given), the motion goes
 * into that project; otherwise the user may pick one or leave it out. With onCreated (the Recordings page's
 * motion folders), the caller decides where to go next instead of the motion's page.
 */
export function NewMotionDialog({
  projectId,
  onClose,
  onCreated,
}: {
  projectId?: string
  onClose: () => void
  onCreated?: (motion: Motion) => void
}) {
  const { createMotion, projects } = useStudio()
  const navigate = useNavigate()
  const [name, setName] = useState('')
  const [chosen, setChosen] = useState(projectId ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (!name.trim()) return
    setSaving(true)
    setError(null)
    try {
      const motion = await createMotion({ name: name.trim(), projectId: chosen || null })
      onClose()
      if (onCreated) onCreated(motion)
      else navigate(`/motions/${motion.id}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the motion.')
      setSaving(false)
    }
  }

  return (
    <Modal
      title="New motion"
      subtitle="One skeleton, built from two to four recordings of the same performance."
      icon={<RunnerIcon size={20} />}
      onClose={onClose}
    >
      <form onSubmit={onSubmit}>
        <label className="field">
          <span className="field__label">Motion name</span>
          <input
            className="input"
            value={name}
            autoFocus
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
            placeholder="Untitled motion"
          />
        </label>

        {!projectId && (
          <label className="field" style={{ marginTop: 16 }}>
            <span className="field__label">Project</span>
            <select className="select" value={chosen} onChange={(e) => setChosen(e.target.value)}>
              <option value="">No project</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}

        {error && (
          <p role="alert" className="pop__error">
            {error}
          </p>
        )}

        <div className="pop__foot">
          <p className="pop__note">You can assign or move this motion later.</p>
          <div className="pop__btns">
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={!name.trim() || saving}>
              {saving ? 'Creating…' : 'Create motion'}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  )
}
