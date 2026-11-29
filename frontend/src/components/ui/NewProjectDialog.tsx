import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { useStudio } from '@/app/StudioProvider'
import type { Project } from '@/types'
import { Modal } from './Modal'

/** The longest description the server keeps (projects/models.py) */
const DESCRIPTION_MAX = 200

/**
 * Makes a project, or with `project` changes that one's name and short description. The description
 * replaces the old category (Gianni, 2026-11-29: "chop the category ... include a short description box").
 */
export function NewProjectDialog({ project, onClose }: { project?: Project; onClose: () => void }) {
  const { createProject, updateProject } = useStudio()
  const navigate = useNavigate()
  const [name, setName] = useState(project?.name ?? '')
  const [description, setDescription] = useState(project?.description ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (!name.trim()) return
    setSaving(true)
    setError(null)
    try {
      const input = { name: name.trim(), description: description.trim() }
      // nothing changed: close without saving, so the project is not marked as just updated (scan 2, F5)
      if (project && input.name === project.name && input.description === project.description) {
        onClose()
        return
      }
      if (project) {
        await updateProject(project.id, input)
        onClose()
      } else {
        const made = await createProject(input)
        onClose()
        navigate(`/projects/${made.id}`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : project ? 'Could not save the project.' : 'Could not create the project.')
      setSaving(false)
    }
  }

  return (
    <Modal
      title={project ? 'Edit project' : 'New project'}
      subtitle="A project groups the motions of one athlete, exercise or training block."
      onClose={onClose}
    >
      <form onSubmit={onSubmit}>
        <label className="field">
          <span className="field__label">Project name</span>
          <input
            className="input"
            value={name}
            autoFocus
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Sprint Cycle"
          />
        </label>

        {/* the hint and its counter are outside the label, so the field's name stays "Description (optional)"
            and the hint is read once, as its description (scan 2 check, flag B) */}
        <div className="field" style={{ marginTop: 18 }}>
          <label className="field__label" htmlFor="project-desc">
            Description (optional)
          </label>
          <span className="field__hint" id="project-desc-hint">
            One line about the project. {DESCRIPTION_MAX - description.length} characters left.
          </span>
          <textarea
            id="project-desc"
            className="input"
            rows={2}
            value={description}
            maxLength={DESCRIPTION_MAX}
            aria-describedby="project-desc-hint"
            onChange={(e) => setDescription(e.target.value)}
            placeholder="e.g. Three-iPhone takes for the competition demo"
          />
        </div>

        {error && (
          <p role="alert" style={{ color: 'var(--pink)', fontSize: 14, marginTop: 14 }}>
            {error}
          </p>
        )}

        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={!name.trim() || saving}>
            {saving ? (project ? 'Saving…' : 'Creating…') : project ? 'Save project' : 'Create project'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
