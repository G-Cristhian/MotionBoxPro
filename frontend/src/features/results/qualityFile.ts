// The per-frame joint quality file the pipeline writes (out3d.quality.json, format 2; layout in
// backend/mocap_pipeline/quality.py), and the check that it fits the skeleton being shown. No
// React; tested in test/qualityFile.test.ts.

/** out3d.quality.json, format 2. Errors are whole hundredths of a pixel, for display; null where there is none. */
export interface QualityFile {
  format: 2
  fps: number
  frames: number
  thresholds_px: { good: number; bad: number }
  /** MediaPipe joint names */
  joints: string[]
  cameras: string[]
  /** skeleton joint -> the MediaPipe joints it is made from */
  rig_sources: Record<string, string[]>
  /** true when the per-camera errors were rebuilt from an older run, which makes the file approximate */
  rebuilt: boolean
  /**
   * per joint, one letter per frame, classed by the pipeline on the exact error: g good, s so-so,
   * b bad, r rejected (the cameras disagreed so much the joint was dropped), f filled in, u untracked
   */
  state: Record<string, string>
  /** per joint, the mean error over the views tried */
  error_cpx: Record<string, (number | null)[]>
  /** per camera, per joint, that camera's error */
  per_camera_cpx: Record<string, Record<string, (number | null)[]>>
  /** per camera, per joint, one character per frame: 1 counted, 0 seen but not counted, - no error */
  used: Record<string, Record<string, string>>
}

export type QualityCheck = { ok: true; file: QualityFile } | { ok: false; reason: string }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Accepts the file only if it can be drawn against a skeleton of `frames` frames: format 2, the
 * same frame count, and every row that long. A mismatch would shift colours against the motion.
 */
export function checkQualityFile(data: unknown, frames: number): QualityCheck {
  if (!isObject(data)) return { ok: false, reason: 'The quality file could not be read.' }
  if (data.format !== 2) return { ok: false, reason: `The quality file is in an unknown format (${String(data.format)}).` }
  if (data.frames !== frames) {
    return {
      ok: false,
      reason: `The quality file has ${String(data.frames)} frames but the skeleton has ${frames}, so it is not shown.`,
    }
  }
  const bad = { ok: false as const, reason: 'The quality file is incomplete, so it is not shown.' }
  const joints = data.joints
  const cameras = data.cameras
  if (!Array.isArray(joints) || !Array.isArray(cameras)) return bad
  if (!isObject(data.thresholds_px) || !isObject(data.state) || !isObject(data.error_cpx)) return bad
  if (!isObject(data.per_camera_cpx) || !isObject(data.used) || !isObject(data.rig_sources)) return bad
  if (typeof data.rebuilt !== 'boolean') return bad
  const sources = Object.values(data.rig_sources)
  if (!sources.every((v) => Array.isArray(v) && v.every((n) => typeof n === 'string'))) return bad
  const thresholds = data.thresholds_px
  if (typeof thresholds.good !== 'number' || typeof thresholds.bad !== 'number') return bad

  const state = data.state
  const errors = data.error_cpx
  for (const joint of joints) {
    const row = state[joint]
    const err = errors[joint]
    if (typeof row !== 'string' || row.length !== frames) return bad
    if (!Array.isArray(err) || err.length !== frames) return bad
  }
  for (const camera of cameras) {
    const perCamera = data.per_camera_cpx[camera]
    const used = data.used[camera]
    if (!isObject(perCamera) || !isObject(used)) return bad
    for (const joint of joints) {
      const values = perCamera[joint]
      const flags = used[joint]
      if (!Array.isArray(values) || values.length !== frames) return bad
      if (typeof flags !== 'string' || flags.length !== frames) return bad
    }
  }

  return { ok: true, file: data as unknown as QualityFile }
}
