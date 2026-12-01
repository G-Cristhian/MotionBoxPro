import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { useStudio } from '@/app/StudioProvider'
import { CameraIcon, CheckIcon, PlusIcon } from '@/components/ui/Icons'
import { Modal } from '@/components/ui/Modal'
import { setMotionRecordings } from '@/lib/motions'
import { fetchPlan, uploadProblem } from '@/lib/plans'
import { listRecordings, recordingThumbnailUrl, uploadRecording } from '@/lib/recordings'
import type { Recording } from '@/types'
import './AddRecordingDialog.css'

// a motion uses two to four cameras (the server checks the same limits)
const MIN = 2
const MAX = 4

/** A recording's preview image, or a film frame when it has none or the image fails to load. */
function Preview({ recording }: { recording: Recording }) {
  const [broken, setBroken] = useState(false)

  if (!recording.hasThumbnail || broken) return <span className="rcard__play" aria-hidden="true" />

  return (
    <img
      className="rcard__image"
      src={recordingThumbnailUrl(recording.id)}
      crossOrigin="use-credentials"
      loading="lazy"
      alt=""
      onError={() => setBroken(true)}
    />
  )
}

/**
 * Chooses which of the user's recordings the motion uses: tap a preview to select or unselect it.
 * Two to four must be selected to save. Saving sets the motion's recordings as a whole; the parent reloads.
 * "Upload a video" adds a new recording without going to the Recordings page; it arrives selected while
 * there is room (Gianni, 2026-11-29: "I should be able to upload recordings from the motions button").
 */
export function AddRecordingDialog({
  motionId,
  inMotion,
  onSaved,
  onClose,
}: {
  motionId: string
  /** The recordings (by uuid) the motion uses now; they start selected */
  inMotion: string[]
  onSaved: () => void
  onClose: () => void
}) {
  const [recordings, setRecordings] = useState<Recording[] | null>(null)
  const [chosen, setChosen] = useState<string[]>(inMotion)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [uploading, setUploading] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const { refreshRecordings } = useStudio()

  // the same checks and upload as the Recordings page (RecordingsPage.tsx)
  async function onFileChosen(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = '' // so choosing the same file again still fires onChange
    if (!file) return
    setUploading(file.name)
    setError(null)
    try {
      const problem = uploadProblem(file, await fetchPlan())
      if (problem) {
        setError(problem)
        return
      }
      const uploaded = await uploadRecording(file)
      // merged by id, so a list that arrives later cannot drop it (scan 3, B-F10)
      setRecordings((list) => [uploaded, ...(list ?? []).filter((r) => r.id !== uploaded.id)])
      setChosen((list) => (list.length >= MAX ? list : [...list, uploaded.id]))
      // the Recordings page and cards read the app's cached list
      void refreshRecordings()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed. Try again.')
    } finally {
      setUploading(null)
    }
  }

  useEffect(() => {
    listRecordings()
      .then((list) =>
        // keep any clip uploaded while the list was on its way
        setRecordings((now) => [...(now ?? []).filter((r) => !list.some((l) => l.id === r.id)), ...list]),
      )
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not load your recordings.'))
  }, [])

  const count = chosen.length
  const full = count >= MAX
  const valid = count >= MIN && count <= MAX

  function toggle(id: string) {
    setChosen((list) => {
      if (list.includes(id)) return list.filter((x) => x !== id)

      return list.length >= MAX ? list : [...list, id]
    })
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (!valid) return
    setSaving(true)
    setError(null)
    try {
      await setMotionRecordings(motionId, chosen)
      onSaved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the recordings.')
      setSaving(false)
    }
  }

  return (
    <Modal
      title="Recordings in this motion"
      subtitle={`Select the cameras of this motion: at least ${MIN}, at most ${MAX}.`}
      // while a video uploads the dialog stays: closing or saving then would leave the clip out and hide a
      // refusal (scan 3, B-F1)
      onClose={uploading ? () => {} : onClose}
      closeDisabled={uploading !== null}
      icon={<CameraIcon size={20} />}
      wide
    >
      <form onSubmit={onSubmit}>
        <div className="pick-upload">
          <input ref={fileInput} type="file" accept="video/*" hidden onChange={(e) => void onFileChosen(e)} />
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            // the list must have loaded first, so the new clip joins it rather than replacing it (scan 3, B-F10)
            disabled={uploading !== null || saving || recordings === null}
            onClick={() => fileInput.current?.click()}
          >
            <PlusIcon />
            {uploading ? 'Uploading…' : 'Upload a video'}
          </button>
          <span className="pick-upload__status" role="status">
            {uploading ? `Uploading ${uploading}. It is added here when it finishes.` : ''}
          </span>
        </div>

        {recordings === null && !error && <p style={{ color: 'var(--muted)' }}>Loading your recordings…</p>}

        {recordings !== null && recordings.length === 0 && !uploading && (
          <p style={{ color: 'var(--muted)', fontSize: 14 }}>
            You have no recordings yet. Upload one with the button above.
          </p>
        )}

        {recordings !== null && recordings.length > 0 && (
          <div className="pick-grid">
            {recordings.map((r) => {
              const on = chosen.includes(r.id)
              // a recording is a camera of one motion only (the server refuses a second); move it from Recordings
              const elsewhere = on ? undefined : r.motions.find((m) => m.id !== motionId)

              return (
                <button
                  key={r.id}
                  type="button"
                  className={on ? 'pick pick--on' : 'pick'}
                  aria-pressed={on}
                  disabled={saving || (!on && full) || elsewhere !== undefined}
                  title={elsewhere ? `In "${elsewhere.name}". Move it from the Recordings page.` : undefined}
                  onClick={() => toggle(r.id)}
                >
                  <span className="rcard__frame pick__frame">
                    <Preview recording={r} />
                    {on && (
                      <span className="pick__check">
                        <CheckIcon size={14} />
                      </span>
                    )}
                    <span className="rcard__time">{r.duration}</span>
                  </span>
                  <span className="pick__name">{r.name}</span>
                  {elsewhere && (
                    <span style={{ display: 'block', color: 'var(--muted)', fontSize: 13 }}>In {elsewhere.name}</span>
                  )}
                </button>
              )
            })}
          </div>
        )}

        <p className="pick-hint">
          {count} of {MAX} selected
          {count < MIN ? ` · choose at least ${MIN}` : full ? ' · that is the maximum' : ''}
        </p>

        {error && (
          <p role="alert" className="pop__error">
            {error}
          </p>
        )}

        <div className="pop__foot">
          <div className="pop__btns">
            <button type="button" className="btn btn--ghost" onClick={onClose} disabled={uploading !== null}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={!valid || saving || uploading !== null}>
              {saving ? 'Adding…' : 'Add recordings'}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  )
}
