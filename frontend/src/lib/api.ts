// Client for the backend API (backend/api.py, run with `cd backend && uvicorn api:app`).

export const API_URL = (import.meta.env.VITE_API_URL ?? 'http://localhost:8000').replace(/\/+$/, '')

export type TakeStatus = 'queued' | 'recording' | 'recorded' | 'running' | 'done' | 'failed'
export type TakeStage = 'detecting' | 'calibrating' | 'triangulating' | 'writing'

/** A take record as the API returns it (status.json in the take's folder). */
export interface Take {
  id: string
  name: string | null
  project_id: string | null
  created_at: string
  camera_count: number
  height_m: number
  status: TakeStatus
  stage: TakeStage | null
  error: string | null
  finished_at: string | null
}

/** Thrown when the API can't be reached at all (not running, wrong URL, blocked by CORS). */
export class ApiUnreachableError extends Error {
  constructor() {
    super('Something went wrong. Try again.')
    this.name = 'ApiUnreachableError'
  }
}

export interface NewTake {
  videos: File[]
  heightM: number
  name?: string
  projectId?: string
}

export async function createTake({ videos, heightM, name, projectId }: NewTake): Promise<Take> {
  const form = new FormData()
  form.append('height_m', String(heightM))
  if (name) form.append('name', name)
  if (projectId) form.append('project_id', projectId)
  videos.forEach((file, i) => form.append(`cam${i}`, file, file.name))

  let response: Response
  try {
    response = await fetch(`${API_URL}/takes`, { method: 'POST', body: form })
  } catch {
    throw new ApiUnreachableError()
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.detail ?? `The API answered HTTP ${response.status}`)
  }
  return (await response.json()) as Take
}
