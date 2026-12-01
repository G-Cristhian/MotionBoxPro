// The cameras of a take, as the results endpoint sends them (backend/mocap_pipeline/view_cameras.py),
// and the plain geometry and words the view draws for them. No React or three.js, so it is
// tested on its own (test/cameras.test.ts).
import type { ApiMotionRecording, ApiVersionResults } from '@/lib/motions'

export type Vec3 = [number, number, number]

/** One camera's device line under its recording: its size and frame rate, as far as the recording knows them. */
export function cameraSpec(r: Pick<ApiMotionRecording, 'width' | 'height' | 'fps'>) {
  const size = r.width && r.height ? `${r.width}×${r.height}` : 'size unknown'
  const rate = r.fps ? ` · ${Math.round(r.fps)} fps` : ''

  return `${size}${rate}`
}

/** Each camera of a finished version by the recording whose video it is (the results name cameras by their video). */
export function camerasByRecording(results: ApiVersionResults | null): Map<string, ViewCamera> {
  const byRecording = new Map<string, ViewCamera>()
  for (const c of results?.cameras ?? []) {
    const video = results?.video_cameras?.[c.camera_id]
    if (video) byRecording.set(video.recording, c)
  }
  return byRecording
}

/** One camera: where it stood (metres, Y up, the skeleton's frame), which way it faced, how good its calibration was. */
export interface ViewCamera {
  index: number
  camera_id: string
  /** "Camera 1 · Front phone", or "Camera 1" when the recording is unknown */
  label: string
  position: Vec3
  /** unit vector the camera looked along */
  forward: Vec3
  /** unit vector of the top of its picture */
  up: Vec3
  hfov_deg: number
  /** picture width / height */
  aspect: number
  /** mean reprojection error of its calibration, px; null if not recorded */
  calibration_error_px: number | null
  /** under the "good" limit; null if not recorded */
  calibration_ok: boolean | null
}

export interface Pyramid {
  apex: Vec3
  /** the far rectangle: top left, top right, bottom right, bottom left */
  corners: [Vec3, Vec3, Vec3, Vec3]
  /** the tip of the small triangle that marks the top of the picture */
  upTick: Vec3
  /** every line to draw, as point pairs */
  segments: [Vec3, Vec3][]
}

const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k]
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]

/**
 * A view pyramid for the camera, `depth` metres long: its tip at the camera, its far rectangle
 * as wide and tall as the camera's picture at that distance, and a small triangle on the top edge
 * so the camera's roll can be read.
 */
export function cameraPyramid(camera: ViewCamera, depth: number): Pyramid {
  const { position, forward, up } = camera
  const right = cross(forward, up)
  const halfW = depth * Math.tan((camera.hfov_deg * Math.PI) / 360)
  const halfH = halfW / Math.max(camera.aspect, 1e-3)
  const centre = add(position, forward, depth)
  const corner = (x: number, y: number) => add(add(centre, right, x * halfW), up, y * halfH)
  const corners: [Vec3, Vec3, Vec3, Vec3] = [corner(-1, 1), corner(1, 1), corner(1, -1), corner(-1, -1)]
  const upTick = add(centre, up, halfH * 1.45)
  const tickLeft = corner(-0.35, 1)
  const tickRight = corner(0.35, 1)

  return {
    apex: position,
    corners,
    upTick,
    segments: [
      ...corners.map((c): [Vec3, Vec3] => [position, c]),
      ...corners.map((c, i): [Vec3, Vec3] => [c, corners[(i + 1) % 4]]),
      [tickLeft, upTick],
      [upTick, tickRight],
    ],
  }
}

/** How the scene marks a camera: fine, to check (at or over the limit), or never measured. */
export function cameraMark(camera: ViewCamera): 'ok' | 'check' | 'unknown' {
  if (camera.calibration_ok === null || camera.calibration_error_px === null) return 'unknown'
  return camera.calibration_ok ? 'ok' : 'check'
}

/**
 * The error as text, with one decimal unless that would contradict the rule (2.96 shown as "3.0"
 * beside "good", or 3.04 as "3.0" beside "over 3"); then as many decimals as it takes, up to 3.
 */
function errorText(error: number, goodPx: number) {
  for (let digits = 1; digits < 3; digits++) {
    const shown = Number(error.toFixed(digits))
    const contradicts = error < goodPx ? shown >= goodPx : error > goodPx && shown <= goodPx
    if (!contradicts) return error.toFixed(digits)
  }
  return error.toFixed(3)
}

/** The words shown with a camera, so its state never rests on colour: "1.2 px, good" or "Check: 4.8 px, over 3 px". */
export function cameraNote(camera: ViewCamera, goodPx: number): string {
  const error = camera.calibration_error_px
  if (error === null || camera.calibration_ok === null) return 'error not recorded'
  if (camera.calibration_ok) return `${errorText(error, goodPx)} px, good`
  return error === goodPx
    ? `Check: ${error.toFixed(1)} px, at the ${goodPx} px limit`
    : `Check: ${errorText(error, goodPx)} px, over ${goodPx} px`
}

/** The box around the skeleton and every camera, for framing the starting view. */
export function sceneBox(
  skeleton: { min: number[]; max: number[] },
  cameras: ViewCamera[] | null,
): { min: number[]; max: number[] } {
  const min = [...skeleton.min]
  const max = [...skeleton.max]
  for (const camera of cameras ?? []) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], camera.position[k])
      max[k] = Math.max(max[k], camera.position[k])
    }
  }

  return { min, max }
}
