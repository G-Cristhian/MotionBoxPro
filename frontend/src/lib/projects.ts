import { DJANGO_URL, djangoDelete, djangoJson } from '@/lib/django'
import type { Project } from '@/types'

/** A project as the Django API returns it. */
export interface ApiProject {
  uuid: string
  name: string
  /** a short line about the project; empty when none */
  description: string
  created_at: string
  updated_at: string
}

const BASE = `${DJANGO_URL}/api/v1/projects/`

/** How long ago something changed ("3 hours ago"), for the project cards and Home's motion table. */
export function updatedText(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  if (minutes < 1) return 'Just now'
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`

  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`

  const days = Math.round(hours / 24)
  if (days < 7) return `${days} ${days === 1 ? 'day' : 'days'} ago`

  return `on ${new Date(iso).toLocaleDateString()}`
}

function toProject(api: ApiProject): Project {
  return { id: api.uuid, name: api.name, description: api.description ?? '', updated: updatedText(api.updated_at), updatedAt: api.updated_at }
}

/** The logged-in user's projects, most recently changed first. */
export async function listProjects(): Promise<Project[]> {
  const body = await djangoJson<ApiProject[]>(BASE)

  return body.map(toProject)
}

/** Deletes one of the user's projects. Its motions stay; they are only taken out of it. */
export async function deleteProject(uuid: string): Promise<void> {
  await djangoDelete(`${BASE}${uuid}/`)
}

/** Creates a project in the logged-in user's list. */
export async function createProject(input: { name: string; description: string }): Promise<Project> {
  const body = await djangoJson<ApiProject>(BASE, { method: 'POST', body: JSON.stringify(input) })

  return toProject(body)
}

/** Changes a project's name and short description. */
export async function updateProject(uuid: string, changes: { name: string; description: string }): Promise<Project> {
  const body = await djangoJson<ApiProject>(`${BASE}${uuid}/`, { method: 'PATCH', body: JSON.stringify(changes) })

  return toProject(body)
}
