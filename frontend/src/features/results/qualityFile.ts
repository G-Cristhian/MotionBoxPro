// The per-frame joint quality file the pipeline writes (out3d.quality.json, format 1; layout in
// backend/mocap_pipeline/quality.py), and the check that it fits the skeleton being shown. No
// React; tested in test/qualityFile.test.ts.

/** out3d.quality.json, format 1. Errors are whole tenths of a pixel; null where there is none. */
export interface QualityFile {
  format: 1
  fps: number
  frames: number
  thresholds_px: { good: number; bad: number }
  /** MediaPipe joint names */
  joints: string[]
  cameras: string[]
  /** per joint, one character per frame: m measured, f filled in, u untracked */
  state: Record<string, string>
  /** per joint, the mean error over the views that counted */
  error_dpx: Record<string, (number | null)[]>
  /** per camera, per joint, that camera's error */
  per_camera_dpx: Record<string, Record<string, (number | null)[]>>
  /** per camera, per joint, one character per frame: 1 counted, 0 dropped, - no error */
  used: Record<string, Record<string, string>>
}

export type QualityCheck = { ok: true; file: QualityFile } | { ok: false; reason: string }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Accepts the file only if it can be drawn against a skeleton of `frames` frames: format 1, the
 * same frame count, and every row that long. A mismatch would shift colours against the motion.
 */
export function checkQualityFile(data: unknown, frames: number): QualityCheck {
  if (!isObject(data)) return { ok: false, reason: 'The quality file could not be read.' }
  if (data.format !== 1) return { ok: false, reason: `The quality file is in an unknown format (${String(data.format)}).` }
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
  if (!isObject(data.thresholds_px) || !isObject(data.state) || !isObject(data.error_dpx)) return bad
  if (!isObject(data.per_camera_dpx) || !isObject(data.used)) return bad
  const thresholds = data.thresholds_px
  if (typeof thresholds.good !== 'number' || typeof thresholds.bad !== 'number') return bad

  const state = data.state
  const errors = data.error_dpx
  for (const joint of joints) {
    const row = state[joint]
    const err = errors[joint]
    if (typeof row !== 'string' || row.length !== frames) return bad
    if (!Array.isArray(err) || err.length !== frames) return bad
  }
  for (const camera of cameras) {
    const perCamera = data.per_camera_dpx[camera]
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
