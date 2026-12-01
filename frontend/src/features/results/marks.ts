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
  /** the sentence without its times, for the flagged stretches table ("Left ear and right hip lost on and off") */
  reason: string
  /** why, when there is more to say ("mostly because fewer than two cameras saw it"); '' when there is not */
  why: string
}

/** "left ear lost" -> "Left ear lost" */
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** A stretch shorter than this many seconds is not marked: a frame or two lost is normal and the spikes show it. */
export const MIN_MARK_S = 0.2
/** Two stretches closer than this many seconds are one mark. */
export const JOIN_GAP_S = 0.1
/** At most this many marks are listed; the longest ones are kept. */
export const MAX_MARKS = 40

/** "LEFT_WRIST" -> "left wrist" */
export const jointWords = (name: string) => name.toLowerCase().replace(/_/g, ' ')

/** "0:03.2", rounded to tenths before the minutes are split off, as the player's clock does ("1:00.0", not "0:60.0") */
export function clock(seconds: number): string {
  const tenths = Math.round(seconds * 10)
  const m = Math.floor(tenths / 600)
  const s = (tenths - m * 600) / 10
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

/** "left wrist", "left wrist and right knee", "left wrist, right knee and 3 more" */
function jointList(joints: string[]): string {
  const words = joints.map(jointWords)
  if (words.length <= 2) return words.join(' and ')
  if (words.length === 3) return `${words[0]}, ${words[1]} and ${words[2]}`
  return `${words[0]}, ${words[1]} and ${words.length - 2} more`
}

const WHY: Record<string, string> = {
  u: 'fewer than two cameras saw it',
  r: 'the cameras disagreed so much it was dropped',
  f: 'it was not measured and was filled in from the frames around it',
}

/**
 * Every mark of a take, and how many there were before the cap. `cameraLabels` names cameras for the sentences
 * ("Camera 2 · Side"); a camera without a label is named by its id.
 * - Lost: frames where a joint had no measured position: state u (no camera pair saw it), r (the cameras
 *   disagreed so much it was dropped) or f (filled in from the frames around it). Stretches of several joints that
 *   overlap in time are one mark naming the joints (a performer walking out is one event, not fourteen), and the
 *   reason is the most common state among the lost frames themselves.
 * - Camera: frames where a camera's error on some joint is over the file's bad line. With two cameras the pipeline
 *   can't tell which one is off (each is measured against a point between the two), so the mark says the two
 *   disagreed and names neither; with three or more, the camera is named.
 * Sorted by start; the MAX_MARKS longest are kept and `total` says how many there were.
 */
export function findAllMarks(file: QualityFile, cameraLabels: Record<string, string> = {}): { marks: TimelineMark[]; total: number } {
  const fps = file.fps > 0 ? file.fps : 30
  const minLength = Math.max(2, Math.round(MIN_MARK_S * fps))
  const joinGap = Math.max(1, Math.round(JOIN_GAP_S * fps))
  const span = (a: number, b: number) => `from ${clock(a / fps)} to ${clock((b + 1) / fps)}`
  const marks: TimelineMark[] = []

  // lost stretches per joint, then merged across joints where they overlap
  const lost: { a: number; b: number; joint: string; counts: Record<string, number>; onAndOff: boolean }[] = []
  for (const joint of file.joints) {
    const states = file.state[joint] ?? ''
    const isLost = Array.from(states, (c) => c === 'u' || c === 'r' || c === 'f')
    for (const [a, b] of stretches(isLost, minLength, joinGap)) {
      const counts: Record<string, number> = { u: 0, r: 0, f: 0 }
      for (let f = a; f <= b; f++) if (states[f] in counts) counts[states[f]]++
      const lostFrames = counts.u + counts.r + counts.f
      // a joint seen in most of the span was not lost there, only flickering (fix check, item 11d)
      if (lostFrames < (b - a + 1) / 2) continue
      lost.push({ a, b, joint, counts, onAndOff: lostFrames < 0.8 * (b - a + 1) })
    }
  }
  lost.sort((x, y) => x.a - y.a)
  // a stretch joins a group only if it overlaps the group's first stretch, so a chain of staggered losses does
  // not grow into one mark over the whole take (fix check, new problem 1)
  const groups: (typeof lost)[] = []
  for (const s of lost) {
    const g = groups[groups.length - 1]
    if (g && s.a <= g[0].b) g.push(s)
    else groups.push([s])
  }
  for (const g of groups) {
    const a = Math.min(...g.map((x) => x.a))
    const b = Math.max(...g.map((x) => x.b))
    const counts: Record<string, number> = { u: 0, r: 0, f: 0 }
    for (const x of g) for (const k of Object.keys(counts)) counts[k] += x.counts[k]
    const why = WHY[Object.entries(counts).sort((p, q) => q[1] - p[1])[0][0]]
    const longest = [...g].sort((p, q) => q.b - q.a - (p.b - p.a))[0]
    const joints = file.joints.filter((j) => g.some((x) => x.joint === j))
    const verb = g.every((x) => x.onAndOff) ? 'lost on and off' : 'lost'
    marks.push({
      kind: 'lost', start: a, end: b, joint: longest.joint, camera: null, worstPx: null,
      sentence: `${jointList(joints)} ${verb} ${span(a, b)}: ${joints.length > 1 ? 'mostly because ' : ''}${why}.`,
      reason: capital(`${jointList(joints)} ${verb}`),
      why: `${joints.length > 1 ? 'mostly because ' : ''}${why}`,
    })
  }

  const badCpx = file.thresholds_px.bad * 100
  const twoCameras = file.cameras.length === 2
  const groupsOfCameras = twoCameras ? [file.cameras] : file.cameras.map((c) => [c])
  for (const cams of groupsOfCameras) {
    const over = new Uint8Array(file.frames)
    for (const camera of cams) {
      const perJoint = file.per_camera_cpx[camera] ?? {}
      for (const joint of file.joints) {
        const row = perJoint[joint]
        if (!row) continue
        for (let f = 0; f < file.frames; f++) {
          const e = row[f]
          if (e !== null && e !== undefined && e > badCpx) over[f] = 1
        }
      }
    }
    for (const [a, b] of stretches(over, minLength, joinGap)) {
      let worst = -1
      let worstJoint = file.joints[0] ?? ''
      for (const camera of cams) {
        const perJoint = file.per_camera_cpx[camera] ?? {}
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
      }
      const px = worst / 100
      marks.push(
        twoCameras
          ? {
              kind: 'camera', start: a, end: b, joint: worstJoint, camera: null, worstPx: px,
              sentence: `The two cameras disagreed ${span(a, b)}, worst ${px.toFixed(1)} px at ${jointWords(worstJoint)} (with two cameras it can't be told which one is off).`,
              reason: `The two cameras disagreed · ${px.toFixed(1)} px at ${jointWords(worstJoint)}`,
              why: "with two cameras it can't be told which one is off",
            }
          : {
              kind: 'camera', start: a, end: b, joint: worstJoint, camera: cams[0], worstPx: px,
              sentence: `${cameraLabels[cams[0]] ?? cams[0]} disagreed with the others ${span(a, b)}, worst ${px.toFixed(1)} px at ${jointWords(worstJoint)}.`,
              reason: `${cameraLabels[cams[0]] ?? cams[0]} disagreed with the others · ${px.toFixed(1)} px at ${jointWords(worstJoint)}`,
              why: '',
            },
      )
    }
  }

  const total = marks.length
  const kept = total > MAX_MARKS ? [...marks].sort((x, y) => y.end - y.start - (x.end - x.start)).slice(0, MAX_MARKS) : marks
  return { marks: kept.sort((x, y) => x.start - y.start || (x.kind === y.kind ? 0 : x.kind === 'lost' ? -1 : 1)), total }
}

/** The kept marks only (findAllMarks). */
export function findMarks(file: QualityFile, cameraLabels: Record<string, string> = {}): TimelineMark[] {
  return findAllMarks(file, cameraLabels).marks
}

/**
 * The skeleton joint (index into the skeleton file's joints) made from measured joint `joint`; -1 when none. Of
 * several made from it, the one made from the fewest joints (an ear picks the Head, not the Neck, which also takes
 * the shoulders).
 */
export function skeletonJointFor(file: QualityFile, jointNames: string[], joint: string): number {
  let best = -1
  let bestCount = Infinity
  jointNames.forEach((name, i) => {
    const sources = file.rig_sources[rigJointFor(name)] ?? []
    if (sources.includes(joint) && sources.length < bestCount) {
      best = i
      bestCount = sources.length
    }
  })
  return best
}
