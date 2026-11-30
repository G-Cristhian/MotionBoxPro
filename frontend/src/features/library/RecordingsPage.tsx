import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { RecordingCard } from '@/components/ui/RecordingCard'
import { useStudio } from '@/app/StudioProvider'
import { ConfirmDeleteDialog } from '@/components/ui/ConfirmDeleteDialog'
import { NewMotionDialog } from '@/components/ui/NewMotionDialog'
import { AddToMotionDialog } from '@/components/ui/AddToMotionDialog'
import { RecordingActions } from '@/components/ui/RecordingActions'
import { isNotFound } from '@/lib/django'
import { setMotionRecordings } from '@/lib/motions'
import { deleteRecording, listRecordings, uploadRecording } from '@/lib/recordings'
import { fetchPlan, uploadProblem } from '@/lib/plans'
import {
  CalendarIcon,
  ClockIcon,
  FolderIcon,
  GridIcon,
  LayersIcon,
  ListIcon,
  PlusIcon,
  RunnerIcon,
  SearchIcon,
  SortAZIcon,
  UploadIcon,
} from '@/components/ui/Icons'
import { loadView, saveView, type SortDir, type ViewMode } from '@/features/motions/motionsView'
import { ChoiceSortMenu, FilterMenu } from '@/features/motions/ToolbarMenus'
import type { Recording } from '@/types'
import { RecordingTable } from './RecordingTable'
import {
  filterRecordings,
  PLACEMENT_FILTERS,
  placementCounts,
  RECORDING_DEFAULT_DIR,
  RECORDING_SORT_LABEL,
  recordingCountText,
  RECORDINGS_VIEW_KEY,
  sortRecordings,
  type PlacementFilter,
  type RecordingSortKey,
} from './recordingsView'
import '@/features/motions/motionsHome.css'

const SORT_ICON: Record<RecordingSortKey, ReactNode> = {
  name: <SortAZIcon />,
  created: <CalendarIcon />,
  duration: <ClockIcon />,
  size: <LayersIcon />,
}

/** A motion renders from two to four cameras (motions/serializers.py MIN_CAMERAS, MAX_CAMERAS) */
const MIN = 2
const MAX = 4

const inMotion = (recording: Recording, motionId: string) => recording.motions.some((m) => m.id === motionId)
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * Recordings, kept in motion folders: the same layout as the Motions page's projects (MotionsPage.tsx). The left
 * side lists "All recordings" and each motion with how many videos it has, and "+" for a new motion. /recordings
 * shows every recording; /recordings?motion=<id> shows one motion's videos, where videos are uploaded straight
 * into the motion and "Generate motion" opens it to render once it has two to four. A motion with renders keeps
 * its videos (the server locks them), so uploading into it and removing from it are turned off.
 */
export function RecordingsPage() {
  const fileInput = useRef<HTMLInputElement>(null)
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const motionId = params.get('motion')
  const { motions, refreshMotions, refreshRecordings, studioStatus } = useStudio()
  const motion = motionId ? motions.find((m) => m.id === motionId) : undefined

  // null while the list is loading; the user's own recordings after that
  const [recordings, setRecordings] = useState<Recording[] | null>(null)
  // while videos upload: how many are done of how many
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [newMotion, setNewMotion] = useState(false)
  // Select mode's "Add to motion": the selected recordings go into motions together
  const [assigning, setAssigning] = useState(false)

  // Select mode: pick several recordings and delete them together (Gianni, 2026-11-29: "You should also be
  // able to easily delete a recording from the recordings menu by selection and deletion"); in a motion folder
  // they can also be taken out of the motion, which keeps the videos
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [removing, setRemoving] = useState(false)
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

  // a selection belongs to the folder it was made in
  useEffect(() => {
    stopSelecting()
    setErrors([])
    setDeleteResult(null)
  }, [motionId])

  // the toolbar, as on the Motions page: search, filter, sort, and cards or list. The browser remembers cards
  // or list; the filter and sort start over on each visit
  const [searchBox, setSearchBox] = useState('')
  const [placement, setPlacement] = useState<PlacementFilter>('')
  const [sort, setSort] = useState<RecordingSortKey>('created')
  const [dir, setDir] = useState<SortDir>(RECORDING_DEFAULT_DIR.created)
  const [view, setView] = useState<ViewMode>(() => loadView(RECORDINGS_VIEW_KEY))
  function changeView(next: ViewMode) {
    setView(next)
    saveView(next, RECORDINGS_VIEW_KEY)
  }

  const searchText = searchBox.trim()
  const recList = recordings ?? []
  const inScope = motion ? recList.filter((r) => inMotion(r, motion.id)) : recList
  // in a motion folder every video is in a motion, so the placement filter is left out there
  const activePlacement = motion ? '' : placement
  const searchDisplay = sortRecordings(filterRecordings(inScope, activePlacement, searchBox), sort, dir)
  // the filter's counts follow the search, so each one is what picking it would show
  const counts = placementCounts(filterRecordings(inScope, '', searchBox))
  const filtering = activePlacement !== '' || searchText !== ''
  function clearFilters() {
    setSearchBox('')
    setPlacement('')
  }

  // a motion with renders keeps its videos (MotionRecordingsSetSerializer refuses a change)
  const locked = motion !== undefined && motion.status !== 'draft'
  const full = motion !== undefined && inScope.length >= MAX
  const canUpload = uploading === null && !locked && !full

  /** Deletes the selected recordings one by one; a refused one (a rendered motion uses it) stays, with the reason. */
  async function deleteSelected() {
    const byId = new Map(recList.map((r) => [r.id, r]))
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

  /** Takes the selected videos out of the open motion. The videos stay in All recordings. */
  async function removeSelected() {
    if (!motion) return
    setRemoving(true)
    setErrors([])
    try {
      await setMotionRecordings(motion.id, inScope.filter((r) => !selected.includes(r.id)).map((r) => r.id))
      setRecordings((list) =>
        (list ?? []).map((r) =>
          selected.includes(r.id) ? { ...r, motions: r.motions.filter((m) => m.id !== motion.id) } : r,
        ),
      )
      stopSelecting()
      void refreshRecordings()
    } catch (err) {
      setErrors([err instanceof Error ? err.message : 'Could not take the videos out of this motion.'])
    } finally {
      setRemoving(false)
    }
  }

  // A failed load stays null (not an empty list), so "No recordings yet" is never shown by mistake
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  // Try again keeps the message and its button ("Trying…") until the answer, so keyboard focus stays (issue #247)
  const [loadRetrying, setLoadRetrying] = useState(false)
  const keepLoadError = useRef(false)
  const loadFocus = useRetryFocus()

  /** After a recording is added to, taken out of, or deleted from a motion: the list, the counts and the tags again. */
  function reload() {
    setLoadAttempt((n) => n + 1)
    void refreshRecordings()
    void refreshMotions()
  }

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

  /**
   * Uploads the chosen videos one at a time. In a motion folder each one joins the motion as soon as it is up,
   * so a failure part-way keeps what already arrived; files past the motion's four cameras are not sent.
   */
  async function onFilesChosen(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? [])
    e.target.value = '' // so choosing the same files again still fires onChange
    if (files.length === 0) return

    const target = motion
    let ids = target ? inScope.map((r) => r.id) : []
    const queue = target ? files.slice(0, Math.max(0, MAX - ids.length)) : files
    const problems: string[] = []
    if (queue.length < files.length) {
      problems.push(
        `${plural(files.length - queue.length, 'video was', 'videos were')} not uploaded: a motion takes up to ${MAX} cameras.`,
      )
    }

    setErrors([])
    for (let i = 0; i < queue.length; i++) {
      const file = queue[i]
      setUploading({ done: i, total: queue.length })
      let uploaded: Recording
      try {
        // Refuse here what the server would refuse, so a big file isn't sent first; asked each time, since
        // every upload uses up storage
        const problem = uploadProblem(file, await fetchPlan())
        if (problem) {
          problems.push(problem)
          continue
        }
        uploaded = await uploadRecording(file)
      } catch (err) {
        problems.push(`${file.name}: ${err instanceof Error ? err.message : 'Upload failed. Try again.'}`)
        continue
      }
      if (target) {
        try {
          await setMotionRecordings(target.id, [...ids, uploaded.id])
          ids = [...ids, uploaded.id]
          uploaded = { ...uploaded, motions: [...uploaded.motions, { id: target.id, name: target.name }] }
        } catch (err) {
          problems.push(
            `${file.name} was uploaded but not added to "${target.name}": ${err instanceof Error ? err.message : 'try again'}. It is in All recordings.`,
          )
        }
      }
      setRecordings((list) => [uploaded, ...(list ?? [])])
    }
    setUploading(null)
    setErrors(problems)
    // other pages read the app's shared lists, as after an upload from a motion (scan 3 check)
    void refreshRecordings()
    void refreshMotions()
  }

  // an unknown motion (deleted, or a stale link) once the list has loaded: back to all recordings
  if (motionId && !motion && studioStatus === 'ready') return <Navigate to="/recordings" replace />

  const title = motion ? motion.name : 'All recordings'
  const countLine = motion
    ? `${filtering ? `${searchDisplay.length} shown · ` : ''}${inScope.length} of ${MAX} videos · ${
        locked
          ? 'This motion has renders, so its videos are locked.'
          : inScope.length < MIN
            ? `Add at least ${MIN} to generate the motion.`
            : 'Ready to generate.'
      }`
    : recordings === null
      ? ''
      : recordingCountText(searchDisplay.length, recList.length)

  return (
    <div className="mhome">
      <aside className="mhome__side" aria-label="Motions">
        <div className="mhome__sidehead">
          <h2 className="eyebrow">Motions</h2>
          <button
            type="button"
            className="mhome__add"
            aria-label="New motion"
            title="New motion"
            onClick={() => setNewMotion(true)}
          >
            <PlusIcon size={20} />
          </button>
        </div>
        <ul className="mhome__projects">
          <li>
            <Link className="mhome__project" to="/recordings" aria-current={!motionId ? 'page' : undefined}>
              <FolderIcon size={20} />
              <span className="mhome__projectname">All recordings</span>
              <span className="mhome__count">{recordings === null ? '' : recList.length}</span>
            </Link>
          </li>
          {motions.map((m) => (
            <li key={m.id}>
              <Link
                className="mhome__project"
                to={`/recordings?motion=${m.id}`}
                aria-current={m.id === motionId ? 'page' : undefined}
                title={m.name}
              >
                <FolderIcon size={20} />
                <span className="mhome__projectname">{m.name}</span>
                <span className="mhome__count">{recordings === null ? '' : recList.filter((r) => inMotion(r, m.id)).length}</span>
              </Link>
            </li>
          ))}
        </ul>
      </aside>

      <div className="mhome__main">
        <div className="page-head">
          <div>
            <h1 className="page-title mhome__title">{title}</h1>
            <p className="mhome__countline" aria-live="polite">
              {countLine}
            </p>
          </div>
          {/* wraps on a phone, so the page never scrolls sideways */}
          <div className="mhome__actions">
            {!selecting && inScope.length > 0 && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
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
              className="btn btn--ghost"
              disabled={!canUpload}
              title={locked ? 'This motion has renders, so its videos are locked.' : full ? `A motion takes up to ${MAX} videos.` : undefined}
              onClick={() => fileInput.current?.click()}
            >
              <UploadIcon size={18} />
              {uploading ? `Uploading ${uploading.done + 1} of ${uploading.total}…` : motion ? 'Upload videos' : 'Upload recordings'}
            </button>
            <input ref={fileInput} type="file" accept="video/*" multiple hidden onChange={onFilesChosen} />
            {!motion && (
              <button type="button" className="btn btn--primary mhome__newmotion" onClick={() => setNewMotion(true)}>
                <PlusIcon />
                New motion
              </button>
            )}
            {motion &&
              (locked || inScope.length >= MIN ? (
                <Link className="btn btn--primary mhome__newmotion" to={`/motions/${motion.id}`}>
                  <RunnerIcon />
                  {locked ? 'Open motion' : 'Generate motion'}
                </Link>
              ) : (
                <button
                  type="button"
                  className="btn btn--primary mhome__newmotion"
                  disabled
                  title={`Add at least ${MIN} videos first.`}
                >
                  <RunnerIcon />
                  Generate motion
                </button>
              ))}
          </div>
        </div>

        {selecting && (
          <div className="select-bar" role="region" aria-label="Selected recordings">
            <span role="status">
              {selected.length === 0 ? 'Click recordings to select them.' : `${selected.length} selected`}
            </span>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setSelected(searchDisplay.map((r) => r.id))}>
              Select all{searchText ? ' shown' : ''}
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={selected.length === 0 || removing}
              onClick={() => setAssigning(true)}
            >
              Add to motion
            </button>
            {motion && !locked && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={selected.length === 0 || removing}
                onClick={removeSelected}
              >
                {removing ? 'Removing…' : 'Remove from motion'}
              </button>
            )}
            <button
              type="button"
              className="btn btn--pink btn--sm"
              disabled={selected.length === 0 || removing}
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
              <p>{deleteResult.deleted === 1 ? 'Deleted 1 recording.' : `Deleted ${deleteResult.deleted} recordings.`}</p>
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

        {errors.length > 0 && (
          <div className="page-sub" role="alert" style={{ color: 'var(--pink)', marginTop: 16 }}>
            {errors.map((message, i) => (
              <p key={i}>{message}</p>
            ))}
          </div>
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

        <div className="mtoolbar">
          <label className="search mtoolbar__search">
            <SearchIcon />
            <input
              type="search"
              placeholder={motion ? 'Search this motion' : 'Search recordings'}
              aria-label="Search recordings"
              value={searchBox}
              onChange={(event) => setSearchBox(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setSearchBox('')
              }}
            />
          </label>
          {!motion && (
            <FilterMenu
              caption="Filter recordings"
              options={PLACEMENT_FILTERS}
              value={placement}
              onChange={(v) => setPlacement(v as PlacementFilter)}
              counts={counts}
            />
          )}
          <ChoiceSortMenu
            caption="Sort recordings"
            labels={RECORDING_SORT_LABEL}
            icons={SORT_ICON}
            defaultDir={RECORDING_DEFAULT_DIR}
            sort={sort}
            dir={dir}
            onChange={(nextSort, nextDir) => {
              setSort(nextSort)
              setDir(nextDir)
            }}
          />
          <div className="mviewtoggle" role="group" aria-label="View">
            <button type="button" aria-label="Grid view" aria-pressed={view === 'grid'} onClick={() => changeView('grid')}>
              <GridIcon />
            </button>
            <button type="button" aria-label="List view" aria-pressed={view === 'list'} onClick={() => changeView('list')}>
              <ListIcon />
            </button>
          </div>
        </div>

        {recordings === null ? null : inScope.length === 0 ? (
          <div className="no-cards">
            {motion ? (
              <>
                <p>No videos in this motion yet.</p>
                <p className="page-sub">
                  Upload {MIN} to {MAX} videos of the same performance, one from each camera.
                </p>
                <button
                  type="button"
                  className="btn btn-project"
                  style={{ marginTop: 16 }}
                  disabled={!canUpload}
                  onClick={() => fileInput.current?.click()}
                >
                  <UploadIcon size={18} />
                  Upload videos
                </button>
              </>
            ) : (
              <>
                <p>No recordings yet.</p>
                <p className="page-sub">Create a motion, then upload its camera videos into it.</p>
                <button type="button" className="btn btn-project" style={{ marginTop: 16 }} onClick={() => setNewMotion(true)}>
                  <PlusIcon />
                  New motion
                </button>
              </>
            )}
          </div>
        ) : searchDisplay.length === 0 ? (
          <div className="no-cards">
            <p>
              {searchText
                ? `No ${activePlacement ? `${PLACEMENT_FILTERS.find((f) => f.value === activePlacement)?.label.toLowerCase()} ` : ''}recordings match "${searchText}".`
                : `No recordings ${activePlacement === 'in' ? 'are in a motion' : 'are outside a motion'}.`}
            </p>
            {filtering && (
              <button type="button" className="btn btn-project" style={{ marginTop: 16 }} onClick={clearFilters}>
                Clear filters
              </button>
            )}
          </div>
        ) : view === 'list' ? (
          <RecordingTable
            recordings={searchDisplay}
            select={selecting ? { selected, onToggle: toggleSelected } : undefined}
            actions={(r) => <RecordingActions recording={r} all={recList} folder={motion} onChanged={reload} />}
          />
        ) : (
          <div className="mgrid">
            {searchDisplay.map((recording) => (
              <RecordingCard
                key={recording.id}
                recording={recording}
                select={selecting ? { on: selected.includes(recording.id), onToggle: () => toggleSelected(recording.id) } : undefined}
                actions={<RecordingActions recording={recording} all={recList} folder={motion} onChanged={reload} />}
              />
            ))}
          </div>
        )}
      </div>

      {assigning && (
        <AddToMotionDialog
          adding={recList.filter((r) => selected.includes(r.id))}
          all={recList}
          onClose={() => setAssigning(false)}
          onDone={() => {
            stopSelecting()
            reload()
          }}
        />
      )}
      {newMotion && (
        <NewMotionDialog
          onClose={() => setNewMotion(false)}
          onCreated={(created) => navigate(`/recordings?motion=${created.id}`)}
        />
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
            {motion && !locked && ' To keep a video but take it out of this motion, use Remove from motion instead.'}
          </p>
          <ul style={{ marginTop: 8, paddingLeft: 18 }}>
            {selected.map((id) => (
              <li key={id}>{recList.find((r) => r.id === id)?.name || 'Untitled recording'}</li>
            ))}
          </ul>
        </ConfirmDeleteDialog>
      )}
    </div>
  )
}
