// Quality classes for every skeleton joint and bone on every frame, worked out once when a take
// loads so that playback only looks them up. No React or three.js; tested in test/quality.test.ts.
//
// Rules (PLAN.md 1.4; no published source sets them, so each lives in one small function):
// - a joint's class comes from its reprojection error per frame (SPEC cut-offs), unless the
//   pipeline filled it in or could not track it, which are their own classes;
// - a skeleton joint built from several measured joints takes the worst of them;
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
  /** no position at all; the skeleton holds its last pose */
  Untracked: 5,
} as const
export type QualityClass = (typeof Q)[keyof typeof Q]

/** One frame's class from its error (px) and the pipeline's state letter (m, f or u). */
export function classify(errorPx: number | null, state: string, thresholds: { good: number; bad: number }): QualityClass {
  if (state === 'u') return Q.Untracked
  if (state === 'f') return Q.Filled
  if (errorPx === null || !Number.isFinite(errorPx)) return Q.Unknown
  if (errorPx < thresholds.good) return Q.Good
  if (errorPx <= thresholds.bad) return Q.SoSo
  return Q.Bad
}

export const worse = (a: QualityClass, b: QualityClass): QualityClass => (a > b ? a : b)

/** A skeleton joint made from several measured joints is only as good as the worst of them. */
export function combineSources(classes: QualityClass[]): QualityClass {
  return classes.reduce<QualityClass>(worse, Q.Unknown)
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
  /** class of skeleton joint `j` on `frame` (clamped to the take) */
  jointClass(frame: number, j: number): QualityClass
  boneClass(frame: number, b: number): QualityClass
  jointsAt(frame: number): QualityClass[]
  bonesAt(frame: number): QualityClass[]
  /** the error behind joint `j` on `frame`, px (its worst source); null when there is none to show */
  errorAt(frame: number, j: number): number | null
}

/**
 * Every skeleton joint's and bone's class on every frame. `sources` maps skeleton joints to the
 * measured joints they are made from (results/ rig_sources); `joints` and `bones` are the
 * skeleton file's, as features/viewer/motion.ts parses them.
 */
export function buildQualityTable(
  file: QualityFile,
  sources: Record<string, string[]>,
  joints: string[],
  bones: [number, number][],
): QualityTable {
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
    for (let f = 0; f < F; f++) {
      let cls: QualityClass = Q.Unknown
      let error = NaN
      for (const s of measured) {
        const dpx = file.error_dpx[s][f]
        const px = dpx === null ? null : dpx / 10
        cls = worse(cls, classify(px, file.state[s][f], file.thresholds_px))
        if (px !== null && file.state[s][f] === 'm' && !(px <= error)) error = px
      }
      jointTable[f * J + j] = cls
      if (cls === Q.Good || cls === Q.SoSo || cls === Q.Bad) errorTable[f * J + j] = error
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
    jointClass: (frame, j) => jointTable[clamp(frame) * J + j] as QualityClass,
    boneClass: (frame, b) => boneTable[clamp(frame) * B + b] as QualityClass,
    jointsAt: (frame) => Array.from(jointTable.subarray(clamp(frame) * J, clamp(frame) * J + J)) as QualityClass[],
    bonesAt: (frame) => Array.from(boneTable.subarray(clamp(frame) * B, clamp(frame) * B + B)) as QualityClass[],
    errorAt(frame, j) {
      const v = errorTable[clamp(frame) * J + j]
      return Number.isFinite(v) ? Math.round(v * 10) / 10 : null
    },
  }
}
