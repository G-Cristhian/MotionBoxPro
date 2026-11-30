import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom'
import { useStudio } from '@/app/StudioProvider'
import { ConfirmDeleteDialog } from '@/components/ui/ConfirmDeleteDialog'
import { MotionCard } from '@/components/ui/MotionCard'
import { NewMotionDialog } from '@/components/ui/NewMotionDialog'
import { NewProjectDialog } from '@/components/ui/NewProjectDialog'
import { ChevronDownIcon, FolderIcon, GridIcon, ListIcon, PlusIcon, SearchIcon, SortIcon } from '@/components/ui/Icons'
import { motionsInProject, motionStatusLabel } from '@/lib/motions'
import { deleteProject } from '@/lib/projects'
import { MotionTable } from './MotionTable'
import {
  countText,
  filterMotions,
  loadView,
  saveView,
  SORT_LABEL,
  sortMotions,
  STATUS_FILTERS,
  type SortKey,
  type ViewMode,
} from './motionsView'
import './motionsHome.css'

/** A dropdown in the toolbar: a native select (so keyboards and screen readers get the real thing), restyled. */
function ToolbarSelect({
  label,
  value,
  onChange,
  icon,
  children,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  icon?: ReactNode
  children: ReactNode
}) {
  return (
    <label className={`mselect${icon ? ' mselect--icon' : ''}`}>
      <span className="sr-only">{label}</span>
      {icon && <span className="mselect__icon">{icon}</span>}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
      <span className="mselect__chevron">
        <ChevronDownIcon size={16} />
      </span>
    </label>
  )
}

/**
 * Motions and projects in one place (Gianni, 2026-11-29, mock-up A: "I want to click into motions, and then
 * create a new project from within motions instead of having to exit to go to projects"). The projects are
 * listed on the left: "All motions" and each project with its count, and "+" for a new project. /motions shows
 * every motion; /projects/<id> is the same page with that project picked, its description and its actions.
 * The motions can be searched, filtered by status, sorted, and shown as cards or as a list; the browser
 * remembers cards or list, while the filter and sort start over on each visit (and carry across projects).
 */
export function MotionsPage() {
  const { projectId } = useParams()
  const { projects, motions, refreshMotions, reloadStudio, studioStatus } = useStudio()
  const navigate = useNavigate()
  const location = useLocation()
  // after a project or motion is deleted its button is gone, so focus goes to this page's heading once it
  // has loaded, rather than dropping to the top of the page (scan 3, B-F2)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const focusHeading = (location.state as { focusHeading?: boolean } | null)?.focusHeading === true
  useEffect(() => {
    if (focusHeading && studioStatus === 'ready') headingRef.current?.focus()
  }, [focusHeading, studioStatus])
  // the cards show each motion's status, which may have changed since the list was loaded
  useEffect(() => {
    void refreshMotions()
  }, [refreshMotions])
  const [newMotion, setNewMotion] = useState(false)
  const [newProject, setNewProject] = useState(false)
  const [editing, setEditing] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [searchBox, setSearchBox] = useState('')
  const [status, setStatus] = useState('')
  const [sort, setSort] = useState<SortKey>('name')
  const [view, setView] = useState<ViewMode>(loadView)

  function changeView(next: ViewMode) {
    setView(next)
    saveView(next)
  }

  const project = projectId ? projects.find((p) => p.id === projectId) : undefined
  const inScope = project ? motionsInProject(motions, project.id) : motions
  const display = sortMotions(filterMotions(inScope, status, searchBox), sort)
  const filtering = status !== '' || searchBox.trim() !== ''
  const focusTitle = () => headingRef.current?.focus()

  function clearFilters() {
    setSearchBox('')
    setStatus('')
  }

  // an unknown project (deleted, or a stale link) once the list has loaded: back to all motions
  if (projectId && !project && studioStatus === 'ready') return <Navigate to="/motions" replace />

  return (
    <div className="mhome">
      <aside className="mhome__side" aria-label="Projects">
        <div className="mhome__sidehead">
          <h2 className="eyebrow">Projects</h2>
          <button
            type="button"
            className="mhome__add"
            aria-label="New project"
            title="New project"
            onClick={() => setNewProject(true)}
          >
            <PlusIcon size={20} />
          </button>
        </div>
        <ul className="mhome__projects">
          <li>
            <Link className="mhome__project" to="/motions" aria-current={!projectId ? 'page' : undefined}>
              <FolderIcon size={20} />
              <span className="mhome__projectname">All motions</span>
              <span className="mhome__count">{motions.length}</span>
            </Link>
          </li>
          {projects.map((p) => (
            <li key={p.id}>
              <Link
                className="mhome__project"
                to={`/projects/${p.id}`}
                aria-current={p.id === projectId ? 'page' : undefined}
                title={p.name}
              >
                <FolderIcon size={20} />
                <span className="mhome__projectname">{p.name}</span>
                <span className="mhome__count">{motionsInProject(motions, p.id).length}</span>
              </Link>
            </li>
          ))}
        </ul>
      </aside>

      <div className="mhome__main">
        <div className="page-head">
          <div>
            <h1 className="page-title mhome__title" ref={headingRef} tabIndex={-1}>
              {project ? project.name : 'All motions'}
            </h1>
            {project?.description && <p className="project__desc">{project.description}</p>}
            <p className="mhome__countline" aria-live="polite">
              {countText(display.length, inScope.length)}
            </p>
          </div>
          {/* wraps on a phone, so the page never scrolls sideways */}
          <div className="mhome__actions">
            {project && (
              <>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setEditing(true)}>
                  Edit project
                </button>
                <button type="button" className="btn btn--danger btn--sm" onClick={() => setConfirmingDelete(true)}>
                  Delete project
                </button>
              </>
            )}
            <button type="button" className="btn btn--primary mhome__newmotion" onClick={() => setNewMotion(true)}>
              <PlusIcon />
              New motion
            </button>
          </div>
        </div>

        <div className="mtoolbar">
          <label className="search mtoolbar__search">
            <SearchIcon />
            <input
              type="search"
              placeholder="Search motions"
              aria-label="Search motions"
              value={searchBox}
              onChange={(e) => setSearchBox(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setSearchBox('')
              }}
            />
          </label>
          <ToolbarSelect label="Filter by status" value={status} onChange={setStatus}>
            <option value="">All statuses</option>
            {STATUS_FILTERS.map((s) => (
              <option key={s} value={s}>
                {motionStatusLabel(s)}
              </option>
            ))}
          </ToolbarSelect>
          <ToolbarSelect label="Sort by" value={sort} onChange={(v) => setSort(v as SortKey)} icon={<SortIcon size={17} />}>
            {(Object.keys(SORT_LABEL) as SortKey[]).map((k) => (
              <option key={k} value={k}>
                {SORT_LABEL[k]}
              </option>
            ))}
          </ToolbarSelect>
          <div className="mviewtoggle" role="group" aria-label="View">
            <button type="button" aria-label="Grid view" aria-pressed={view === 'grid'} onClick={() => changeView('grid')}>
              <GridIcon />
            </button>
            <button type="button" aria-label="List view" aria-pressed={view === 'list'} onClick={() => changeView('list')}>
              <ListIcon />
            </button>
          </div>
        </div>

        {inScope.length === 0 ? (
          <div className="no-cards">
            <p>{project ? 'No motions in this project yet.' : 'No motions yet.'}</p>
            <button type="button" className="btn btn-project" style={{ marginTop: 16 }} onClick={() => setNewMotion(true)}>
              <PlusIcon />
              New motion
            </button>
          </div>
        ) : display.length === 0 ? (
          <div className="no-cards">
            <p>
              {searchBox.trim()
                ? `No ${status ? `${motionStatusLabel(status).toLowerCase()} ` : ''}motions match "${searchBox.trim()}".`
                : `No ${motionStatusLabel(status).toLowerCase()} motions${project ? ' in this project' : ''}.`}
            </p>
            {filtering && (
              <button type="button" className="btn btn-project" style={{ marginTop: 16 }} onClick={clearFilters}>
                Clear filters
              </button>
            )}
          </div>
        ) : view === 'list' ? (
          <MotionTable motions={display} projectId={project?.id} onGone={focusTitle} />
        ) : (
          <div className="mgrid">
            {display.map((motion) => (
              <MotionCard key={motion.id} motion={motion} projectId={project?.id} onGone={focusTitle} />
            ))}
          </div>
        )}
      </div>

      {newMotion && <NewMotionDialog projectId={project?.id} onClose={() => setNewMotion(false)} />}
      {newProject && <NewProjectDialog onClose={() => setNewProject(false)} />}
      {editing && project && <NewProjectDialog project={project} onClose={() => setEditing(false)} />}
      {confirmingDelete && project && (
        <ConfirmDeleteDialog
          title={`Delete the project "${project.name}"?`}
          confirmLabel="Delete project"
          onClose={() => setConfirmingDelete(false)}
          onConfirm={async () => {
            await deleteProject(project.id)
            navigate('/motions', { replace: true, state: { focusHeading: true } })
            reloadStudio()
          }}
        >
          <p>
            The project goes.{' '}
            {inScope.length === 0
              ? 'It has no motions.'
              : `Its ${inScope.length === 1 ? 'motion stays' : `${inScope.length} motions stay`} in Motions, with their recordings and versions.`}{' '}
            This can't be undone.
          </p>
        </ConfirmDeleteDialog>
      )}
    </div>
  )
}
