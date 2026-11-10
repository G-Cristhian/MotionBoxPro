// Joint and limb quality classes for the results view (SPEC done checks 4, 5, 6 and 10).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { boneClass, buildQualityTable, classify, combineSources, Q, rigJointFor, worse } from '../src/features/results/quality.ts'
import type { QualityFile } from '../src/features/results/qualityFile.ts'

const T = { good: 3, bad: 10 }

test('cut-offs: under 3 is good, 3 to 10 is so-so, over 10 is bad (SPEC: "3 approved as listed")', () => {
  assert.equal(classify(2.9, 'm', T), Q.Good)
  assert.equal(classify(3.0, 'm', T), Q.SoSo)
  assert.equal(classify(10.0, 'm', T), Q.SoSo)
  assert.equal(classify(10.1, 'm', T), Q.Bad)
})

test('filled and untracked are their own states whatever the number, and no number is unknown', () => {
  assert.equal(classify(1, 'f', T), Q.Filled)
  assert.equal(classify(50, 'f', T), Q.Filled)
  assert.equal(classify(null, 'u', T), Q.Untracked)
  assert.equal(classify(null, 'm', T), Q.Unknown)
})

test('worse: untracked over filled over bad over so-so over good over unknown', () => {
  assert.equal(worse(Q.Good, Q.Bad), Q.Bad)
  assert.equal(worse(Q.Bad, Q.Filled), Q.Filled)
  assert.equal(worse(Q.Filled, Q.Untracked), Q.Untracked)
  assert.equal(worse(Q.Unknown, Q.Good), Q.Good)
})

test('a skeleton joint made of several measured joints takes the worst of them', () => {
  assert.equal(combineSources([Q.Good, Q.Bad, Q.Good]), Q.Bad)
  assert.equal(combineSources([Q.Good, Q.Filled]), Q.Filled)
  assert.equal(combineSources([]), Q.Unknown)
})

test('a bone takes the worse of its two ends', () => {
  assert.equal(boneClass(Q.Good, Q.SoSo), Q.SoSo)
  assert.equal(boneClass(Q.Untracked, Q.Good), Q.Untracked)
})

test('a bone with an end that has no quality data cannot be rated', () => {
  assert.equal(boneClass(Q.Unknown, Q.Good), Q.Unknown)
  assert.equal(boneClass(Q.Bad, Q.Unknown), Q.Unknown)
})

test('skeleton file names map to skeleton joints: the head is NeckEnd, other end sites follow their parent', () => {
  assert.equal(rigJointFor('LeftKnee'), 'LeftKnee')
  assert.equal(rigJointFor('NeckEnd'), 'Head')
  assert.equal(rigJointFor('LeftWristEnd'), 'LeftWrist')
  assert.equal(rigJointFor('RightAnkleEnd'), 'RightAnkle')
})

const file: QualityFile = {
  format: 1,
  fps: 30,
  frames: 3,
  thresholds_px: T,
  joints: ['LEFT_KNEE', 'LEFT_HIP', 'RIGHT_HIP'],
  cameras: ['a'],
  state: { LEFT_KNEE: 'mmf', LEFT_HIP: 'mmm', RIGHT_HIP: 'mmu' },
  error_dpx: { LEFT_KNEE: [12, 45, null], LEFT_HIP: [20, 20, 20], RIGHT_HIP: [150, 20, null] },
  per_camera_dpx: { a: { LEFT_KNEE: [12, 45, null], LEFT_HIP: [20, 20, 20], RIGHT_HIP: [150, 20, null] } },
  used: { a: { LEFT_KNEE: '11-', LEFT_HIP: '111', RIGHT_HIP: '11-' } },
}
const sources = { Hip: ['LEFT_HIP', 'RIGHT_HIP'], LeftHip: ['LEFT_HIP'], LeftKnee: ['LEFT_KNEE'] }
// the skeleton file's joints and bones: Hip -> LeftHip -> LeftKnee -> LeftKneeEnd
const joints = ['Hip', 'LeftHip', 'LeftKnee', 'LeftKneeEnd', 'Spine']
const bones: [number, number][] = [
  [0, 1],
  [1, 2],
  [2, 3],
  [0, 4],
]

test('the per-frame table holds every skeleton joint and bone, built once', () => {
  const t = buildQualityTable(file, sources, joints, bones)
  assert.equal(t.frames, 3)
  // frame 0: knee 1.2 px good; Hip is the worse of 2.0 and 15.0 px: bad
  assert.deepEqual(t.jointsAt(0), [Q.Bad, Q.Good, Q.Good, Q.Good, Q.Unknown])
  // frame 1: knee 4.5 so-so; the end site follows the knee
  assert.deepEqual(t.jointsAt(1), [Q.Good, Q.Good, Q.SoSo, Q.SoSo, Q.Unknown])
  // frame 2: knee filled, right hip untracked, so Hip untracked
  assert.deepEqual(t.jointsAt(2), [Q.Untracked, Q.Good, Q.Filled, Q.Filled, Q.Unknown])
  assert.deepEqual(t.bonesAt(1), [Q.Good, Q.SoSo, Q.SoSo, Q.Unknown])
  // the number behind a joint, for hover text: the worst source's error in px
  assert.equal(t.errorAt(0, 0), 15)
  assert.equal(t.errorAt(1, 2), 4.5)
  assert.equal(t.errorAt(2, 2), null)
})

test('a frame past the end reads as the last frame', () => {
  const t = buildQualityTable(file, sources, joints, bones)
  assert.deepEqual(t.jointsAt(99), t.jointsAt(2))
  assert.deepEqual(t.jointsAt(-1), t.jointsAt(0))
})
