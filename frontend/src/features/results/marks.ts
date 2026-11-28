// Marks on the quality timeline (SPEC-wave2.md item 9, issue #241): the stretches of a take where a joint was lost
// or where one camera disagreed with the others by more than the bad line, each told in a short sentence. Built
// from the per-frame quality file (qualityFile.ts): its per-joint states and each camera's per-joint error. No
// React; tested in test/marks.test.ts.
import type { QualityFile } from './qualityFile.ts'
import { rigJointFor } from './quality.ts'

export interface TimelineMark {
  kind: 'lost' | 'camera'
  /** first and last frame of the stretch, inclusive */
  start: number
  end: number
  /** the measured (MediaPipe) joint: the lost one, or the camera's worst */
  joint: string
  /** the camera that disagreed (its id in the file), for kind 'camera' */
  camera: string | null
  /** the camera's worst error in the stretch, px, for kind 'camera' */
  worstPx: number | null
  sentence: string
}

/** A stretch shorter than this many seconds is not marked: a frame or two lost is normal and the spikes show it. */
export const MIN_MARK_S = 0.2
/** Two stretches closer than this many seconds are one mark. */
export const JOIN_GAP_S = 0.1
/** At most this many marks are listed; the longest ones are kept. */
export const MAX_MARKS = 40

/** "LEFT_WRIST" -> "left wrist" */
export const jointWords = (name: string) => name.toLowerCase().replace(/_/g, ' ')

/** "0:03.2" */
export function clock(seconds: number): string {
  const m = Math.floor(seconds / 60)
  const s = seconds - m * 60
  return `${m}:${s.toFixed(1).padStart(4, '0')}`
}

/** Runs of `true` frames as [start, end] (inclusive), with gaps up to `joinGap` frames closed and runs shorter than `minLength` dropped. */
export function stretches(on: ArrayLike<boolean | number>, minLength: number, joinGap: number): [number, number][] {
  const runs: [number, number][] = []
  let start = -1
  for (let f = 0; f <= on.length; f++) {
    const v = f < on.length && Boolean(on[f])
    if (v && start < 0) start = f
    if (!v && start >= 0) {
      const last = runs[runs.length - 1]
      if (last && start - last[1] - 1 <= joinGap) last[1] = f - 1
      else runs.push([start, f - 1])
      start = -1
    }
  }
  return runs.filter(([a, b]) => b - a + 1 >= minLength)
}

/**
 * The marks for a take. `cameraLabels` names cameras for the sentences ("Camera 2 · Side"); a camera without a
 * label is named by its id. Lost: frames where the joint's state is u (no camera pair saw it) or r (the cameras
 * disagreed so much it was dropped). Camera: frames where that camera's error on some joint is over the file's bad
 * line. Sorted by start; the MAX_MARKS longest are kept.
 */
export function findMarks(file: QualityFile, cameraLabels: Record<string, string> = {}): TimelineMark[] {
  const fps = file.fps > 0 ? file.fps : 30
  const minLength = Math.max(2, Math.round(MIN_MARK_S * fps))
  const joinGap = Math.max(1, Math.round(JOIN_GAP_S * fps))
  const span = (a: number, b: number) => `from ${clock(a / fps)} to ${clock((b + 1) / fps)}`
  const marks: TimelineMark[] = []

  for (const joint of file.joints) {
    const states = file.state[joint] ?? ''
    const lost = Array.from(states, (c) => c === 'u' || c === 'r')
    for (const [a, b] of stretches(lost, minLength, joinGap)) {
      let dropped = 0
      for (let f = a; f <= b; f++) if (states[f] === 'r') dropped++
      const why = dropped > (b - a + 1) / 2 ? 'the cameras disagreed so much it was dropped' : 'fewer than two cameras saw it'
      marks.push({
        kind: 'lost', start: a, end: b, joint, camera: null, worstPx: null,
        sentence: `${jointWords(joint)} lost ${span(a, b)}: ${why}.`,
      })
    }
  }

  const badCpx = file.thresholds_px.bad * 100
  for (const camera of file.cameras) {
    const perJoint = file.per_camera_cpx[camera] ?? {}
    const over = new Uint8Array(file.frames)
    for (const joint of file.joints) {
      const row = perJoint[joint]
      if (!row) continue
      for (let f = 0; f < file.frames; f++) {
        const e = row[f]
        if (e !== null && e !== undefined && e > badCpx) over[f] = 1
      }
    }
    for (const [a, b] of stretches(over, minLength, joinGap)) {
      let worst = -1
      let worstJoint = file.joints[0] ?? ''
      for (const joint of file.joints) {
        const row = perJoint[joint]
        if (!row) continue
        for (let f = a; f <= b; f++) {
          const e = row[f]
          if (e !== null && e !== undefined && e > worst) {
            worst = e
            worstJoint = joint
          }
        }
      }
      const px = worst / 100
      marks.push({
        kind: 'camera', start: a, end: b, joint: worstJoint, camera, worstPx: px,
        sentence: `${cameraLabels[camera] ?? camera} disagreed with the others ${span(a, b)}, worst ${px.toFixed(1)} px at ${jointWords(worstJoint)}.`,
      })
    }
  }

  const kept = marks.length > MAX_MARKS
    ? [...marks].sort((x, y) => y.end - y.start - (x.end - x.start)).slice(0, MAX_MARKS)
    : marks
  return kept.sort((x, y) => x.start - y.start || (x.kind === y.kind ? 0 : x.kind === 'lost' ? -1 : 1))
}

/** The skeleton joint (index into the skeleton file's joints) made from measured joint `joint`; -1 when none. */
export function skeletonJointFor(file: QualityFile, jointNames: string[], joint: string): number {
  const exact = jointNames.findIndex((name) => {
    const sources = file.rig_sources[rigJointFor(name)] ?? []
    return sources.length === 1 && sources[0] === joint
  })
  if (exact >= 0) return exact
  return jointNames.findIndex((name) => (file.rig_sources[rigJointFor(name)] ?? []).includes(joint))
}
