// The per-joint quality panel's logic: which rows it has, which frame a point falls on, how the
// keyboard cursor moves, and the words read out for a cell. No React; tested in test/panel.test.ts.
import { QUALITY_LOOK, sideOf } from './appearance.ts'
import type { Side } from './appearance.ts'
import { Q, classOf } from './quality.ts'
import type { QualityClass, QualityTable } from './quality.ts'
import type { QualityFile } from './qualityFile.ts'

/** Skeleton joints top to bottom: the centre line from the head down, then the left limbs, then the right. */
export const ROW_ORDER = [
  'Head',
  'Neck',
  'Thorax',
  'Spine',
  'Hip',
  'LeftShoulder',
  'LeftElbow',
  'LeftWrist',
  'RightShoulder',
  'RightElbow',
  'RightWrist',
  'LeftHip',
  'LeftKnee',
  'LeftAnkle',
  'RightHip',
  'RightKnee',
  'RightAnkle',
]
const CENTRE_LABEL: Record<string, string> = { Head: 'Head', Neck: 'Neck', Thorax: 'Chest', Spine: 'Spine', Hip: 'Hip' }

export interface PanelRow {
  label: string
  /** the skeleton joint, as the pipeline names it (results rig_sources keys) */
  rig: string
  /** index of this joint in the parsed .bvh (the quality table's joint index) */
  jointIndex: number
  side: Side
}

/** "LeftKnee" -> "Left knee". */
export function labelOf(rig: string) {
  if (CENTRE_LABEL[rig]) return CENTRE_LABEL[rig]
  const m = rig.match(/^(Left|Right)(.+)$/)
  return m ? `${m[1]} ${m[2].toLowerCase()}` : rig
}

/** The panel's rows for a skeleton file's joints: every skeleton joint it has, the head being Neck's end site. */
export function panelRows(bvhJoints: string[]): PanelRow[] {
  const rows: PanelRow[] = []
  for (const rig of ROW_ORDER) {
    // files made since the rotations change (PR #225) have a Head joint; older ones end the Neck at the head
    const index = rig === 'Head' && !bvhJoints.includes('Head') ? bvhJoints.indexOf('NeckEnd') : bvhJoints.indexOf(rig)
    if (index >= 0) rows.push({ label: labelOf(rig), rig, jointIndex: index, side: sideOf(rig) })
  }
  return rows
}

/** The frame drawn at `x` on a panel `width` wide that shows `frames` frames side by side. */
export function frameAtX(x: number, width: number, frames: number): number {
  if (frames <= 0 || width <= 0) return 0
  return Math.min(Math.max(Math.floor((x / width) * frames), 0), frames - 1)
}

export interface Cursor {
  row: number
  frame: number
}

/** Where the panel's keyboard cursor goes for this key, or null if the key is not the panel's. */
export function moveCursor(at: Cursor, key: string, size: { rows: number; frames: number; fps: number }): Cursor | null {
  const lastRow = Math.max(size.rows - 1, 0)
  const lastFrame = Math.max(size.frames - 1, 0)
  const second = Math.max(Math.round(size.fps), 1)
  const frame = (f: number) => Math.min(Math.max(f, 0), lastFrame)
  switch (key) {
    case 'ArrowUp':
      return { row: Math.max(at.row - 1, 0), frame: at.frame }
    case 'ArrowDown':
      return { row: Math.min(at.row + 1, lastRow), frame: at.frame }
    case 'ArrowLeft':
      return { row: at.row, frame: frame(at.frame - 1) }
    case 'ArrowRight':
      return { row: at.row, frame: frame(at.frame + 1) }
    case 'PageUp':
      return { row: at.row, frame: frame(at.frame - second) }
    case 'PageDown':
      return { row: at.row, frame: frame(at.frame + second) }
    case 'Home':
      return { row: at.row, frame: 0 }
    case 'End':
      return { row: at.row, frame: lastFrame }
    default:
      return null
  }
}

const isMeasured = (q: QualityClass) => q === Q.Good || q === Q.SoSo || q === Q.Bad

/** One camera's own class for these measured joints on every frame: the worst of its errors; unknown where it saw none. */
export function cameraClasses(file: QualityFile, camera: string, sources: string[]): Uint8Array {
  const out = new Uint8Array(file.frames)
  const rows = sources.map((s) => file.per_camera_cpx[camera]?.[s]).filter((r): r is (number | null)[] => Array.isArray(r))
  const { good, bad } = file.thresholds_px
  for (let f = 0; f < file.frames; f++) {
    let worst: QualityClass = Q.Unknown
    for (const row of rows) {
      const cpx = row[f]
      if (cpx === null) continue
      const px = cpx / 100
      const cls: QualityClass = px < good ? Q.Good : px <= bad ? Q.SoSo : Q.Bad
      if (cls > worst) worst = cls
    }
    out[f] = worst
  }
  return out
}

/** The source (measured joint) whose error sets this skeleton joint's number on this frame. */
function worstSource(file: QualityFile, rig: string, frame: number): string | null {
  let best: string | null = null
  let error = -1
  for (const src of file.rig_sources[rig] ?? []) {
    if (!file.state[src]) continue
    const cpx = file.error_cpx[src][frame]
    if (cpx !== null && isMeasured(classOf(file.state[src][frame])) && cpx > error) {
      error = cpx
      best = src
    }
  }
  return best
}

const className = (q: QualityClass) => QUALITY_LOOK[q].name.toLowerCase()

/**
 * A joint's error as words. The class is decided on the exact error, the number is rounded to
 * hundredths, so at a cut-off the two could disagree ("3.00 px, good"); then it says "just under
 * 3 px" or "just over 10 px" instead.
 */
export function pxText(error: number, cls: QualityClass, thresholds: { good: number; bad: number }): string {
  if (cls === Q.Good && error >= thresholds.good) return `just under ${thresholds.good} px`
  if (cls === Q.Bad && error <= thresholds.bad) return `just over ${thresholds.bad} px`
  return `${error.toFixed(2)} px`
}

const NO_CAMERA_ERROR = 'no error from this camera (not seen confidently, or nothing was triangulated)'

/**
 * The words for one cell, read out as the cursor moves and shown beside the panel, so a cell's
 * meaning never rests on colour (SPEC done check 8): "Right knee, 12.4 s (frame 373): 7.20 px,
 * so-so; 3 of 4 cameras counted".
 */
export function readout(
  table: QualityTable | null,
  file: QualityFile | null,
  row: PanelRow,
  frame: number,
  camera: string,
  /** camera id -> the page's name for it ("Camera 2 · Left phone") */
  labels: Record<string, string> = {},
): string {
  const fps = file?.fps ?? 30
  const where = `${row.label}, ${(frame / fps).toFixed(1)} s (frame ${frame + 1})`
  if (!table || !file) return `${where}: quality not recorded`

  if (camera !== 'all') {
    const name = labels[camera] ?? camera
    const cls = cameraClasses(file, camera, file.rig_sources[row.rig] ?? [])[frame] as QualityClass
    if (cls === Q.Unknown) return `${where}, ${name}: ${NO_CAMERA_ERROR}`
    let px = -1
    for (const src of file.rig_sources[row.rig] ?? []) {
      const cpx = file.per_camera_cpx[camera]?.[src]?.[frame]
      if (cpx !== null && cpx !== undefined && cpx / 100 > px) px = cpx / 100
    }
    return `${where}, ${name}: ${pxText(px, cls, file.thresholds_px)}, ${className(cls)}`
  }

  const cls = table.jointClass(frame, row.jointIndex)
  const error = table.errorAt(frame, row.jointIndex)
  if (error === null) return `${where}: ${className(cls)}`
  const src = worstSource(file, row.rig, frame)
  const rejected = src !== null && file.state[src][frame] === 'r'
  const counted = src === null ? 0 : file.cameras.filter((c) => file.used[c]?.[src]?.[frame] === '1').length
  const note = rejected ? ' (the cameras disagreed so much it was dropped)' : ''
  return `${where}: ${pxText(error, cls, file.thresholds_px)}, ${className(cls)}${note}; ${counted} of ${file.cameras.length} cameras counted`
}

/** What the pointer is over in the 3D view. */
export type SceneTarget = { kind: 'joint'; index: number } | { kind: 'bone'; index: number }

/** The skeleton joint a .bvh joint name shows, in words ("RightAnkleEnd" reads as the right ankle). */
function jointWords(bvhName: string) {
  if (bvhName === 'NeckEnd') return 'Head'
  return labelOf(bvhName.endsWith('End') ? bvhName.slice(0, -3) : bvhName)
}

/**
 * The words for the joint or bone under the pointer in the 3D view, on this frame, so a limb's
 * colour never stands alone (SPEC done check 8): "Right knee: 7.20 px, so-so".
 */
export function sceneReadout(
  table: QualityTable | null,
  joints: string[],
  bones: [number, number][],
  target: SceneTarget,
  frame: number,
): string {
  if (target.kind === 'joint') {
    const name = jointWords(joints[target.index] ?? '')
    if (!table) return `${name}: quality not recorded`
    const cls = table.jointClass(frame, target.index)
    const error = table.errorAt(frame, target.index)
    return error === null ? `${name}: ${className(cls)}` : `${name}: ${pxText(error, cls, table.thresholds)}, ${className(cls)}`
  }
  const [a, b] = bones[target.index] ?? [0, 0]
  const words = `${jointWords(joints[a] ?? '')} to ${jointWords(joints[b] ?? '').toLowerCase()}`
  if (!table) return `${words}: quality not recorded`
  return `${words}: ${className(table.boneClass(frame, target.index))} (the worse of its two joints)`
}
