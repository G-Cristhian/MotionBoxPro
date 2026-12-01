import { useState, type FormEvent } from 'react'
import { useStudio } from '@/app/StudioProvider'
import { moveMotionRecordings, setMotionRecordings } from '@/lib/motions'
import type { Motion, Recording } from '@/types'
import { CheckIcon, RunnerIcon, SearchIcon } from './Icons'
import { Modal } from './Modal'
import { NewMotionDialog } from './NewMotionDialog'

/** A motion renders from up to four cameras (motions/serializers.py MAX_CAMERAS) */
const MAX = 4

/**
 * Puts one or more recordings into one motion, laid out as Add to project (AddToProjectDialog.tsx). A recording is a
 * camera of one motion only (the server refuses a second), so a recording that is in another motion is moved: taken
 * out of that motion and added here in one transaction for the whole selection. A recording whose motion has
 * renders can't move (the server locks a rendered motion's recordings). A motion is not offered when it already
 * has every one of the recordings, has renders, or has no room for them all. "Create a new motion" makes one and
 * comes back here with it picked.
 *
 * `all` is every recording the page knows, used to work out which videos each motion has now: the set a motion
 * is given replaces the old one, so it must list the videos already in it.
 */
export function AddToMotionDialog({
  adding,
  all,
  onClose,
  onDone,
}: {
  adding: Recording[]
  all: Recording[]
  onClose: () => void
  /** after a save that changed something, so the page can load the recordings again */
  onDone: () => void
}) {
  const { motions, refreshMotions } = useStudio()
  const [target, setTarget] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [creating, setCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // a motion made from here: not in the studio's list until it reloads, and empty
  const [made, setMade] = useState<Motion[]>([])

  const everyMotion = [...made.filter((m) => !motions.some((x) => x.id === m.id)), ...motions]
  const byId = new Map(everyMotion.map((m) => [m.id, m]))
  const videosIn = (motionId: string) => all.filter((r) => r.motions.some((m) => m.id === motionId)).map((r) => r.id)
  const locked = (motionId: string) => (byId.get(motionId)?.status ?? 'draft') !== 'draft'
  const addingIds = adding.map((r) => r.id)
  const moving = adding.some((r) => r.motions.length > 0)

  /** Why a motion can't take these recordings, or null when it can. */
  function blocked(motion: Motion): string | null {
    const current = videosIn(motion.id)
    const missing = addingIds.filter((id) => !current.includes(id))
    if (missing.length === 0) return 'Already in'
    if (locked(motion.id)) return 'Has renders, locked'
    if (current.length + missing.length > MAX) return `Full (${current.length} of ${MAX})`

    return null
  }

  // with a motion picked: which recordings leave another motion, and which can't because that motion is locked
  const leaving = target
    ? adding.flatMap((r) => r.motions.filter((m) => m.id !== target).map((m) => ({ recording: r, from: m })))
    : []
  const stuck = leaving.filter((l) => locked(l.from.id))
  const text = search.trim().toLowerCase()
  const shown = text ? everyMotion.filter((m) => m.name.toLowerCase().includes(text)) : everyMotion
  const chosen = target ? byId.get(target) : undefined
  const canSave = chosen !== undefined && blocked(chosen) === null && stuck.length === 0 && adding.length <= MAX

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (!chosen || !canSave) return
    setSaving(true)
    setError(null)
    try {
      if (leaving.length > 0) {
        await moveMotionRecordings(chosen.id, adding.map((recording) => ({
          recording: recording.id,
          source: recording.motions.find((motion) => motion.id !== chosen.id)?.id ?? null,
        })))
      } else {
        const current = videosIn(chosen.id)
        await setMotionRecordings(chosen.id, [...current, ...addingIds.filter((id) => !current.includes(id))])
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not put the recordings in this motion.')
      setSaving(false)
      await refreshMotions()
      onDone()
      return
    }
    await refreshMotions()
    onDone()
    onClose()
  }

  // one dialog at a time: the new-motion form takes this one's place, then hands back with the motion picked
  if (creating) {
    return (
      <NewMotionDialog
        onClose={() => setCreating(false)}
        onCreated={(motion) => {
          setMade((list) => [motion, ...list])
          setTarget(motion.id)
          setSearch('')
          setCreating(false)
        }}
      />
    )
  }

  const verb = moving ? 'Move' : 'Add'
  const subtitle = adding.length === 1 ? adding[0].name : `${adding.length} recordings`

  return (
    <Modal title={`${verb} to motion`} subtitle={subtitle} icon={<RunnerIcon size={20} />} onClose={onClose}>
      <form onSubmit={onSubmit}>
        <p style={{ color: 'var(--muted)', fontSize: 14, margin: '0 0 12px' }}>
          A recording can be in one motion only{moving ? '; one that is in another motion moves here.' : '.'}
        </p>
        {adding.length > MAX && (
          <p role="alert" className="pop__error">
            A motion takes up to {MAX} videos. Select {MAX} or fewer.
          </p>
        )}
        {everyMotion.length === 0 ? (
          <p style={{ color: 'var(--muted)', fontSize: 14, margin: 0 }}>You have no motions yet. Create one first.</p>
        ) : (
          <>
            <label className="pop__search">
              <SearchIcon size={17} />
              <input
                className="input"
                type="search"
                placeholder="Search motions"
                aria-label="Search motions"
                value={search}
                autoFocus
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
            {shown.length === 0 ? (
              <p style={{ color: 'var(--muted)', fontSize: 14, margin: '4px 2px' }}>No motion matches “{search.trim()}”.</p>
            ) : (
              <ul className="pop__choices" aria-label="Motions" role="radiogroup">
                {shown.map((m) => {
                  const reason = blocked(m)
                  const n = videosIn(m.id).length

                  return (
                    <li key={m.id}>
                      <label className="pop__choice">
                        <input
                          type="radio"
                          name="motion"
                          checked={target === m.id}
                          disabled={reason !== null || saving}
                          onChange={() => setTarget(m.id)}
                        />
                        <span className="pop__tick" aria-hidden="true">
                          <CheckIcon size={13} />
                        </span>
                        <span className="pop__choice-name">{m.name}</span>
                        <span className="pop__choice-meta">{reason ?? `${n} of ${MAX} videos`}</span>
                      </label>
                    </li>
                  )
                })}
              </ul>
            )}
          </>
        )}

        {stuck.length > 0 ? (
          <p role="alert" className="pop__error">
            {stuck.map((l) => `“${l.recording.name}” is in “${l.from.name}”, which has renders`).join('; ')}, so it can't
            move. Delete that motion's renders first, or leave it out.
          </p>
        ) : (
          leaving.length > 0 && (
            <p className="pop__note" role="status" style={{ marginTop: 12 }}>
              {leaving.map((l) => `“${l.recording.name}” leaves “${l.from.name}”`).join('; ')}.
            </p>
          )
        )}

        {error && (
          <p role="alert" className="pop__error">
            {error}
          </p>
        )}

        <div className="pop__foot">
          <button type="button" className="pop__link" onClick={() => setCreating(true)} disabled={saving}>
            Create a new motion
          </button>
          <div className="pop__btns">
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              {everyMotion.length === 0 ? 'Close' : 'Cancel'}
            </button>
            {everyMotion.length > 0 && (
              <button type="submit" className="btn btn--primary" disabled={!canSave || saving}>
                {saving ? `${verb === 'Move' ? 'Moving' : 'Adding'}…` : `${verb} to motion`}
              </button>
            )}
          </div>
        </div>
      </form>
    </Modal>
  )
}
