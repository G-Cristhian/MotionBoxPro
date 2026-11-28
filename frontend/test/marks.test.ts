// Marks on the quality timeline (SPEC-wave2.md item 9, done check 12, issue #241).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findMarks, skeletonJointFor, stretches } from '../src/features/results/marks.ts'
import type { QualityFile } from '../src/features/results/qualityFile.ts'

const F = 90 // 3 s at 30 fps
const row = (fill: number | null) => Array<number | null>(F).fill(fill)
const states = (spans: [number, number, string][], base = 'g') => {
  const s = Array(F).fill(base)
  for (const [a, b, c] of spans) for (let f = a; f <= b; f++) s[f] = c
  return s.join('')
}

const file = (over: Partial<QualityFile> = {}): QualityFile => ({
  format: 2,
  fps: 30,
  frames: F,
  thresholds_px: { good: 3, bad: 10 },
  joints: ['LEFT_WRIST', 'RIGHT_KNEE'],
  cameras: ['cam0', 'cam1'],
  rig_sources: { LeftHand: ['LEFT_WRIST'], RightLeg: ['RIGHT_KNEE'], Hips: ['LEFT_HIP', 'RIGHT_HIP'] },
  rebuilt: false,
  state: { LEFT_WRIST: states([]), RIGHT_KNEE: states([]) },
  error_cpx: { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) },
  per_camera_cpx: { cam0: { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) }, cam1: { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) } },
  used: {},
  ...over,
})

test('a take where every joint was seen and the cameras agreed has no marks', () => {
  assert.deepEqual(findMarks(file()), [])
})

test('a joint lost for 20 frames gives one mark with its times and the reason', () => {
  const marks = findMarks(file({ state: { LEFT_WRIST: states([[30, 49, 'u']]), RIGHT_KNEE: states([]) } }))
  assert.equal(marks.length, 1)
  assert.equal(marks[0].kind, 'lost')
  assert.deepEqual([marks[0].start, marks[0].end, marks[0].joint], [30, 49, 'LEFT_WRIST'])
  assert.equal(marks[0].sentence, 'left wrist lost from 0:01.0 to 0:01.7: fewer than two cameras saw it.')
})

test('a joint the cameras disagreed on so much it was dropped says so', () => {
  const marks = findMarks(file({ state: { LEFT_WRIST: states([[10, 29, 'r']]), RIGHT_KNEE: states([]) } }))
  assert.match(marks[0].sentence, /disagreed so much it was dropped/)
})

test('a frame or two lost is not marked, and close stretches join into one mark', () => {
  assert.deepEqual(findMarks(file({ state: { LEFT_WRIST: states([[30, 31, 'u']]), RIGHT_KNEE: states([]) } })), [])
  const joined = findMarks(file({ state: { LEFT_WRIST: states([[30, 39, 'u'], [42, 51, 'u']]), RIGHT_KNEE: states([]) } }))
  assert.deepEqual(joined.map((m) => [m.start, m.end]), [[30, 51]])
})

test('a camera over the bad line gets its own mark, naming the camera, its worst error and joint', () => {
  const cam1 = { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) }
  for (let f = 60; f < 75; f++) cam1.RIGHT_KNEE[f] = f === 70 ? 2340 : 1500
  const marks = findMarks(file({ per_camera_cpx: { cam0: { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) }, cam1 } }), { cam1: 'Camera 2 · Side' })
  assert.equal(marks.length, 1)
  assert.deepEqual([marks[0].kind, marks[0].camera, marks[0].start, marks[0].end, marks[0].joint], ['camera', 'cam1', 60, 74, 'RIGHT_KNEE'])
  assert.equal(marks[0].worstPx, 23.4)
  assert.equal(marks[0].sentence, 'Camera 2 · Side disagreed with the others from 0:02.0 to 0:02.5, worst 23.4 px at right knee.')
})

test('an error exactly on the bad line is not over it', () => {
  const cam1 = { LEFT_WRIST: row(1000), RIGHT_KNEE: row(150) }
  assert.deepEqual(findMarks(file({ per_camera_cpx: { cam0: { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) }, cam1 } })), [])
})

test('stretches keep long runs only and close short gaps', () => {
  assert.deepEqual(stretches([1, 1, 0, 1, 1, 0, 0, 0, 1], 2, 1), [[0, 4]])
  assert.deepEqual(stretches([0, 1, 0, 0, 1, 1, 1], 3, 1), [[4, 6]])
})

test('a mark picks the skeleton joint made from its measured joint', () => {
  assert.equal(skeletonJointFor(file(), ['Hips', 'LeftHand', 'RightLeg'], 'LEFT_WRIST'), 1)
  assert.equal(skeletonJointFor(file(), ['Hips', 'LeftHand'], 'NOSE'), -1)
})
