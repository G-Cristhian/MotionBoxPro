import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { RecordingCard } from '@/components/ui/RecordingCard'
import { useStudio } from '@/app/StudioProvider'
import { ConfirmDeleteDialog } from '@/components/ui/ConfirmDeleteDialog'
import { isNotFound } from '@/lib/django'
import { deleteRecording, listRecordings, uploadRecording } from '@/lib/recordings'
import { fetchPlan, uploadProblem } from '@/lib/plans'
import { PlusIcon, SearchIcon } from '@/components/ui/Icons'
import type { Recording } from '@/types'

export function RecordingsPage() {
  const fileInput = useRef<HTMLInputElement>(null)
  // null while the list is loading; the user's own recordings after that
  const [recordings, setRecordings] = useState<Recording[] | null>(null)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { refreshRecordings } = useStudio()

  // Select mode: pick several recordings and delete them together (Gianni, 2026-11-29: "You should also be
  // able to easily delete a recording from the recordings menu by selection and deletion")
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  // what the last delete did: how many went, and each one the server refused with its reason
  const [deleteResult, setDeleteResult] = useState<{ deleted: number; refused: { id: string; name: string; why: string }[] } | null>(null)
  // the result box: always in the page (so a screen reader hears it change) and focused after a delete, since
  // the Delete button that opened the dialog is gone by then (scan 3, B-F2)
  const resultRef = useRef<HTMLDivElement>(null)
  const stopSelecting = () => {
    setSelecting(false)
    setSelected([])
  }
  const toggleSelected = (id: string) =>
    setSelected((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]))
  useEffect(() => {
    if (!selecting) return
    const onKey = (e: KeyboardEvent) => {
      // Escape leaves Select mode, unless a dialog has it or it was meant for a text box (the search clears
      // itself on Escape; scan 3, B-F4)
      if (e.key !== 'Escape' || confirmingDelete) return
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      stopSelecting()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selecting, confirmingDelete])

  /** Deletes the selected recordings one by one; a refused one (a rendered motion uses it) stays, with the reason. */
  async function deleteSelected() {
    const byId = new Map((recordings ?? []).map((r) => [r.id, r]))
    const gone: string[] = []
    const refused: { id: string; name: string; why: string }[] = []
    for (const id of selected) {
      try {
        await deleteRecording(id)
        gone.push(id)
      } catch (err) {
        // already deleted elsewhere: it is gone all the same (scan 3, B-F5)
        if (isNotFound(err)) gone.push(id)
        else refused.push({ id, name: byId.get(id)?.name || 'Untitled recording', why: err instanceof Error ? err.message : 'Could not delete it.' })
      }
    }
    setRecordings((list) => (list ?? []).filter((r) => !gone.includes(r.id)))
    setDeleteResult({ deleted: gone.length, refused })
    setConfirmingDelete(false)
    stopSelecting()
    void refreshRecordings()
    requestAnimationFrame(() => resultRef.current?.focus())
  }

  // for a search bar!
  const [searchBox, setSearchBox] = useState('') // creates the list
  const searchText = searchBox.trim()            // excludes space before and after typed text
  const recList = recordings ?? []            // if recordings null, use empty list instead
  const searchDisplay = searchText ? recList.filter((rec) =>
    rec.name.toLowerCase().includes(searchText.toLowerCase())): recList


  // A failed load stays null (not an empty list), so "No recordings yet" is never shown by mistake
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  // Try again keeps the message and its button ("Trying…") until the answer, so keyboard focus stays (issue #247)
  const [loadRetrying, setLoadRetrying] = useState(false)
  const keepLoadError = useRef(false)
  const loadFocus = useRetryFocus()

  useEffect(() => {
    if (!keepLoadError.current) setLoadError(null)
    keepLoadError.current = false
    listRecordings()
      .then((list) => {
        setRecordings(list)
        setLoadError(null)
        setLoadRetrying(false)
      })
      .catch((err: unknown) => {
        setLoadError(err instanceof Error ? err.message : 'Could not load your recordings.')
        setLoadRetrying(false)
      })
  }, [loadAttempt])

  // after a Try again pressed from the keyboard: the page's heading when it loaded, the button when it failed again
  useEffect(() => {
    if (!loadRetrying) loadFocus.settle(loadError ? null : (document.querySelector<HTMLElement>('#main h1') ?? document.getElementById('main')))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadRetrying])

  async function onFileChosen(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = '' // so choosing the same file again still fires onChange
    if (!file) return

    setUploading(true)
    setError(null)
    try {
      // Refuse here what the server would refuse, so a big file isn't sent first
      const problem = uploadProblem(file, await fetchPlan())
      if (problem) {
        setError(problem)
        return
      }
      const uploaded = await uploadRecording(file)
      setRecordings((list) => [uploaded, ...(list ?? [])])
      // other pages read the app's shared list, as after an upload from a motion (scan 3 check)
      void refreshRecordings()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed. Try again.')
    } finally {
      setUploading(false)
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Recordings</h1>
          <p className="page-sub">Single-camera videos. Two to four of them make a motion.</p>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {!selecting && (recordings?.length ?? 0) > 0 && (
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => {
              setDeleteResult(null)
              setSelecting(true)
            }}
          >
            Select
          </button>
        )}
        <button
          type="button"
          className="btn btn-recording"
          disabled={uploading}
          onClick={() => fileInput.current?.click()}
        >
          <PlusIcon />
          {uploading ? 'Uploading…' : 'Upload recording'}
        </button>
        <input ref={fileInput} type="file" accept="video/*" hidden onChange={onFileChosen} />
        </div>
      </div>

      {selecting && (
        <div className="select-bar" role="region" aria-label="Selected recordings">
          <span role="status">
            {selected.length === 0 ? 'Click recordings to select them.' : `${selected.length} selected`}
          </span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setSelected(searchDisplay.map((r) => r.id))}
          >
            Select all{searchText ? ' shown' : ''}
          </button>
          <button
            type="button"
            className="btn btn--pink btn--sm"
            disabled={selected.length === 0}
            onClick={() => setConfirmingDelete(true)}
          >
            Delete{selected.length > 0 ? ` (${selected.length})` : ''}
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={stopSelecting}>
            Cancel
          </button>
        </div>
      )}

      <div className="select-result" role="status" ref={resultRef} tabIndex={-1}>
        {deleteResult && (
          <>
          <p>
            {deleteResult.deleted === 1 ? 'Deleted 1 recording.' : `Deleted ${deleteResult.deleted} recordings.`}
          </p>
          {deleteResult.refused.length > 0 && (
            <ul>
              {deleteResult.refused.map((r) => (
                <li key={r.id}>
                  <b>{r.name}</b> was not deleted: {r.why}
                </li>
              ))}
            </ul>
          )}
          </>
        )}
      </div>

      {error && (
        <p className="page-sub" role="alert" style={{ color: 'var(--pink)', marginTop: 16 }}>
          {error}
        </p>
      )}

      {loadError && (
        <p className="page-sub" role="alert" style={{ color: 'var(--pink)', marginTop: 16 }}>
          {loadError}{' '}
          <RetryButton
            focus={loadFocus}
            busy={loadRetrying}
            onRetry={() => {
              keepLoadError.current = true
              setLoadRetrying(true)
              setLoadAttempt((n) => n + 1)
            }}
          />
        </p>
      )}

      <div className = "page-search-bar">
        <label className = "search page-search">
          <SearchIcon />
          <input
            type = "search"
            placeholder = "Type here to find your recording!"
            aria-label = "Search box for recordings"
            value = {searchBox}
            onChange = {(event) => setSearchBox(event.target.value)}
            onKeyDown = {(event) =>
              {if (event.key == 'Escape')
                setSearchBox('')}}
          />
        </label>
      </div>

      {recordings === null ? null : recordings.length === 0 ? (
        <div className="no-cards">No recordings yet.</div>
      ) : searchDisplay.length === 0 ? (
        <div className = "no-cards">
          <p> No match found for "{searchText}". </p>
          <button
            type = "button"
            className = "btn btn-project"
            style = {{ marginTop: 16 }}
            onClick = {() => setSearchBox('')}>
              Clear search
            </button>
        </div>
      ) : (
        <div className="grid-cards">
          {searchDisplay.map((recording) => (
            <RecordingCard
              key={recording.id}
              recording={recording}
              select={selecting ? { on: selected.includes(recording.id), onToggle: () => toggleSelected(recording.id) } : undefined}
            />
          ))}
        </div>
      )}
      {confirmingDelete && (
        <ConfirmDeleteDialog
          title={selected.length === 1 ? 'Delete 1 recording?' : `Delete ${selected.length} recordings?`}
          confirmLabel={selected.length === 1 ? 'Delete recording' : `Delete ${selected.length} recordings`}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={deleteSelected}
        >
          <p>
            Their videos go and they leave the motions that use them, which frees the space they take on your plan.
            This can't be undone. A recording that a rendered motion uses is kept; delete that motion's versions
            first.
          </p>
          <ul style={{ marginTop: 8, paddingLeft: 18 }}>
            {selected.map((id) => (
              <li key={id}>{(recordings ?? []).find((r) => r.id === id)?.name || 'Untitled recording'}</li>
            ))}
          </ul>
        </ConfirmDeleteDialog>
      )}
    </div>
  )
}
