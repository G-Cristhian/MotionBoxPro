import { useEffect, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom'
import { useStudio } from '@/app/StudioProvider'
import { ConfirmDeleteDialog } from '@/components/ui/ConfirmDeleteDialog'
import { MotionCard } from '@/components/ui/MotionCard'
import { NewMotionDialog } from '@/components/ui/NewMotionDialog'
import { NewProjectDialog } from '@/components/ui/NewProjectDialog'
import { PlusIcon, SearchIcon } from '@/components/ui/Icons'
import { motionsInProject } from '@/lib/motions'
import { deleteProject } from '@/lib/projects'
import './motionsHome.css'

/**
 * Motions and projects in one place (Gianni, 2026-11-29, mock-up A: "I want to click into motions, and then
 * create a new project from within motions instead of having to exit to go to projects"). The projects are
 * listed on the left: "All motions" and each project with its count, and "New project". /motions shows every
 * motion; /projects/<id> is the same page with that project picked, its description and its actions.
 */
export function MotionsPage() {
  const { projectId } = useParams()
  const { projects, motions, refreshMotions, reloadStudio, studioStatus } = useStudio()
  const navigate = useNavigate()
  const location = useLocation()
  // after a project is deleted its page and the button are gone, so focus goes to this page's heading once it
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

  const project = projectId ? projects.find((p) => p.id === projectId) : undefined
  const shown = project ? motionsInProject(motions, project.id) : motions
  const searchText = searchBox.trim()
  // a motion whose name contains the text anywhere
  const searchDisplay = searchText
    ? shown.filter((m) => m.name.toLowerCase().includes(searchText.toLowerCase()))
    : shown

  // an unknown project (deleted, or a stale link) once the list has loaded: back to all motions
  if (projectId && !project && studioStatus === 'ready') return <Navigate to="/motions" replace />

  return (
    <div className="mhome">
      <aside className="mhome__side" aria-label="Projects">
        <h2 className="eyebrow">Projects</h2>
        <ul className="mhome__projects">
          <li>
            <Link className="mhome__project" to="/motions" aria-current={!projectId ? 'page' : undefined}>
              <span>All motions</span>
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
                <span className="mhome__projectname">{p.name}</span>
                <span className="mhome__count">{motionsInProject(motions, p.id).length}</span>
              </Link>
            </li>
          ))}
        </ul>
        <button type="button" className="btn btn--ghost btn--sm mhome__new" onClick={() => setNewProject(true)}>
          <PlusIcon />
          New project
        </button>
      </aside>

      <div className="mhome__main">
        <nav className="ws__crumbs" aria-label="Breadcrumb">
          {project ? (
            <>
              <Link to="/motions">Motions</Link>
              <span style={{ color: 'var(--muted-2)' }}>/</span>
              <b>{project.name}</b>
            </>
          ) : (
            <b>Motions</b>
          )}
        </nav>

        <div className="page-head" style={{ marginTop: 12 }}>
          <div>
            <h1 className="page-title" ref={headingRef} tabIndex={-1}>
              {project ? project.name : 'All motions'}
            </h1>
            {project?.description && <p className="project__desc">{project.description}</p>}
            <p className="page-sub">
              {project
                ? `${shown.length} ${shown.length === 1 ? 'motion' : 'motions'}`
                : 'Every skeleton you have built. Pick a project on the left to see only its motions.'}
            </p>
          </div>
          {/* wraps on a phone, so the page never scrolls sideways */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            {project && (
              <button type="button" className="btn btn--ghost" onClick={() => setEditing(true)}>
                Edit project
              </button>
            )}
            <button type="button" className="btn btn-project" onClick={() => setNewMotion(true)}>
              <PlusIcon />
              New motion
            </button>
            {project && (
              <button type="button" className="btn btn--danger btn--sm" onClick={() => setConfirmingDelete(true)}>
                Delete project
              </button>
            )}
          </div>
        </div>

        <div className="page-search-bar">
          <label className="search page-search">
            <SearchIcon />
            <input
              type="search"
              placeholder="Search by name."
              aria-label="Search box for motions"
              value={searchBox}
              onChange={(e) => setSearchBox(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setSearchBox('')
              }}
            />
          </label>
        </div>

        {shown.length === 0 ? (
          <div className="no-cards">
            <p>{project ? 'No motions in this project yet.' : 'No motions yet.'}</p>
            <button type="button" className="btn btn-project" style={{ marginTop: 16 }} onClick={() => setNewMotion(true)}>
              <PlusIcon />
              New motion
            </button>
          </div>
        ) : searchDisplay.length === 0 ? (
          <div className="no-cards">
            <p>No match found for "{searchText}".</p>
            <button type="button" className="btn btn-project" style={{ marginTop: 16 }} onClick={() => setSearchBox('')}>
              Clear search
            </button>
          </div>
        ) : (
          <div className="grid-cards">
            {searchDisplay.map((motion) => (
              <MotionCard key={motion.id} motion={motion} fromProject={project?.id} />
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
            {shown.length === 0
              ? 'It has no motions.'
              : `Its ${shown.length === 1 ? 'motion stays' : `${shown.length} motions stay`} in Motions, with their recordings and versions.`}{' '}
            This can't be undone.
          </p>
        </ConfirmDeleteDialog>
      )}
    </div>
  )
}
