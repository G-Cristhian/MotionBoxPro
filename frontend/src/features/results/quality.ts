// Quality classes for every skeleton joint and bone on every frame, worked out once when a take
// loads so that playback only looks them up. No React or three.js; tested in test/quality.test.ts.
//
// Rules (docs/specs/take-results/PLAN.md 1.4, as changed in check round 2; no published source sets them, so each lives
// in one small function):
// - a joint's class is the pipeline's letter for that frame (out3d.quality.json format 2), classed
//   there on the exact error with SPEC's cut-offs; a joint the cameras saw but disagreed on so
//   much that triangulation dropped it counts as bad;
// - a skeleton joint built from several measured joints takes the worst measured one; it is
//   filled in when none was measured, or when any source has no position at all, because the
//   skeleton then has no position for the joint and draws a straight line across the gap
//   (stage3_rig/skeleton.py, rig_joint_positions); untracked only when every source is;
// - a bone takes the worse of its two ends.
import type { QualityFile } from './qualityFile'

/** Quality classes, ordered so that a larger number is worse. */
export const Q = {
  /** no quality data for this joint (not recorded, or not measured) */
  Unknown: 0,
  Good: 1,
  SoSo: 2,
  Bad: 3,
  /** no usable measurement; the pipeline filled the gap */
  Filled: 4,
  /** no position at all; the skeleton draws a straight line across the gap */
  Untracked: 5,
} as const
export type QualityClass = (typeof Q)[keyof typeof Q]

/** One frame's class from the pipeline's letter (format 2). An unknown letter reads as unknown. */
export function classOf(letter: string): QualityClass {
  switch (letter) {
    case 'g':
      return Q.Good
    case 's':
      return Q.SoSo
    case 'b':
    case 'r': // seen, but the cameras disagreed so much the joint was dropped
      return Q.Bad
    case 'f':
      return Q.Filled
    case 'u':
      return Q.Untracked
    default:
      return Q.Unknown
  }
}

export const worse = (a: QualityClass, b: QualityClass): QualityClass => (a > b ? a : b)

const isMeasured = (q: QualityClass) => q === Q.Good || q === Q.SoSo || q === Q.Bad

/**
 * A skeleton joint made from several measured joints is only as good as the worst one that was
 * measured. It is filled in when none was measured, or when any source has no position, since the
 * skeleton cannot place the joint then and fills it in; untracked only if every source is.
 */
export function combineSources(classes: QualityClass[]): QualityClass {
  if (classes.length > 0 && classes.every((q) => q === Q.Untracked)) return Q.Untracked
  if (classes.some((q) => q === Q.Untracked)) return Q.Filled
  const measured = classes.filter(isMeasured)
  if (measured.length > 0) return measured.reduce<QualityClass>(worse, Q.Good)
  if (classes.some((q) => q === Q.Filled)) return Q.Filled
  return Q.Unknown
}

/**
 * A bone depends on both ends, so it takes the worse one. If either end has no quality data the
 * bone cannot be rated, so it is unknown rather than taking the other end's class.
 */
export const boneClass = (a: QualityClass, b: QualityClass): QualityClass =>
  a === Q.Unknown || b === Q.Unknown ? Q.Unknown : worse(a, b)

/**
 * The skeleton joint a name in the .bvh stands for. The head is written as Neck's end site, which
 * the parser calls NeckEnd (backend joints.RIG_END_SITES); other end sites follow their parent.
 */
export function rigJointFor(bvhName: string): string {
  if (bvhName === 'NeckEnd') return 'Head'
  return bvhName.endsWith('End') ? bvhName.slice(0, -3) : bvhName
}

export interface QualityTable {
  frames: number
  /** the file's cut-offs, px */
  thresholds: { good: number; bad: number }
  /** class of skeleton joint `j` on `frame` (clamped to the take) */
  jointClass(frame: number, j: number): QualityClass
  boneClass(frame: number, b: number): QualityClass
  jointsAt(frame: number): QualityClass[]
  bonesAt(frame: number): QualityClass[]
  /** the error behind joint `j` on `frame`, px (its worst source); null when there is none to show */
  errorAt(frame: number, j: number): number | null
}

/**
 * Every skeleton joint's and bone's class on every frame. The file says which measured joints each
 * skeleton joint is made from (rig_sources); `joints` and `bones` are the skeleton file's, as
 * features/viewer/motion.ts parses them.
 */
export function buildQualityTable(file: QualityFile, joints: string[], bones: [number, number][]): QualityTable {
  const sources = file.rig_sources
  const F = file.frames
  const J = joints.length
  const B = bones.length
  const jointTable = new Uint8Array(F * J)
  const errorTable = new Float32Array(F * J).fill(NaN)
  const boneTable = new Uint8Array(F * B)
  const present = new Set(file.joints)

  joints.forEach((name, j) => {
    const measured = (sources[rigJointFor(name)] ?? []).filter((s) => present.has(s))
    if (measured.length === 0) return // stays Unknown
    const classes: QualityClass[] = new Array(measured.length)
    for (let f = 0; f < F; f++) {
      let error = NaN
      measured.forEach((src, i) => {
        const cls = classOf(file.state[src][f])
        classes[i] = cls
        const cpx = file.error_cpx[src][f]
        // the number behind the joint: the worst error among the sources that set its class
        if (cpx !== null && isMeasured(cls) && !(cpx / 100 <= error)) error = cpx / 100
      })
      const cls = combineSources(classes)
      jointTable[f * J + j] = cls
      if (isMeasured(cls)) errorTable[f * J + j] = error
    }
  })
  for (let f = 0; f < F; f++) {
    bones.forEach(([a, b], k) => {
      boneTable[f * B + k] = boneClass(jointTable[f * J + a] as QualityClass, jointTable[f * J + b] as QualityClass)
    })
  }

  const clamp = (frame: number) => Math.min(Math.max(Math.round(frame), 0), Math.max(F - 1, 0))
  return {
    frames: F,
    thresholds: file.thresholds_px,
    jointClass: (frame, j) => jointTable[clamp(frame) * J + j] as QualityClass,
    boneClass: (frame, b) => boneTable[clamp(frame) * B + b] as QualityClass,
    jointsAt: (frame) => Array.from(jointTable.subarray(clamp(frame) * J, clamp(frame) * J + J)) as QualityClass[],
    bonesAt: (frame) => Array.from(boneTable.subarray(clamp(frame) * B, clamp(frame) * B + B)) as QualityClass[],
    errorAt(frame, j) {
      const v = errorTable[clamp(frame) * J + j]
      return Number.isFinite(v) ? Math.round(v * 100) / 100 : null
    },
  }
}
