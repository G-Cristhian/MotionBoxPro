// What the motion page says about a render that is waiting, running, failed or cancelled (desktop port SPEC
// done checks 3 and 4): the pipeline's stages in order, and each camera's detection. No React; tested in
// test/renderProgress.test.ts.
import type { ApiMotionRecording, CameraProgress } from '@/lib/motions'

/**
 * A camera's name in the progress panel. The render's `slot` is the camera's position in the motion's videos in
 * camera order (backend progress.py), not its camera slot, which can have gaps after a recording was taken out;
 * the recordings come in camera-slot order, so the position finds the recording, whose slot gives the number the
 * rest of the page shows (scan of 2026-11-28, C-F2).
 */
export function cameraName(c: CameraProgress, recordings: Pick<ApiMotionRecording, 'camera_slot' | 'name'>[]): string {
  const ordered = [...recordings].sort((a, b) => a.camera_slot - b.camera_slot)
  const rec = ordered[c.slot]
  return rec ? `Cam ${rec.camera_slot + 1} · ${rec.name || c.name}` : c.name
}

export const STAGES = [
  { key: 'detecting', label: 'Detecting joints' },
  { key: 'syncing', label: 'Syncing cameras' },
  { key: 'calibrating', label: 'Calibrating cameras' },
  { key: 'triangulating', label: 'Triangulating' },
  { key: 'writing', label: 'Writing files' },
] as const

export type StepState = 'done' | 'current' | 'stopped' | 'todo'

/**
 * Each stage's state for a version: every stage before the current one is done; the current one is going,
 * or where the render stopped when it failed or was cancelled; a finished render has done them all.
 */
export function stageSteps(stage: string | null, status: string): { key: string; label: string; state: StepState }[] {
  const at = STAGES.findIndex((s) => s.key === stage)
  const ended = status === 'failed' || status === 'cancelled'
  return STAGES.map((s, i) => {
    let state: StepState = 'todo'
    if (status === 'done') state = 'done'
    else if (at < 0) state = 'todo'
    else if (i < at) state = 'done'
    else if (i === at) state = ended ? 'stopped' : 'current'
    return { key: s.key, label: s.label, state }
  })
}

/**
 * A camera's detection in words: "frame 300 of 2,676", "done", "failed: <reason>". `ended` is true once the
 * render has failed or been cancelled: a camera that never started then says "not run", not "waiting".
 */
export function cameraText(c: CameraProgress, ended = false): string {
  const count = (n: number) => n.toLocaleString('en-US')
  switch (c.state) {
    case 'detecting':
      if (c.frame === null) return 'starting'
      return c.total ? `frame ${count(c.frame)} of ${count(c.total)}` : `frame ${count(c.frame)}`
    case 'done':
      return c.total ? `done, ${count(c.total)} frames` : 'done'
    case 'reused':
      return 'saved joints reused'
    case 'failed':
      return c.detail ? `failed: ${c.detail}` : 'failed'
    case 'cancelled':
      return 'cancelled'
    default:
      return ended ? 'not run' : 'waiting'
  }
}

/** Share of a camera's detection done, 0 to 1; null when there is no count to show a bar for. */
export function cameraShare(c: CameraProgress): number | null {
  if (c.state === 'done' || c.state === 'reused') return 1
  if (c.state !== 'detecting' || c.frame === null || !c.total) return null
  return Math.min(1, Math.max(0, c.frame / c.total))
}
