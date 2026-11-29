import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { RecordingCard } from '@/components/ui/RecordingCard'
import { listRecordings, uploadRecording } from '@/lib/recordings'
import { fetchPlan, uploadProblem } from '@/lib/plans'
import { PlusIcon, SearchIcon } from '@/components/ui/Icons'
import type { Recording } from '@/types'

export function RecordingsPage() {
  const fileInput = useRef<HTMLInputElement>(null)
  // null while the list is loading; the user's own recordings after that
  const [recordings, setRecordings] = useState<Recording[] | null>(null)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)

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
            <RecordingCard key={recording.id} recording={recording} />
          ))}
        </div>
      )}
    </div>
  )
}
