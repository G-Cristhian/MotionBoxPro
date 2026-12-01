import { useState, type FormEvent } from 'react'
import { useStudio } from '@/app/StudioProvider'
import { addMotionToProject, motionsInProject } from '@/lib/motions'
import type { Motion } from '@/types'
import { CheckIcon, LayersIcon, SearchIcon } from './Icons'
import { Modal } from './Modal'
import { NewProjectDialog } from './NewProjectDialog'

/**
 * Puts a motion into one or more of the user's projects (popout concept 06). Projects it is already in are marked,
 * not offered again. "Create a new project" makes one and comes back here with it ticked.
 */
export function AddToProjectDialog({ motion, onClose }: { motion: Motion; onClose: () => void }) {
  const { projects, motions, refreshMotions } = useStudio()
  const alreadyIn = new Set(motion.projects.map((p) => p.id))
  const [chosen, setChosen] = useState<string[]>([])
  const [search, setSearch] = useState('')
  const [creating, setCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const toAdd = projects.filter((p) => !alreadyIn.has(p.id) && chosen.includes(p.id))
  const text = search.trim().toLowerCase()
  const shown = text ? projects.filter((p) => p.name.toLowerCase().includes(text)) : projects

  function toggle(id: string) {
    setChosen((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]))
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (toAdd.length === 0) return
    setSaving(true)
    setError(null)

    const results = await Promise.allSettled(toAdd.map((p) => addMotionToProject(motion.id, p.id)))
    await refreshMotions()

    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed) {
      setError(failed.reason instanceof Error ? failed.reason.message : 'Could not add the motion to every project.')
      setSaving(false)
      return
    }
    onClose()
  }

  // one dialog at a time: the new-project form takes this one's place, then hands back with the project ticked
  if (creating) {
    return (
      <NewProjectDialog
        onClose={() => setCreating(false)}
        onCreated={(made) => {
          setChosen((list) => [...list, made.id])
          setSearch('')
          setCreating(false)
        }}
      />
    )
  }

  const count = toAdd.length

  return (
    <Modal title="Add to project" subtitle={motion.name} icon={<LayersIcon size={20} />} onClose={onClose}>
      <form onSubmit={onSubmit}>
        {projects.length === 0 ? (
          <p style={{ color: 'var(--muted)', fontSize: 14, margin: 0 }}>You have no projects yet. Create one first.</p>
        ) : (
          <>
            <label className="pop__search">
              <SearchIcon size={17} />
              <input
                className="input"
                type="search"
                placeholder="Search projects"
                aria-label="Search projects"
                value={search}
                autoFocus
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
            {shown.length === 0 ? (
              <p style={{ color: 'var(--muted)', fontSize: 14, margin: '4px 2px' }}>No project matches “{search.trim()}”.</p>
            ) : (
              <ul className="pop__choices" aria-label="Projects">
                {shown.map((p) => {
                  const already = alreadyIn.has(p.id)
                  const n = motionsInProject(motions, p.id).length

                  return (
                    <li key={p.id}>
                      <label className="pop__choice">
                        <input
                          type="checkbox"
                          checked={already || chosen.includes(p.id)}
                          disabled={already || saving}
                          onChange={() => toggle(p.id)}
                        />
                        <span className="pop__tick" aria-hidden="true">
                          <CheckIcon size={13} />
                        </span>
                        <span className="pop__choice-name">{p.name}</span>
                        <span className="pop__choice-meta">
                          {already ? 'Already in' : `${n} ${n === 1 ? 'motion' : 'motions'}`}
                        </span>
                      </label>
                    </li>
                  )
                })}
              </ul>
            )}
          </>
        )}

        {error && (
          <p role="alert" className="pop__error">
            {error}
          </p>
        )}

        <div className="pop__foot">
          <button type="button" className="pop__link" onClick={() => setCreating(true)} disabled={saving}>
            Create a new project
          </button>
          <div className="pop__btns">
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              {projects.length === 0 ? 'Close' : 'Cancel'}
            </button>
            {projects.length > 0 && (
              <button type="submit" className="btn btn--primary" disabled={count === 0 || saving}>
                {saving ? 'Adding…' : count > 1 ? `Add to ${count} projects` : 'Add to project'}
              </button>
            )}
          </div>
        </div>
      </form>
    </Modal>
  )
}
