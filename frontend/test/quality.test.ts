// Joint and limb quality classes for the results view (SPEC done checks 4, 5, 6 and 10).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { boneClass, buildQualityTable, classOf, combineSources, Q, rigJointFor, worse } from '../src/features/results/quality.ts'
import type { QualityFile } from '../src/features/results/qualityFile.ts'

const T = { good: 3, bad: 10 }

test('the class comes from the pipeline\'s letter, classed on the exact error (round 2, finding 2.3)', () => {
  assert.equal(classOf('g'), Q.Good)
  assert.equal(classOf('s'), Q.SoSo)
  assert.equal(classOf('b'), Q.Bad)
  assert.equal(classOf('f'), Q.Filled)
  assert.equal(classOf('u'), Q.Untracked)
  assert.equal(classOf('?'), Q.Unknown)
})

test('a joint the cameras saw but disagreed on is bad, not filled in (round 2, finding 2.1)', () => {
  assert.equal(classOf('r'), Q.Bad)
})

test('worse: untracked over filled over bad over so-so over good over unknown', () => {
  assert.equal(worse(Q.Good, Q.Bad), Q.Bad)
  assert.equal(worse(Q.Bad, Q.Filled), Q.Filled)
  assert.equal(worse(Q.Filled, Q.Untracked), Q.Untracked)
  assert.equal(worse(Q.Unknown, Q.Good), Q.Good)
})

test('a skeleton joint made of several measured joints takes the worst measured one', () => {
  assert.equal(combineSources([Q.Good, Q.Bad, Q.Good]), Q.Bad)
  assert.equal(combineSources([]), Q.Unknown)
})

test('it is filled in only when none of its sources was measured (round 2, finding 2.2)', () => {
  assert.equal(combineSources([Q.Good, Q.Filled]), Q.Good)
  assert.equal(combineSources([Q.Filled, Q.Filled]), Q.Filled)
  assert.equal(combineSources([Q.Untracked, Q.Untracked]), Q.Untracked)
})

test('a source with no position at all makes the joint guessed, so it is filled in (round 3, finding 3.1)', () => {
  // the skeleton averages its sources, so one missing source leaves the joint to a straight-line fill
  assert.equal(combineSources([Q.Bad, Q.Untracked]), Q.Filled)
  assert.equal(combineSources([Q.Good, Q.Good, Q.Good, Q.Untracked]), Q.Filled)
  assert.equal(combineSources([Q.Filled, Q.Untracked]), Q.Filled)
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

const sources = { Hip: ['LEFT_HIP', 'RIGHT_HIP'], LeftHip: ['LEFT_HIP'], LeftKnee: ['LEFT_KNEE'] }
const file: QualityFile = {
  format: 2,
  fps: 30,
  frames: 3,
  thresholds_px: T,
  joints: ['LEFT_KNEE', 'LEFT_HIP', 'RIGHT_HIP'],
  cameras: ['a'],
  rig_sources: sources,
  rebuilt: false,
  state: { LEFT_KNEE: 'gsf', LEFT_HIP: 'ggg', RIGHT_HIP: 'bgu' },
  error_cpx: { LEFT_KNEE: [120, 450, null], LEFT_HIP: [200, 200, 200], RIGHT_HIP: [1500, 200, null] },
  per_camera_cpx: { a: { LEFT_KNEE: [120, 450, null], LEFT_HIP: [200, 200, 200], RIGHT_HIP: [1500, 200, null] } },
  used: { a: { LEFT_KNEE: '11-', LEFT_HIP: '111', RIGHT_HIP: '11-' } },
}
// the skeleton file's joints and bones: Hip -> LeftHip -> LeftKnee -> LeftKneeEnd
const joints = ['Hip', 'LeftHip', 'LeftKnee', 'LeftKneeEnd', 'Spine']
const bones: [number, number][] = [
  [0, 1],
  [1, 2],
  [2, 3],
  [0, 4],
]

test('the per-frame table holds every skeleton joint and bone, built once', () => {
  const t = buildQualityTable(file, joints, bones)
  assert.equal(t.frames, 3)
  // frame 0: knee 1.2 px good; Hip is the worse of 2.0 and 15.0 px: bad
  assert.deepEqual(t.jointsAt(0), [Q.Bad, Q.Good, Q.Good, Q.Good, Q.Unknown])
  // frame 1: knee 4.5 so-so; the end site follows the knee
  assert.deepEqual(t.jointsAt(1), [Q.Good, Q.Good, Q.SoSo, Q.SoSo, Q.Unknown])
  // frame 2: knee filled; right hip has no position, so the Hip is guessed: filled in (round 3, 3.1)
  assert.deepEqual(t.jointsAt(2), [Q.Filled, Q.Good, Q.Filled, Q.Filled, Q.Unknown])
  assert.deepEqual(t.bonesAt(1), [Q.Good, Q.SoSo, Q.SoSo, Q.Unknown])
  // the number behind a joint, for hover text: the worst source's error in px
  assert.equal(t.errorAt(0, 0), 15)
  assert.equal(t.errorAt(1, 2), 4.5)
  assert.equal(t.errorAt(2, 2), null)
})

test('a frame past the end reads as the last frame', () => {
  const t = buildQualityTable(file, joints, bones)
  assert.deepEqual(t.jointsAt(99), t.jointsAt(2))
  assert.deepEqual(t.jointsAt(-1), t.jointsAt(0))
})
