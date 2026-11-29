import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useStudio } from '@/app/StudioProvider'
import { ConfirmDeleteDialog } from '@/components/ui/ConfirmDeleteDialog'
import { MotionCard } from '@/components/ui/MotionCard'
import { NewMotionDialog } from '@/components/ui/NewMotionDialog'
import { NewProjectDialog } from '@/components/ui/NewProjectDialog'
import { PlusIcon } from '@/components/ui/Icons'
import { motionsInProject } from '@/lib/motions'
import { deleteProject } from '@/lib/projects'
import './projects.css'

export function ProjectDetailPage() {
  const { projectId } = useParams()
  const { projects, motions, refreshMotions, reloadStudio } = useStudio()
  const navigate = useNavigate()
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  // the cards show each motion's status, which may have changed since the list was loaded
  useEffect(() => {
    void refreshMotions()
  }, [refreshMotions])
  const [dialog, setDialog] = useState(false)
  const [editing, setEditing] = useState(false)

  const project = projects.find((p) => p.id === projectId)
  const projectMotions = motionsInProject(motions, projectId ?? '')

  if (!project) {
    return (
      <div className="page">
        <h1 className="page-title">Project not found</h1>
        <p className="page-sub">It may have been renamed or removed.</p>
        <p style={{ marginTop: 20 }}>
          <Link className="btn btn--primary" to="/projects">
            Back to projects
          </Link>
        </p>
      </div>
    )
  }

  return (
    <div className="page">
      <nav className="ws__crumbs" aria-label="Breadcrumb">
        <Link to="/projects">Projects</Link>
        <span style={{ color: 'var(--muted-2)' }}>/</span>
        <b>{project.name}</b>
      </nav>

      <div className="page-head" style={{ marginTop: 16 }}>
        <div>
          <h1 className="page-title">{project.name}</h1>
          {project.description && <p className="project__desc">{project.description}</p>}
          <p className="page-sub">
            {projectMotions.length} {projectMotions.length === 1 ? 'motion' : 'motions'}
          </p>
        </div>
        {/* wraps on a phone, so the page never scrolls sideways (WCAG 1.4.10; scan 2, F1) */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <button type="button" className="btn btn--ghost" onClick={() => setEditing(true)}>
            Edit project
          </button>
          <button className="btn btn-project" onClick={() => setDialog(true)}>
            <PlusIcon />
            New motion
          </button>
          <button type="button" className="btn btn--danger btn--sm" onClick={() => setConfirmingDelete(true)}>
            Delete project
          </button>
        </div>
      </div>

      {projectMotions.length === 0 ? (
        <div className="no-cards">No motions in this project yet. Create one, then add its recordings.</div>
      ) : (
        <div className="grid-cards">
          {projectMotions.map((motion) => (
            <MotionCard key={motion.id} motion={motion} />
          ))}
        </div>
      )}

      {dialog && <NewMotionDialog projectId={project.id} onClose={() => setDialog(false)} />}
      {editing && <NewProjectDialog project={project} onClose={() => setEditing(false)} />}

      {confirmingDelete && (
        <ConfirmDeleteDialog
          title={`Delete the project "${project.name}"?`}
          confirmLabel="Delete project"
          onClose={() => setConfirmingDelete(false)}
          onConfirm={async () => {
            await deleteProject(project.id)
            navigate('/projects', { replace: true })
            reloadStudio()
          }}
        >
          <p>
            The project goes.{' '}
            {projectMotions.length === 0
              ? 'It has no motions.'
              : `Its ${projectMotions.length === 1 ? 'motion stays' : `${projectMotions.length} motions stay`} in Motions, with their recordings and versions.`}{' '}
            This can't be undone.
          </p>
        </ConfirmDeleteDialog>
      )}
    </div>
  )
}
