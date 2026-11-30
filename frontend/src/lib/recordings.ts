import { DJANGO_URL, djangoDelete, djangoJson } from '@/lib/django'
import type { Recording } from '@/types'

/** A recording as the Django API returns it. */
export interface ApiRecording {
  uuid: string
  name: string
  /** the motions it is a camera of, oldest first */
  motions: { uuid: string; name: string }[]
  performer: number | null
  performer_height: number | null
  has_thumbnail: boolean
  lens_source: string
  width: number | null
  height: number | null
  fps: number | null
  duration_s: number | null
  /** how many bytes the video takes up; 0 when the file is missing */
  size_bytes: number
  created_at: string
}

const BASE = `${DJANGO_URL}/api/v1/recordings/`

/** Where a recording's preview image comes from. Needs the login cookie, so the image must send credentials. */
export function recordingThumbnailUrl(uuid: string): string {
  return `${BASE}${uuid}/thumbnail/`
}

/** Where a recording's video is played from. Needs the login cookie, so the player must send credentials. */
export function recordingVideoUrl(uuid: string): string {
  return `${BASE}${uuid}/video/`
}

function formatDuration(seconds: number) {
  // rounded to whole seconds before splitting, so 59.7 s reads 1:00, not 0:60
  const total = Math.round(seconds)
  const m = Math.floor(total / 60)
  const s = total % 60

  return `${m}:${s.toString().padStart(2, '0')}`
}

/** Maps an API recording to the shape the screens use. An upload's answer has no motions: it is in none yet. */
function toRecording(api: Pick<ApiRecording, 'uuid' | 'name'> & Partial<ApiRecording>): Recording {
  return {
    id: api.uuid,
    name: api.name || 'Untitled recording',
    motions: (api.motions ?? []).map((m) => ({ id: m.uuid, name: m.name })),
    duration: api.duration_s ? formatDuration(api.duration_s) : '—',
    camera: 'Upload',
    origin: 'upload',
    performerId: api.performer ?? null,
    performerHeight: api.performer_height ?? null,
    hasThumbnail: api.has_thumbnail ?? false,
    width: api.width ?? null,
    height: api.height ?? null,
    fps: api.fps ?? null,
    sizeBytes: api.size_bytes ?? null,
    createdAt: api.created_at,
    durationS: api.duration_s ?? null,
  }
}

/** The logged-in user's recordings, newest first. */
export async function listRecordings(): Promise<Recording[]> {
  const body = await djangoJson<ApiRecording[]>(BASE)

  return body.map((api) => toRecording(api))
}

/** One of the logged-in user's recordings. Fails for anyone else's. */
export async function getRecording(uuid: string): Promise<Recording> {
  const body = await djangoJson<ApiRecording>(`${BASE}${uuid}/`)

  return toRecording(body)
}

/**
 * Deletes one of the user's recordings with its video, which frees storage. It leaves the motions that use it;
 * refused while a motion with renders uses it.
 */
export async function deleteRecording(uuid: string): Promise<void> {
  await djangoDelete(`${BASE}${uuid}/`)
}

/** Uploads one video. Django creates the Recording for the logged-in user and returns it. */
export async function uploadRecording(file: File): Promise<Recording> {
  const form = new FormData()
  form.append('video', file)

  const body = await djangoJson<ApiRecording>(BASE, { method: 'POST', body: form })

  return toRecording(body)
}

/** Sets who a recording belongs to (null clears it) and, optionally, its own height. Leave the height out to keep it. */
export async function updateRecordingPerformer(
  uuid: string,
  changes: { performer: number | null; performer_height?: number | null },
): Promise<Recording> {
  const body = await djangoJson<ApiRecording>(`${BASE}${uuid}/`, {
    method: 'PATCH',
    body: JSON.stringify(changes),
  })

  return toRecording(body)
}
