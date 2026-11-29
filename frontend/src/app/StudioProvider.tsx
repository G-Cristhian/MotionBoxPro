import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useAuth } from '@/app/AuthProvider'
import { createMotion as apiCreateMotion, listMotions } from '@/lib/motions'
import { createProject as apiCreateProject, listProjects, updateProject as apiUpdateProject } from '@/lib/projects'
import { listRecordings } from '@/lib/recordings'
import type { Motion, Project, Recording } from '@/types'

interface NewProjectInput {
  name: string
  description: string
}

interface NewMotionInput {
  name: string
  /** The project to put the motion in, or null for none */
  projectId: string | null
}

interface Ctx {
  projects: Project[]
  motions: Motion[]
  recordings: Recording[]
  recordingsLoading: boolean
  recordingsError: string | null
  refreshRecordings: () => Promise<void>
  createProject: (input: NewProjectInput) => Promise<Project>
  /** Changes a project's name and description, and the cached list with it */
  updateProject: (id: string, input: NewProjectInput) => Promise<Project>
  createMotion: (input: NewMotionInput) => Promise<Motion>
  /** Reloads the motion list, e.g. after a motion is added to a project */
  refreshMotions: () => Promise<void>
  /**
   * Projects and motions: 'idle' before a user is logged in, 'loading' until the first answer,
   * then 'ready' or 'error'. Pages must not say "not found" before this is 'ready'.
   */
  studioStatus: 'idle' | 'loading' | 'ready' | 'error'
  studioError: string | null
  /** Loads projects and motions again, e.g. after the server was down */
  reloadStudio: () => void
}

const StudioContext = createContext<Ctx | null>(null)

export function StudioProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const [projects, setProjects] = useState<Project[]>([])
  const [motions, setMotions] = useState<Motion[]>([])
  const [studioStatus, setStudioStatus] = useState<Ctx['studioStatus']>('idle')
  const [studioError, setStudioError] = useState<string | null>(null)
  const studioRequest = useRef(0)
  // every motion list asked for takes the next number; only the newest answer is applied, so a
  // slower, older list (the login load, or an earlier page's reload) never overwrites a newer one
  const motionsRequest = useRef(0)
  const [recordings, setRecordings] = useState<Recording[]>([])
  const [recordingsLoading, setRecordingsLoading] = useState(false)
  const [recordingsError, setRecordingsError] = useState<string | null>(null)
  const recordingsRequest = useRef(0)

  // Projects and motions belong to the logged-in user: load them after login, clear them on logout.
  // A failed load is kept as an error (with a way to retry), not hidden as an empty list.
  const loadStudio = useCallback(() => {
    const request = ++studioRequest.current
    const motionsAsk = ++motionsRequest.current
    setStudioStatus('loading')
    setStudioError(null)
    Promise.all([listProjects(), listMotions()])
      .then(([projectList, motionList]) => {
        if (request !== studioRequest.current) return
        setProjects(projectList)
        if (motionsAsk === motionsRequest.current) setMotions(motionList)
        setStudioStatus('ready')
      })
      .catch((err: unknown) => {
        if (request !== studioRequest.current) return
        setStudioError(err instanceof Error ? err.message : "Couldn't load your projects and motions.")
        setStudioStatus('error')
      })
  }, [])

  useEffect(() => {
    if (!user) {
      studioRequest.current += 1
      motionsRequest.current += 1
      setProjects([])
      setMotions([])
      setStudioStatus('idle')
      return
    }

    loadStudio()

    return () => {
      studioRequest.current += 1
    }
  }, [user, loadStudio])

  // the motion cards show each motion's status, which changes as renders start and finish, so pages
  // with cards reload the list when they open
  const refreshMotions = useCallback(async () => {
    const request = ++motionsRequest.current
    try {
      const list = await listMotions()
      if (request === motionsRequest.current) setMotions(list)
    } catch (e) {
      console.error("Couldn't reload motions:", e)
    }
  }, [])

  const refreshRecordings = useCallback(async () => {
    const request = ++recordingsRequest.current
    setRecordingsError(null)
    if (!user) {
      setRecordings([])
      setRecordingsLoading(false)
      return
    }

    setRecordingsLoading(true)
    try {
      const list = await listRecordings()
      if (request === recordingsRequest.current) setRecordings(list)
    } catch {
      if (request === recordingsRequest.current) setRecordingsError("Couldn't load your recordings.")
    } finally {
      if (request === recordingsRequest.current) setRecordingsLoading(false)
    }
  }, [user])

  useEffect(() => {
    setRecordings([])
    void refreshRecordings()
    // Ignore requests from a previous user, an older refresh, or an unmounted provider.
    return () => { recordingsRequest.current += 1 }
  }, [refreshRecordings])

  const value = useMemo<Ctx>(
    () => ({
      projects,
      motions,
      recordings,
      recordingsLoading,
      recordingsError,
      refreshRecordings,
      createProject: async (input) => {
        const project = await apiCreateProject(input)
        setProjects((list) => [project, ...list])
        return project
      },
      updateProject: async (id, input) => {
        const project = await apiUpdateProject(id, input)
        // a change moves it to the top, as the server orders by last change
        setProjects((list) => [project, ...list.filter((p) => p.id !== id)])
        // motions carry their projects' names (the card links), so they reload too (scan 3, B-F3)
        void refreshMotions()
        return project
      },
      createMotion: async (input) => {
        const motion = await apiCreateMotion(input)
        setMotions((list) => [motion, ...list])
        return motion
      },
      refreshMotions,
      studioStatus,
      studioError,
      reloadStudio: loadStudio,
    }),
    [projects, motions, recordings, recordingsLoading, recordingsError, refreshRecordings, refreshMotions, studioStatus, studioError, loadStudio],
  )

  return <StudioContext.Provider value={value}>{children}</StudioContext.Provider>
}

export function useStudio() {
  const ctx = useContext(StudioContext)
  if (!ctx) throw new Error('useStudio must be used inside <StudioProvider>')
  return ctx
}
