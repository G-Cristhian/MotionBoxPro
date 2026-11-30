import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useAuth } from '@/app/AuthProvider'
import { useStudio } from '@/app/StudioProvider'
import { Button } from '@/components/shadcn/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/shadcn/card'
import { Progress } from '@/components/shadcn/progress'
import { NewMotionDialog } from '@/components/ui/NewMotionDialog'
import { NewProjectDialog } from '@/components/ui/NewProjectDialog'
import { CameraIcon, FolderIcon, PlusIcon, UploadIcon } from '@/components/ui/Icons'
import { motionsInProject, motionStatusLabel } from '@/lib/motions'
import { fetchPlan, formatSize, PLANS, uploadProblem, type PlanStatus } from '@/lib/plans'
import { updatedText } from '@/lib/projects'
import { uploadRecording } from '@/lib/recordings'
import type { Motion, Recording } from '@/types'
import './home.css'

/** How many rows each card on Home shows before "See all" */
const RECENT = 6

/**
 * Home (Gianni's mock-up, light and dark): a welcome with "Upload recordings", then four cards. Your projects with
 * Storage beside it, and below them Recent motions and Recent recordings. Each card links to its full page.
 * Built from shadcn/ui (src/components/shadcn) and Tailwind; home.css holds only the mock-up's colours.
 */

/** A card's title as a level 2 heading, so screen reader users can jump between the cards */
function Title({ id, children }: { id: string; children: string }) {
  return (
    <CardTitle id={id} role="heading" aria-level={2} className="text-2xl font-extrabold tracking-tight">
      {children}
    </CardTitle>
  )
}

/** The names of the projects a recording is in, through the motions it is a camera of; empty when none */
function recordingProjects(recording: Recording, motions: Motion[]): string[] {
  const names = new Set<string>()
  for (const ref of recording.motions) {
    const motion = motions.find((m) => m.id === ref.id)
    motion?.projects.forEach((p) => names.add(p.name))
  }
  return [...names]
}

/** The share of the plan's storage used, as text: "<1%" for a little, otherwise a whole percent */
function percentUsed(used: number): string {
  if (used > 0 && used < 0.01) return '<1%'
  return `${Math.round(used * 100)}%`
}

/** The dashed outline the mock-up uses for "add" areas */
const DASHED = 'border border-dashed border-(--home-dash) bg-(--surface-inset)'
export function HomePage() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const { projects, motions, recordings, recordingsLoading, refreshMotions, refreshRecordings } = useStudio()
  const [newMotion, setNewMotion] = useState(false)
  const [newProject, setNewProject] = useState(false)

  // the motion statuses change as renders start and finish, so reload them when Home opens
  useEffect(() => {
    void refreshMotions()
  }, [refreshMotions])

  // the plan and storage used; null while loading, and kept null (with a message) when it fails
  const [plan, setPlan] = useState<PlanStatus | null>(null)
  const [planError, setPlanError] = useState(false)
  useEffect(() => {
    fetchPlan()
      .then(setPlan)
      .catch(() => setPlanError(true))
  }, [])

  // Upload recordings: the same checks as the Library, one file after another
  const fileInput = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadNote, setUploadNote] = useState<{ ok: boolean; text: string } | null>(null)
  async function onFilesChosen(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? [])
    e.target.value = '' // so choosing the same files again still fires onChange
    if (files.length === 0) return

    setUploading(true)
    setUploadNote(null)
    let done = 0
    const problems: string[] = []
    try {
      let status = await fetchPlan()
      for (const file of files) {
        // refuse here what the server would refuse, so a big file isn't sent first
        const problem = uploadProblem(file, status)
        if (problem) {
          problems.push(problem)
          continue
        }
        try {
          await uploadRecording(file)
          done += 1
          status = { ...status, storage_used_bytes: status.storage_used_bytes + file.size }
        } catch (err) {
          problems.push(`${file.name}: ${err instanceof Error ? err.message : 'upload failed.'}`)
        }
      }
      setPlan(await fetchPlan().catch(() => status))
      setPlanError(false)
    } catch (err) {
      problems.push(err instanceof Error ? err.message : 'Upload failed. Try again.')
    } finally {
      setUploading(false)
      if (done > 0) void refreshRecordings()
      const uploaded = done > 0 ? `Uploaded ${done} ${done === 1 ? 'recording' : 'recordings'}.` : ''
      setUploadNote({ ok: problems.length === 0, text: [uploaded, ...problems].filter(Boolean).join(' ') })
    }
  }

  // most recently edited first; a motion without a time (mock data) keeps the server's newest-first order
  const recentMotions = [...motions]
    .sort((a, b) => (b.lastEdited ? Date.parse(b.lastEdited) : 0) - (a.lastEdited ? Date.parse(a.lastEdited) : 0))
    .slice(0, RECENT)
  const recentProjects = [...projects].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  const recentRecordings = recordings.slice(0, RECENT)
  const firstName = user?.first_name?.trim()

  // the recordings that take up the most storage, biggest first; ones without a known size are left out
  const largestRecordings = recordings
    .filter((r) => (r.sizeBytes ?? 0) > 0)
    .sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))
    .slice(0, 3)

  const used = plan ?Math.min(1, plan.storage_used_bytes / plan.storage_bytes) : 0

  return (
    <>
    <div className="page home tw flex min-h-[calc(100vh-var(--topnav-height,72px))] max-w-none! flex-col bg-background px-[clamp(20px,4.6vw,64px)]! pt-9! pb-8! text-(--home-text)">
      <div className="flex flex-wrap items-center justify-between gap-6">
        <h1 className="text-4xl leading-tight font-extrabold tracking-tight text-foreground" tabIndex={-1}>
          {firstName ? `Welcome back, ${firstName}` : 'Welcome back'}
        </h1>
        <input ref={fileInput} type="file" accept="video/*" multiple hidden onChange={onFilesChosen} />
        <Button
          size="lg"
          className="h-12 gap-3 rounded-md px-6 text-lg font-medium text-white! [&_svg]:size-5!"
          onClick={() => fileInput.current?.click()}
          disabled={uploading}
        >
          <UploadIcon />
          {uploading ? 'Uploading…' : 'Upload recordings'}
        </Button>
      </div>
      <div role="status" className={uploadNote ? `mt-2.5 ${uploadNote.ok ? 'text-muted-foreground' : 'text-destructive'}` : 'hidden'}>
        {uploadNote?.text}
      </div>

      <div className="mt-7 grid flex-none grid-cols-1 gap-4.5 min-[861px]:grid-cols-[minmax(0,2.5fr)_minmax(0,1fr)]">
        <Card role="region" aria-labelledby="home-projects" className={CARD}>
          <CardHeader className={HEADER}>
            <Title id="home-projects">Your projects</Title>
            {projects.length > 0 && (
              <CardAction className="text-base">
                <Link to="/motions" className="text-muted-foreground">
                  See all
                </Link>
              </CardAction>
            )}
          </CardHeader>
          <CardContent className="flex flex-1 flex-col px-5.5">
            {/* the whole dashed area is the "create a project" button, like "New motion" below */}
            {projects.length === 0 ? (
              <button
                type="button"
                className={`group flex min-h-25 flex-1 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-lg p-4 text-center hover:border-(--home-link) focus-visible:outline-2 focus-visible:outline-ring ${DASHED}`}
                onClick={() => setNewProject(true)}
              >
                <FolderIcon size={26} />
                <span className="mt-1.5 text-lg font-semibold text-foreground">
                  No projects yet.{' '}
                  <span className="font-bold text-(--home-link) group-hover:underline">Create one</span>
                </span>
                <span className="text-muted-foreground">Group your motions by subject.</span>
              </button>
            ) : (
              // the tiles stretch to fill the card's height (auto-rows-fr), so the card has no empty band below them
              <ul className="grid flex-1 auto-rows-fr grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3">
                {recentProjects.map((p) => {
                  const count = motionsInProject(motions, p.id).length
                  return (
                    <li key={p.id} className="flex">
                      <Link
                        to={`/projects/${p.id}`}
                        title={p.name}
                        className="flex min-h-40 flex-1 flex-col justify-between gap-3 rounded-lg border px-4 py-3.5 text-foreground no-underline! hover:border-(--home-link) focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <span className="flex min-w-0 flex-col gap-1">
                          <span className="truncate font-bold">{p.name}</span>
                          <span className="line-clamp-2 text-sm text-muted-foreground">
                            {p.description || 'No description.'}
                          </span>
                        </span>
                        <span className="flex flex-col gap-0.5 text-sm text-muted-foreground">
                          <span className="font-medium text-foreground">
                            {count} {count === 1 ? 'motion' : 'motions'}
                          </span>
                          <span className="truncate">Updated {updatedText(p.updatedAt).toLowerCase()}</span>
                        </span>
                      </Link>
                    </li>
                  )
                })}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card role="region" aria-labelledby="home-storage" className={CARD}>
          <CardHeader className={HEADER}>
            <Title id="home-storage">Your storage</Title>
            {plan && (
              <CardAction>
                <span className="inline-flex items-center rounded-full bg-secondary px-3 py-1 text-sm font-semibold text-secondary-foreground">
                  {plan.plan_name ?? PLANS[plan.plan].name} plan
                </span>
              </CardAction>
            )}
          </CardHeader>
          <CardContent className="flex flex-1 flex-col px-5.5 text-base">
            {plan ? (
              <>
                <p className="flex items-baseline justify-between gap-3">
                  <span>
                    {formatSize(plan.storage_used_bytes)} of {formatSize(plan.storage_bytes)} used
                  </span>
                  <span className="text-sm text-muted-foreground tabular-nums">{percentUsed(used)}</span>
                </p>
                {/* a tiny amount still shows a sliver, so the bar never looks empty when something is stored */}
                <Progress
                  value={used > 0 ? Math.max(used * 100, 1.5) : 0}
                  aria-label="Storage used"
                  aria-valuetext={`${percentUsed(used)} of storage used`}
                  className="mt-3 h-2.5 bg-(--home-bar)"
                />
                {largestRecordings.length > 0 && (
                  <>
                    <h3 className="mt-5 mb-1.5 text-sm font-medium text-muted-foreground">Top storage takers</h3>
                    <ul className="flex flex-col">
                      {largestRecordings.map((r) => (
                        <li key={r.id} className="flex items-baseline justify-between gap-3 border-b py-1.5 text-sm last:border-b-0">
                          <Link
                            to={`/recordings/${r.id}`}
                            title={r.name}
                            className="min-w-0 truncate font-semibold text-(--home-text) underline! decoration-(--home-link)! decoration-2 underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            {r.name || 'Untitled recording'}
                          </Link>
                          <span className="shrink-0 text-muted-foreground tabular-nums">{formatSize(r.sizeBytes ?? 0)}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </>
            ) : (
              <p className="text-muted-foreground">{planError ? "Couldn't load your storage." : 'Loading…'}</p>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="mt-4.5 grid flex-1 grid-cols-1 gap-4.5 max-[860px]:flex-none min-[861px]:grid-cols-[minmax(0,1fr)_minmax(0,1.22fr)]">
        <Card role="region" aria-labelledby="home-motions" className={CARD}>
          <CardHeader className={HEADER}>
            <Title id="home-motions">Your recent motions</Title>
            {motions.length > 0 && (
              <CardAction className="text-base">
                <Link to="/motions" className="text-muted-foreground">
                  See all
                </Link>
              </CardAction>
            )}
          </CardHeader>
          <CardContent className="flex flex-1 flex-col px-5.5">
            {recentMotions.length === 0 ? (
              <button
                type="button"
                className={`group flex min-h-25 flex-1 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-lg p-4 text-center hover:border-(--home-link) focus-visible:outline-2 focus-visible:outline-ring ${DASHED}`}
                onClick={() => setNewMotion(true)}
              >
                <PlusIcon size={26} />
                <span className="mt-1.5 text-lg font-semibold text-foreground">
                  No motions yet.{' '}
                  <span className="font-bold text-(--home-link) group-hover:underline">Create one</span>
                </span>
                <span className="text-muted-foreground">Turn your recordings into a 3D motion.</span>
              </button>
            ) : (
              <table className="w-full table-fixed border-collapse text-left">
                <thead>
                  <tr className="border-b text-sm text-muted-foreground">
                    <th scope="col" className={`${CELL} w-[34%] font-medium`}>Name</th>
                    <th scope="col" className={`${CELL} w-[28%] font-medium`}>Project</th>
                    <th scope="col" className={`${CELL} w-[16%] font-medium`}>Stage</th>
                    <th scope="col" className={`${CELL} w-[22%] text-right font-medium`}>Last edited</th>
                  </tr>
                </thead>
                <tbody>
                  {recentMotions.map((m) => {
                    const final = m.status === 'done'
                    const [project, ...more] = m.projects
                    return (
                      <tr
                        key={m.id}
                        className="cursor-pointer border-b last:border-b-0 hover:bg-secondary"
                        onClick={() => navigate(`/motions/${m.id}`)}
                      >
                        <td className={`${CELL} font-semibold`}>
                          <Link
                            to={`/motions/${m.id}`}
                            title={m.name}
                            className="block truncate text-(--home-text) underline! decoration-(--home-link)! decoration-2 underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            {m.name}
                          </Link>
                        </td>
                        <td
                          className={`${CELL} truncate text-muted-foreground`}
                          title={m.projects.map((p) => p.name).join(', ') || undefined}
                        >
                          {project ? project.name : '—'}
                          {more.length > 0 && <span className="ml-1 text-xs">+{more.length}</span>}
                        </td>
                        <td
                          className={`${CELL} truncate text-muted-foreground`}
                          title={final ? undefined : motionStatusLabel(m.status)}
                        >
                          {final ? 'Final' : 'Draft'}
                        </td>
                        <td className={`${CELL} truncate text-right text-sm text-muted-foreground`}>
                          {m.lastEdited ? (
                            <time dateTime={m.lastEdited} title={new Date(m.lastEdited).toLocaleString()}>
                              {updatedText(m.lastEdited)}
                            </time>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>

        <Card role="region" aria-labelledby="home-recordings" className={CARD}>
          <CardHeader className={HEADER}>
            <Title id="home-recordings">Your recent recordings</Title>
            {recordings.length > 0 && (
              <CardAction className="text-base">
                <Link to="/recordings" className="text-muted-foreground">
                  See all
                </Link>
              </CardAction>
            )}
          </CardHeader>
          <CardContent className="flex flex-1 flex-col px-5.5">
            {recordingsLoading && recordings.length === 0 ? (
              <p className="text-muted-foreground">Loading…</p>
            ) : recentRecordings.length === 0 ? (
              <div className={`flex min-h-25 flex-1 flex-col items-center justify-center gap-2 rounded-lg p-4 text-lg ${DASHED}`}>
                <CameraIcon size={40} />
                <p>No recordings yet.</p>
              </div>
            ) : (
              <table className="w-full table-fixed border-collapse text-left">
                <thead>
                  <tr className="border-b text-sm text-muted-foreground">
                    <th scope="col" className={`${CELL} w-[50%] font-medium`}>Name</th>
                    <th scope="col" className={`${CELL} w-[32%] font-medium`}>Project</th>
                    <th scope="col" className={`${CELL} w-[18%] text-right font-medium`}>Length</th>
                  </tr>
                </thead>
                <tbody>
                  {recentRecordings.map((r) => {
                    const name = r.name || 'Untitled recording'
                    const [project, ...more] = recordingProjects(r, motions)
                    return (
                      <tr
                        key={r.id}
                        className="cursor-pointer border-b last:border-b-0 hover:bg-secondary"
                        onClick={() => navigate(`/recordings/${r.id}`)}
                      >
                        <td className={`${CELL} font-semibold`}>
                          <Link
                            to={`/recordings/${r.id}`}
                            title={name}
                            className="block truncate text-(--home-text) underline! decoration-(--home-link)! decoration-2 underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            {name}
                          </Link>
                        </td>
                        <td
                          className={`${CELL} truncate text-muted-foreground`}
                          title={project ? [project, ...more].join(', ') : undefined}
                        >
                          {project ?? '—'}
                          {more.length > 0 && <span className="ml-1 text-xs">+{more.length}</span>}
                        </td>
                        <td className={`${CELL} text-right text-sm text-muted-foreground tabular-nums`}>{r.duration}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>
      </div>

    </div>
    {/* outside the Tailwind area (.tw), so its reset never touches the dialogs' own styles */}
    {newMotion && <NewMotionDialog onClose={() => setNewMotion(false)} />}
    {newProject && <NewProjectDialog onClose={() => setNewProject(false)} />}
    </>
  )
}

/** The four cards, flatter and tighter than shadcn's default to match the mock-up */
const CARD = 'min-h-0 gap-3 rounded-[12px] py-5 pb-4 shadow-none'
const HEADER = 'px-5.5'
/** The soft grey button at a card's bottom right (the mock-up's "Create motion") */
/** A cell of the Recent motions table */
const CELL = 'px-2.5 py-2.5 align-middle'
