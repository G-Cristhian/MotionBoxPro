import { ApiError, DJANGO_URL, djangoDelete, djangoJson, errorMessage, reportSessionLost, SOMETHING_WENT_WRONG } from '@/lib/django'
import type { ApiGlance } from '@/features/results/glance'
import type { QualitySummary } from '@/features/results/summary'
import type { Accent, Motion } from '@/types'
import type { ViewCamera } from '@/features/results/cameras'
import type { RenderSettings } from '@/features/motions/renderSettings'

/** A performer, as a motion lists them. */
export interface ApiPerformerRef {
  id: number
  full_name: string
  height_m: number | null
}

/** One camera of a motion: a recording the motion uses. `uuid` is the link's; `recording` is the recording's. */
export interface ApiMotionRecording {
  uuid: string
  recording: string
  name: string
  camera_slot: number
  width: number | null
  height: number | null
  fps: number | null
  duration_s: number | null
}

/** One output of a motion: a pipeline run, or a manual edit of one. */
export interface ApiMotionVersion {
  uuid: string
  number: number
  source: string
  label: string
  pose_model: string
  /** what "More settings" chose for this render (backend render_settings.py); the defaults for older renders */
  settings: RenderSettings
  /** the performer height the render used, m */
  height_m: number | null
  status: string
  /** the pipeline stage a render is in or ended in ("detecting"), and its label; null before it starts */
  stage: string | null
  stage_label: string | null
  /** how far the render has got: per camera, its detection count and state (backend progress.py) */
  progress: RenderProgressData | null
  /** Cancel was pressed; a running render stops within a few seconds */
  cancel_requested: boolean
  /** why the render failed, when it did, with server paths taken out */
  error: string
  /** a failed render's last printed lines, without server paths or tracebacks; empty otherwise */
  log_tail: string[]
  /** from the version's out3d.json once it is done; null before */
  fps: number | null
  frame_count: number | null
  duration_s: number | null
  created_at: string
  /**
   * while the version waits for one of the server's render slots: its place in the server-wide line,
   * 1 = next to start. null once it has a slot (or never needed one)
   */
  queue_position: number | null
}

/** One camera's detection, as the render reports it. */
export interface CameraProgress {
  slot: number
  /** the video's file name */
  name: string
  state: 'waiting' | 'detecting' | 'done' | 'reused' | 'failed' | 'cancelled'
  /** frames done so far and in all; null until known */
  frame: number | null
  total: number | null
  /** the reason a camera failed, without server paths */
  detail: string
}

export interface RenderProgressData {
  stage: string | null
  cameras: CameraProgress[]
}

/** A version's log for the log panel (GET .../versions/<n>/log/). */
export interface ApiVersionLog {
  number: number
  status: string
  /** true while the render waits or runs: more lines are coming */
  running: boolean
  lines: string[]
}

/** A motion as the Django API returns it. */
export interface ApiMotion {
  uuid: string
  name: string
  /** The projects the motion is in: none, one, or several */
  projects: { uuid: string; name: string }[]
  /** draft until the pipeline has run; then the status of its latest run */
  status: string
  recording_count: number
  /** The cameras: the recordings the motion uses, by camera slot */
  recordings: ApiMotionRecording[]
  /** The motion's performer as a list (empty or one); kept for older pages */
  performers: ApiPerformerRef[]
  /** Who performs in the motion, for every camera; null when none is chosen */
  performer: ApiPerformerRef | null
  /** The motion's own height in metres, used when it has no performer */
  performer_height: number | null
  /** The height a render would use (the performer's, or the motion's own); null when there is none */
  render_height: { height_m: number } | null
  /** The motion's outputs, oldest first */
  versions: ApiMotionVersion[]
  created_at: string
  updated_at: string
}

export const MOTION_STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

/**
 * A status in plain words. A status this list does not know yet (say "cancelled") is still shown,
 * as its own word with a capital letter, so a new server status never reads as blank or "undefined".
 */
export function motionStatusLabel(status: string | null | undefined): string {
  if (!status) return 'Unknown'
  const known = MOTION_STATUS_LABEL[status]
  if (known) return known
  const words = status.replace(/[_-]+/g, ' ').trim()

  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Unknown'
}

/** Labels for a version's source and pose model, matching the backend's choices. */
export const SOURCE_LABEL: Record<string, string> = { pipeline: 'Pipeline', manual: 'Manual edit' }
export const POSE_LABEL: Record<string, string> = { mediapipe: 'MediaPipe', rtmpose: 'RTMPose' }

/** "v2 · MediaPipe" for a render (tab mock-ups, 2026-11-30); "v3 · Manual edit" for an edit */
export function versionLabel(version: Pick<ApiMotionVersion, 'number' | 'source' | 'pose_model'>): string {
  const pose = version.source === 'pipeline' && POSE_LABEL[version.pose_model] ? ` · ${POSE_LABEL[version.pose_model]}` : ''
  const source = version.source === 'pipeline' && pose ? '' : ` · ${SOURCE_LABEL[version.source] ?? version.source}`
  return `v${version.number}${source}${pose}`
}

const BASE = `${DJANGO_URL}/api/v1/motions/`
const ACCENTS: Accent[] = ['purple', 'blue', 'pink', 'orange', 'amber']

/** The length of the newest finished render, as m:ss; empty when no render has finished. */
function latestDuration(versions: ApiMotionVersion[]): string {
  const done = versions.filter((v) => v.status === 'done' && v.duration_s != null)
  const seconds = done.length ? Math.round(done[done.length - 1].duration_s ?? 0) : null
  if (seconds == null) return ''

  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** Maps an API motion to the card shape the lists use. Duration and source come later, from the pipeline. */
function toMotion(api: ApiMotion): Motion {
  // the accent comes from the id, so a motion keeps its colour between visits
  const seed = Array.from(api.uuid).reduce((sum, c) => sum + c.charCodeAt(0), 0)

  return {
    id: api.uuid,
    name: api.name,
    projects: api.projects.map((p) => ({ id: p.uuid, name: p.name })),
    // the length of its latest finished render; empty until one has finished
    duration: latestDuration(api.versions ?? []),
    source: 'ai',
    accent: ACCENTS[seed % ACCENTS.length],
    pose: 'stand',
    status: api.status,
    createdAt: api.created_at,
    // a render is an edit too, and makes no change to the motion's own updated_at
    lastEdited: [api.updated_at, ...(api.versions ?? []).map((v) => v.created_at)].reduce((a, b) =>
      new Date(b).getTime() > new Date(a).getTime() ? b : a,
    ),
  }
}

/** The motions that are in the given project. */
export function motionsInProject(motions: Motion[], projectId: string): Motion[] {
  return motions.filter((m) => m.projects.some((p) => p.id === projectId))
}

/** The logged-in user's motions, newest first. */
export async function listMotions(): Promise<Motion[]> {
  const body = await djangoJson<ApiMotion[]>(BASE)

  return body.map(toMotion)
}

/**
 * One of the logged-in user's motions, with its projects, cameras and performers. Fails for anyone else's,
 * and when `signal` aborts first (e.g. AbortSignal.timeout).
 */
export async function getMotion(uuid: string, signal?: AbortSignal): Promise<ApiMotion> {
  return djangoJson<ApiMotion>(`${BASE}${uuid}/`, { signal })
}

/** Creates a motion. With a projectId it goes into that project; with null it goes into none. */
export async function createMotion(input: { name: string; projectId: string | null }): Promise<Motion> {
  const body = await djangoJson<ApiMotion>(BASE, {
    method: 'POST',
    body: JSON.stringify({ name: input.name, project: input.projectId }),
  })

  return toMotion(body)
}

/** One finished render as the "Compare versions" table shows it (GET .../compare/, SPEC-wave2.md item 8). */
export interface ApiCompareRow {
  uuid: string
  number: number
  pose_model: string
  settings: RenderSettings
  glance: ApiGlance | null
}

/** The motion's finished renders, oldest first, with their settings and at-a-glance numbers. */
export async function listCompareRows(motionUuid: string, signal?: AbortSignal): Promise<ApiCompareRow[]> {
  return djangoJson<ApiCompareRow[]>(`${BASE}${motionUuid}/compare/`, { signal })
}

/** A calibration a render of a motion can reuse (GET .../calibrations/, SPEC-wave2.md item 7). */
export interface ApiReusableCalibration {
  uuid: string
  /** '"Arm raise" version 5' */
  label: string
  same_motion: boolean
  number: number
  pose_model: string
  created_at: string
  /** the worst camera's calibration error, px; null when unknown */
  worst_error_px: number | null
  /** the source take's cameras in order */
  cameras: string[] | null
  height_m: number | null
  /** false when it fits the cameras but can't be reused (made at another height); why_not says why */
  usable: boolean
  why_not: string
}

export interface ApiReusableCalibrations {
  calibrations: ApiReusableCalibration[]
  /** false when a video's size is unknown, so nothing can be matched */
  sizes_known: boolean
}

/** The user's finished renders whose calibration fits this motion's cameras (same count and video sizes), newest first. */
export async function listReusableCalibrations(motionUuid: string): Promise<ApiReusableCalibrations> {
  return djangoJson<ApiReusableCalibrations>(`${BASE}${motionUuid}/calibrations/`)
}

/** AbortSignal.timeout(ms), or the same made with an AbortController on browsers without it (before iOS 16). */
function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), ms)
  return controller.signal
}

/**
 * The sync sound (the chirp a render listens for when its sync signal is "chirp"), as a local object URL to play
 * or download. Free it when done.
 */
export async function loadSyncSound(): Promise<string> {
  // a server that never answers must not leave "Loading..." up for good (scan 4, F3)
  // AbortSignal.timeout only exists from iOS 16 (Safari 16), and the public /sync-sound page is often opened on an
  // older spare phone (scan 259, F2), so build the same signal by hand where it is missing
  const signal = timeoutSignal(30_000)
  const timedOut = () => new ApiError('The server did not answer within 30 seconds. Try again.')
  let response: Response
  try {
    response = await fetch(`${DJANGO_URL}/api/v1/sync-sound/`, { credentials: 'include', signal })
  } catch {
    throw signal.aborted ? timedOut() : new ApiError(SOMETHING_WENT_WRONG)
  }
  // no sign-in needed (issue #259), so a 401 or 403 here does not mean the login has ended
  if (!response.ok) {
    throw new ApiError(`Could not load the sync sound (HTTP ${response.status})`, response.status)
  }
  // the body can fail too (a dropped connection): the same plain message, not the browser's own (scan 4, F5)
  try {
    return URL.createObjectURL(await response.blob())
  } catch {
    throw signal.aborted ? timedOut() : new ApiError(SOMETHING_WENT_WRONG)
  }
}

/**
 * Puts the motion's cameras in this order (recording uuids), the first being the reference camera. Only while the
 * motion has no versions. Returns the motion.
 */
export async function setCameraOrder(motionUuid: string, recordings: string[]): Promise<ApiMotion> {
  return djangoJson<ApiMotion>(`${BASE}${motionUuid}/camera-order/`, {
    method: 'PUT',
    body: JSON.stringify({ recordings }),
  })
}

/**
 * Sets who performs in the motion, for every camera at once: a performer, or none with the motion's own height.
 * With a performer the motion's own height is kept as it was (Gianni, 2026-11-29: "a performer per motion").
 */
export async function setMotionPerformer(
  motionUuid: string,
  choice: { performer: number | null; performer_height?: number | null },
): Promise<ApiMotion> {
  return djangoJson<ApiMotion>(`${BASE}${motionUuid}/performer/`, {
    method: 'PUT',
    body: JSON.stringify(choice),
  })
}

/** Deletes one of the user's motions with its renders; its recordings stay. Refused while a render waits or runs. */
export async function deleteMotion(uuid: string): Promise<void> {
  await djangoDelete(`${BASE}${uuid}/`)
}

/** Gives one of the user's motions a new name. */
export async function renameMotion(uuid: string, name: string): Promise<Motion> {
  const body = await djangoJson<ApiMotion>(`${BASE}${uuid}/`, { method: 'PATCH', body: JSON.stringify({ name }) })

  return toMotion(body)
}

/** Takes the motion out of one project. The motion and its other projects stay. */
export async function removeMotionFromProject(motionUuid: string, projectUuid: string): Promise<void> {
  await djangoDelete(`${BASE}${motionUuid}/projects/${projectUuid}/`)
}

/** Deletes one render (version) of a motion, whatever its result. Refused while it waits or runs. */
export async function deleteVersion(motionUuid: string, number: number): Promise<void> {
  await djangoDelete(`${BASE}${motionUuid}/versions/${number}/`)
}

/**
 * Renders the motion as a new version with the given pose model. Answers at once; the version's
 * status (queued, running, done or failed) says how the render is going.
 */
export async function startRendering(
  motionUuid: string,
  poseModel: string,
  settings?: RenderSettings,
  /** the recordings, in camera order, the per-camera settings were filled for; the server refuses an older order */
  cameras?: string[],
): Promise<void> {
  const sent = settings ? { ...settings, ...(cameras ? { cameras } : {}) } : null
  await djangoJson(`${BASE}${motionUuid}/versions/`, {
    method: 'POST',
    body: JSON.stringify(sent ? { pose_model: poseModel, settings: sent } : { pose_model: poseModel }),
  })
}

/**
 * The skeleton (.bvh) of one finished version, as a local object URL the viewer can play. It is
 * fetched with the login cookie, which the viewer's own loader cannot send. Free it when done.
 */
export async function loadVersionBvh(motionUuid: string, number: number): Promise<string> {
  const response = await fetch(`${BASE}${motionUuid}/versions/${number}/bvh/`, { credentials: 'include' })
  if (!response.ok) throw new Error(`Could not load the skeleton (HTTP ${response.status})`)

  return URL.createObjectURL(await response.blob())
}

/**
 * The skeleton (.bvh) of one finished version, as text. Throws an ApiError whose status is undefined
 * when the server did not answer, so the page can tell "unreachable" from "missing".
 */
export async function loadVersionBvhText(motionUuid: string, number: number, signal?: AbortSignal): Promise<string> {
  let response: Response
  try {
    response = await fetch(`${BASE}${motionUuid}/versions/${number}/bvh/`, { credentials: 'include', signal })
  } catch (err) {
    if (signal?.aborted) throw err
    throw new ApiError(SOMETHING_WENT_WRONG)
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) reportSessionLost()
    throw new ApiError(`Could not load the skeleton (HTTP ${response.status})`, response.status)
  }

  return response.text()
}

/** What the take results view needs about one version besides its skeleton (GET .../versions/<n>/results/). */
/**
 * A render kept with a calibration error over the limit (backend views.calibration_warning, issue #191). kind "mean":
 * the cameras' average is over it (the pipeline's flag); "camera": one camera is, though the average is not. Errors
 * in px, null when a camera's error was not a number.
 */
export interface ApiCalibrationWarning {
  kind: 'mean' | 'camera'
  mean_px: number | null
  worst_px: number | null
  /** "Camera 2 · Left phone"; null without numbers */
  worst_camera: string | null
  /** the limit the render was judged by */
  limit_px: number
  /** the render reused an earlier calibration */
  reused: boolean
  /** a camera without iPhone lens data took its field of view from More settings; null when not recorded */
  fov_used: boolean | null
}

export interface ApiVersionResults {
  number: number
  status: string
  /** the pipeline step a running version is on, and its label ("Triangulating") */
  stage: string | null
  stage_label: string | null
  error: string
  fps: number | null
  frame_count: number | null
  duration_s: number | null
  /** where each camera stood; null when the version has none to show, with the reason in cameras_problem */
  cameras: ViewCamera[] | null
  cameras_problem: string | null
  /** a camera's calibration error at or over this (px) is marked "check" */
  calibration_good_px: number
  /** joint colour cut-offs, px: good under `good`, bad over `bad` */
  thresholds_px: { good: number; bad: number }
  /** true when the version has a stored per-frame quality file (GET .../quality/) */
  has_quality: boolean
  /** why it has none, in words for the page; null when it has one or is not finished */
  quality_reason: string | null
  /** the pipeline's whole-take summary (metrics quality.summary); null for versions without one */
  quality_summary: QualitySummary | null
  /** skeleton joint -> the measured (MediaPipe) joints it is made from */
  rig_sources: Record<string, string[]>
  /** the desktop tester's at-a-glance numbers (backend views.glance); null unless the version is done with metrics */
  glance: ApiGlance | null
  /** set when a finished render's calibration error is over the limit (backend views.calibration_warning, #191) */
  calibration_warning: ApiCalibrationWarning | null
  /** true when the version has its per-camera 2D points stored (GET .../points2d/) */
  has_points2d: boolean
  /** why it has none, in words for the page; null when it has them or is not finished */
  points2d_reason: string | null
  /** camera id (its video's file name) -> the recording whose video it is; a name two recordings share is left out */
  video_cameras: Record<string, { recording: string; slot: number; label: string }>
}

/**
 * The per-frame quality file of one finished version, parsed but not yet checked (the page checks it
 * against the skeleton with checkQualityFile). The server sends it gzip-encoded; the browser unpacks
 * it. Throws an ApiError whose status is undefined when the server did not answer.
 */
export async function getVersionQuality(motionUuid: string, number: number, signal?: AbortSignal): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(`${BASE}${motionUuid}/versions/${number}/quality/`, { credentials: 'include', signal })
  } catch (err) {
    if (signal?.aborted) throw err
    throw new ApiError(SOMETHING_WENT_WRONG)
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) reportSessionLost()
    throw new ApiError(`HTTP ${response.status}`, response.status)
  }
  try {
    return await response.json()
  } catch (err) {
    if (signal?.aborted) throw err
    throw new ApiError('the file the server sent is not valid JSON', response.status)
  }
}

/**
 * Stops a waiting or running render (POST .../versions/<n>/cancel/). A waiting one is cancelled at once; a
 * running one within a few seconds. Answers the motion as it is now.
 */
export async function cancelRender(motionUuid: string, number: number): Promise<ApiMotion> {
  return djangoJson<ApiMotion>(`${BASE}${motionUuid}/versions/${number}/cancel/`, { method: 'POST' })
}

/** One remark of the video check: a problem stops the render, a warning is worth fixing, info is only said. */
export interface CheckNote {
  level: 'problem' | 'warning' | 'info'
  text: string
}

/** The video check's answer (POST /motions/<uuid>/check/, backend video_check.py). */
export interface ApiVideoCheck {
  verdict: 'ok' | 'warnings' | 'problems'
  /** what was listened for: the clap, or the played chirp */
  signal: 'clap' | 'chirp'
  summary: string
  videos: {
    slot: number
    name: string
    file: string
    readable: boolean
    width: number | null
    height: number | null
    fps: number | null
    duration_s: number | null
    clap_s: number | null
    /** the time is the one typed under More settings, not found from the sound */
    typed?: boolean
    /** "iPhone 16 Pro Max, 25 mm lens", when the file says */
    lens: string | null
    notes: CheckNote[]
  }[]
  across: CheckNote[]
  /** how long the check took on the server */
  seconds: number
}

/** Checks the motion's videos before a render: sizes, frame rates, lengths, lens and clap. Takes seconds. */
/**
 * The video check, listening as the next render will: with the clap loudness, sync signal and typed clap times
 * from "More settings" (SPEC-wave2.md item 3); the defaults when none are given.
 */
export async function checkVideos(
  motionUuid: string,
  settings?: Pick<RenderSettings, 'clap_loudness' | 'sync_signal' | 'clap_times'>,
): Promise<ApiVideoCheck> {
  return djangoJson<ApiVideoCheck>(`${BASE}${motionUuid}/check/`, {
    method: 'POST',
    body: JSON.stringify(settings ?? {}),
  })
}

/** What one version's render printed so far, without server paths or tracebacks. */
export async function getVersionLog(motionUuid: string, number: number, signal?: AbortSignal): Promise<ApiVersionLog> {
  return djangoJson<ApiVersionLog>(`${BASE}${motionUuid}/versions/${number}/log/`, { signal })
}

/**
 * The per-camera 2D points of one finished version, parsed but not yet checked (points2d.ts checkPoints2dFile).
 * Sent gzip-encoded; the browser unpacks it.
 */
export async function getVersionPoints2d(motionUuid: string, number: number, signal?: AbortSignal): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(`${BASE}${motionUuid}/versions/${number}/points2d/`, { credentials: 'include', signal })
  } catch (err) {
    if (signal?.aborted) throw err
    throw new ApiError(SOMETHING_WENT_WRONG)
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) reportSessionLost()
    throw new ApiError(`HTTP ${response.status}`, response.status)
  }
  try {
    return await response.json()
  } catch (err) {
    if (signal?.aborted) throw err
    throw new ApiError('the file the server sent is not valid JSON', response.status)
  }
}

/** The results view's data for one version, whatever its status. Fails (404) for an unknown version or someone else's motion. */
export async function getVersionResults(motionUuid: string, number: number): Promise<ApiVersionResults> {
  return djangoJson<ApiVersionResults>(`${BASE}${motionUuid}/versions/${number}/results/`)
}

/** Puts the motion into a project. A motion can be in several. */
export async function addMotionToProject(motionUuid: string, projectUuid: string): Promise<void> {
  await djangoJson(`${BASE}${motionUuid}/projects/`, {
    method: 'POST',
    body: JSON.stringify({ project: projectUuid }),
  })
}

/**
 * Sets which of the user's recordings the motion uses, all at once: zero to four. Recordings that stay keep
 * their camera slot; the rest are added or taken out.
 */
export async function setMotionRecordings(motionUuid: string, recordingUuids: string[]): Promise<void> {
  await djangoJson(`${BASE}${motionUuid}/recordings/`, {
    method: 'PUT',
    body: JSON.stringify({ recordings: recordingUuids }),
  })
}

/** One recording to move; null/omitted source means loose or already in the destination. */
export interface MotionRecordingMoveItem {
  recording: string
  source?: string | null
}

/** Moves the whole selection atomically, keeping the destination's existing recordings. */
export async function moveMotionRecordings(
  destinationUuid: string,
  items: MotionRecordingMoveItem[],
): Promise<ApiMotion> {
  try {
    return await djangoJson<ApiMotion>(`${BASE}${destinationUuid}/recordings/move/`, {
      method: 'POST',
      body: JSON.stringify({ items }),
    })
  } catch (error) {
    if ((error instanceof ApiError && error.status === undefined) || error instanceof TypeError) {
      throw new Error('Could not confirm the move. Refresh to check where the recordings are, then try again.')
    }
    throw error
  }
}

/** The files a finished version can be downloaded as (the server's export address). */
/** the Export panel's format picker id: the page header's "Export take" button opens the Export tab and focuses it */
export const EXPORT_FORMAT_ID = 'export-format'

export const EXPORT_FORMATS = [
  // units and axes as the pipeline writes them: bvh_writer.py (centimetres) and io.save_pose3d_json (metres)
  { value: 'bvh', label: 'BVH: skeleton animation (cm, Y up)' },
  { value: 'json', label: 'JSON: 3D joint positions (m, Y up)' },
  { value: 'csv', label: 'CSV: joint positions table (m, Y up)' },
] as const
export type ExportFormat = (typeof EXPORT_FORMATS)[number]['value']

/** The file name the server would give, for when its header can't be read: walk-v2.bvh */
export function exportFileName(motionName: string, number: number, format: ExportFormat): string {
  const slug = motionName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[-\s]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
  return `${slug || 'motion'}-v${number}.${format}`
}

/** The file name in a Content-Disposition header, if it has one. */
function fileNameFrom(header: string | null): string | null {
  const match = header?.match(/filename="([^"]+)"/)
  return match ? match[1] : null
}

/**
 * Downloads one finished version as a file and saves it in the browser. The request carries the
 * login cookie, which a plain link to another origin would not, so the file is fetched first and
 * then saved under the name the server chose (fallback: exportFileName). Returns that name.
 * Throws an Error with a readable message: server unreachable, signed out, or the server's reason.
 */
export async function downloadVersionExport(
  motionUuid: string,
  motionName: string,
  number: number,
  format: ExportFormat,
): Promise<string> {
  let response: Response
  try {
    response = await fetch(`${BASE}${motionUuid}/versions/${number}/export/${format}/`, { credentials: 'include' })
  } catch {
    throw new Error(SOMETHING_WENT_WRONG)
  }
  if (response.status === 401 || response.status === 403) {
    // the same as every other call: the app goes back to the sign-in page if the login has ended
    reportSessionLost()
    throw new Error('You are signed out. Sign in again to export.')
  }
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null)
    throw new Error(errorMessage(body, response.status))
  }

  const name = fileNameFrom(response.headers.get('Content-Disposition')) ?? exportFileName(motionName, number, format)
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  // give the browser a moment to start the download before the data is freed
  setTimeout(() => URL.revokeObjectURL(url), 1000)

  return name
}
