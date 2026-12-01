// The per-camera 2D view's data (desktop port SPEC done check 13): each camera's points on a skeleton frame,
// classed by how sure the pose model was, where the 3D joint lands back in that camera's picture, and the
// moment in that camera's video. The file is the server's points_files.py layout (format 1). No React;
// tested in test/points2d.test.ts.

export type XY = [number, number] | [null, null]

export interface CameraPoints {
  id: string
  width: number
  height: number
  fps: number
  /** this camera's clap, s from the start of its video */
  clap_time_s: number
  /** [frame][joint]: where the pose model placed the joint, image pixels */
  detected: XY[][]
  /** [frame][joint]: how sure it was, 0 to 1; null where it placed nothing */
  confidence: (number | null)[][]
  /** [frame][joint]: where the 3D joint lands in this camera's picture */
  reprojected: XY[][]
}

export interface Points2dFile {
  format: 1
  fps: number
  /** [frame]: s from the clap on the shared clock */
  times: number[]
  /** MediaPipe names, as LEFT_WRIST */
  joints: string[]
  /** the pipeline's cut: points less sure than this were not used for the 3D joints */
  min_confidence: number
  cameras: CameraPoints[]
}

/** Confidence at or above this reads as "sure". Our choice for the view; the pipeline's own cut is min_confidence. */
export const SURE = 0.8

export type PointClass = 'sure' | 'used' | 'unsure'

/** sure: at or over SURE; used: at or over the pipeline's cut; unsure: found but too unsure to be used. */
export function pointClass(confidence: number, minConfidence: number): PointClass {
  if (confidence >= SURE) return 'sure'
  if (confidence >= minConfidence) return 'used'
  return 'unsure'
}

/** "LEFT_WRIST" as "Left wrist". */
export function jointLabel(name: string): string {
  const words = name.toLowerCase().split('_')
  return words.map((w, i) => (i === 0 ? w[0].toUpperCase() + w.slice(1) : w)).join(' ')
}

/** A loaded file's shape, checked against the skeleton: null when it fits, else why not, in words. */
export function checkPoints2dFile(data: unknown, frames: number): string | null {
  const f = data as Partial<Points2dFile> | null
  if (!f || typeof f !== 'object' || f.format !== 1) return 'the camera points file has an unknown layout'
  if (!Array.isArray(f.times) || !Array.isArray(f.joints) || !Array.isArray(f.cameras)) {
    return 'the camera points file is incomplete'
  }
  if (f.times.length !== frames) return `the camera points cover ${f.times.length} frames but the skeleton has ${frames}`
  for (const c of f.cameras) {
    if (!Array.isArray(c.detected) || c.detected.length !== frames || !Array.isArray(c.confidence)) {
      return 'the camera points file is incomplete'
    }
  }
  return null
}

/**
 * The moment in a camera's own video for a time on the skeleton's player (s from its first frame): the shared
 * clock starts times[0] after the clap, and the clap is clap_time_s into that video.
 */
export function videoTime(file: Points2dFile, camera: CameraPoints, playerTime: number): number {
  return playerTime + (file.times[0] ?? 0) + camera.clap_time_s
}

export interface DrawnPoint {
  joint: string
  x: number
  y: number
  confidence: number
  cls: PointClass
  /** where the 3D joint lands, when it has a position */
  rx: number | null
  ry: number | null
  /** the gap between the two, px; null without a 3D position */
  gap: number | null
}

/** The points one camera placed on a frame, and the joints it placed nowhere. */
export function pointsAt(file: Points2dFile, camera: CameraPoints, frame: number): { points: DrawnPoint[]; missing: string[] } {
  const f = Math.min(Math.max(frame, 0), file.times.length - 1)
  const points: DrawnPoint[] = []
  const missing: string[] = []
  file.joints.forEach((joint, j) => {
    const [x, y] = camera.detected[f]?.[j] ?? [null, null]
    const conf = camera.confidence[f]?.[j] ?? null
    if (x === null || y === null || conf === null) {
      missing.push(joint)
      return
    }
    const [rx, ry] = camera.reprojected[f]?.[j] ?? [null, null]
    const gap = rx === null || ry === null ? null : Math.hypot(x - rx, y - ry)
    points.push({ joint, x, y, confidence: conf, cls: pointClass(conf, file.min_confidence), rx, ry, gap })
  })
  return { points, missing }
}

/**
 * How the video's picture sits in a box of this size with object-fit: contain: its scale and offset, so image
 * pixels can be drawn over it.
 */
export function containFit(imageW: number, imageH: number, boxW: number, boxH: number) {
  if (imageW <= 0 || imageH <= 0 || boxW <= 0 || boxH <= 0) return { scale: 0, dx: 0, dy: 0 }
  const scale = Math.min(boxW / imageW, boxH / imageH)
  return { scale, dx: (boxW - imageW * scale) / 2, dy: (boxH - imageH * scale) / 2 }
}

/** The point nearest to (x, y) in image pixels within `radius`, for the read-out under the pointer. */
export function nearestPoint(points: DrawnPoint[], x: number, y: number, radius: number): DrawnPoint | null {
  let best: DrawnPoint | null = null
  let bestD = radius
  for (const p of points) {
    const d = Math.hypot(p.x - x, p.y - y)
    if (d <= bestD) {
      best = p
      bestD = d
    }
  }
  return best
}

/** A point in words: "Left wrist: 87% sure, the 3D joint lands 6 px away". */
export function pointText(p: DrawnPoint): string {
  const sure = `${Math.round(p.confidence * 100)}% sure`
  const used = p.cls === 'unsure' ? ', too unsure to be used' : ''
  const gap = p.gap === null ? ', no 3D position' : `, the 3D joint lands ${p.gap.toFixed(0)} px away`
  return `${jointLabel(p.joint)}: ${sure}${used}${gap}`
}

/** What to do with a camera's video so it shows the moment the points are drawn for. */
export type SyncAction = { kind: 'none' } | { kind: 'seek'; time: number } | { kind: 'rate'; rate: number }

/** Past this a playing video jumps; under it, it catches up by playing a little faster or slower. */
export const JUMP_S = 1
/** The most a jump is aimed ahead of the player, to allow for how long jumps take on this video. */
const MAX_LEAD_S = 5
/** The fastest and slowest a playing video is run to catch up, and how hard it is pushed per second off. */
const RATE_MIN = 0.5
const RATE_MAX = 2
const RATE_GAIN = 2

/**
 * How to keep a video at `target` (scan of the 2D view, F2 and flag A: a seek on every 0.15 s of drift never
 * settled on a slow video, and anything under 0.15 s was never corrected). Nothing while a seek is under way
 * (a new one would abort it). Paused: jump to the exact moment once it is off by half a frame. Playing: off by
 * more than JUMP_S, jump ahead by as long as the last jump took, so it lands where the player will be; otherwise
 * play faster or slower until the gap closes, which a viewer barely sees, and at normal speed within half a frame.
 */
export function syncAction(s: {
  playing: boolean
  seeking: boolean
  current: number
  target: number
  fps: number
  /** how long the video's last jump took, s */
  seekDelay: number
  rate: number
}): SyncAction {
  if (s.seeking) return { kind: 'none' }
  const gap = s.target - s.current
  const halfFrame = 0.5 / (s.fps > 0 ? s.fps : 30)
  if (!s.playing) return Math.abs(gap) > halfFrame ? { kind: 'seek', time: s.target } : { kind: 'none' }
  // ahead by the last jump's time, up to MAX_LEAD_S: a jump that takes longer than JUMP_S must still land in front
  if (Math.abs(gap) > JUMP_S) return { kind: 'seek', time: s.target + Math.min(Math.max(s.seekDelay, 0), MAX_LEAD_S) }
  const rate = Math.abs(gap) <= halfFrame ? 1 : Math.min(RATE_MAX, Math.max(RATE_MIN, 1 + gap * RATE_GAIN))
  return Math.abs(rate - s.rate) < 0.01 ? { kind: 'none' } : { kind: 'rate', rate }
}

/**
 * Whether to send a camera's video to the moment syncAction asked for, and what to remember as the last one sent.
 * Never past the video's end (an ended video restarts from 0 on play), and a paused video is not sent to the
 * moment it was just sent to again (a browser may report a time a little off the one asked for). That memory
 * lasts only while the player stays paused: once it plays, the video moves on, so the same moment asked for again
 * later is a new jump (Big view scan, 2026-11-30, item 1: the videos stayed seconds behind after a repeated jump).
 */
export function seekToSend(
  action: SyncAction,
  s: { playing: boolean; lastSeek: number | null; end: number },
): { send: number | null; lastSeek: number | null } {
  const last = s.playing ? null : s.lastSeek
  if (action.kind === 'seek' && action.time < s.end && !(!s.playing && last === action.time)) {
    return { send: action.time, lastSeek: action.time }
  }
  return { send: null, lastSeek: last }
}
