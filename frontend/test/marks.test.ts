// Marks on the quality timeline (SPEC-wave2.md item 9, done check 12, issue #241).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clock, findAllMarks, findMarks, MAX_MARKS, skeletonJointFor, stretches } from '../src/features/results/marks.ts'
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

test('with three cameras, a camera over the bad line gets its own mark, naming the camera, its worst error and joint', () => {
  const cam1 = { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) }
  for (let f = 60; f < 75; f++) cam1.RIGHT_KNEE[f] = f === 70 ? 2340 : 1500
  const ok = () => ({ LEFT_WRIST: row(150), RIGHT_KNEE: row(150) })
  const marks = findMarks(file({ cameras: ['cam0', 'cam1', 'cam2'], per_camera_cpx: { cam0: ok(), cam1, cam2: ok() } }), { cam1: 'Camera 2 · Side' })
  assert.equal(marks.length, 1)
  assert.deepEqual([marks[0].kind, marks[0].camera, marks[0].start, marks[0].end, marks[0].joint], ['camera', 'cam1', 60, 74, 'RIGHT_KNEE'])
  assert.equal(marks[0].worstPx, 23.4)
  assert.equal(marks[0].sentence, 'Camera 2 · Side disagreed with the others from 0:02.0 to 0:02.5, worst 23.4 px at right knee.')
})

// fix plan item 11c
test('with two cameras the mark says the two disagreed and blames neither', () => {
  const cam1 = { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) }
  for (let f = 60; f < 75; f++) cam1.RIGHT_KNEE[f] = 1500
  const marks = findMarks(file({ per_camera_cpx: { cam0: { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) }, cam1 } }), { cam1: 'Camera 2 · Side' })
  assert.equal(marks.length, 1)
  assert.equal(marks[0].camera, null)
  assert.match(marks[0].sentence, /^The two cameras disagreed from 0:02\.0 to 0:02\.5/)
  assert.doesNotMatch(marks[0].sentence, /Side/)
  // the flagged stretches table: the reason without the times, and why it can't be told which camera
  assert.equal(marks[0].reason, 'The two cameras disagreed · 15.0 px at right knee')
  assert.equal(marks[0].why, "with two cameras it can't be told which one is off")
})

// the flagged stretches table (tab mock-ups, 2026-11-30): each mark's reason without its times, and why
test('a mark gives a short reason for the table, capitalised, with why apart from it', () => {
  const lost = findMarks(file({ state: { LEFT_WRIST: states([[30, 59, 'u']]), RIGHT_KNEE: states([[35, 65, 'u']]) } }))
  assert.equal(lost[0].reason, 'Left wrist and right knee lost')
  assert.equal(lost[0].why, 'mostly because fewer than two cameras saw it')
  const cam1 = { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) }
  for (let f = 60; f < 75; f++) cam1.RIGHT_KNEE[f] = f === 70 ? 2340 : 1500
  const ok = () => ({ LEFT_WRIST: row(150), RIGHT_KNEE: row(150) })
  const camera = findMarks(file({ cameras: ['cam0', 'cam1', 'cam2'], per_camera_cpx: { cam0: ok(), cam1, cam2: ok() } }), { cam1: 'Camera 2 · Side' })
  assert.equal(camera[0].reason, 'Camera 2 · Side disagreed with the others · 23.4 px at right knee')
  assert.equal(camera[0].why, '')
})

test('an error exactly on the bad line is not over it', () => {
  const cam1 = { LEFT_WRIST: row(1000), RIGHT_KNEE: row(150) }
  assert.deepEqual(findMarks(file({ per_camera_cpx: { cam0: { LEFT_WRIST: row(150), RIGHT_KNEE: row(150) }, cam1 } })), [])
})

test('stretches keep long runs only and close short gaps', () => {
  assert.deepEqual(stretches([1, 1, 0, 1, 1, 0, 0, 0, 1], 2, 1), [[0, 4]])
  assert.deepEqual(stretches([0, 1, 0, 0, 1, 1, 1], 3, 1), [[4, 6]])
})

// fix plan items 11b and 11d
test('joints lost together, as when the performer walks out, are one mark naming the joints', () => {
  const marks = findMarks(file({ state: { LEFT_WRIST: states([[30, 59, 'u']]), RIGHT_KNEE: states([[35, 65, 'u']]) } }))
  assert.equal(marks.length, 1)
  assert.deepEqual([marks[0].start, marks[0].end], [30, 65])
  assert.match(marks[0].sentence, /^left wrist and right knee lost from 0:01\.0 to 0:02\.2: mostly because fewer than two cameras saw it\.$/)
})

test('a joint filled in with no measurement is marked lost and says so', () => {
  const marks = findMarks(file({ state: { LEFT_WRIST: states([[30, 38, 'f']]), RIGHT_KNEE: states([]) } }))
  assert.equal(marks.length, 1)
  assert.match(marks[0].sentence, /not measured and was filled in/)
})

test('past the cap the total is kept, so the page can say some are not listed', () => {
  // 45 separate stretches of one joint, 8 frames lost then 8 seen
  const s = Array(45 * 16).fill('g')
  for (let k = 0; k < 45; k++) for (let f = k * 16; f < k * 16 + 8; f++) s[f] = 'u'
  const n = s.length
  const big = file({ frames: n, state: { LEFT_WRIST: s.join(''), RIGHT_KNEE: 'g'.repeat(n) },
    error_cpx: { LEFT_WRIST: Array(n).fill(150), RIGHT_KNEE: Array(n).fill(150) },
    per_camera_cpx: { cam0: { LEFT_WRIST: Array(n).fill(150), RIGHT_KNEE: Array(n).fill(150) }, cam1: { LEFT_WRIST: Array(n).fill(150), RIGHT_KNEE: Array(n).fill(150) } } })
  const all = findAllMarks(big)
  assert.equal(all.marks.length, MAX_MARKS)
  assert.equal(all.total, 45)
})

test('times are rounded before the minutes are split off', () => {
  assert.equal(clock(59.97), '1:00.0')
  assert.equal(clock(3.21), '0:03.2')
})

test('a mark picks the skeleton joint made from its measured joint', () => {
  assert.equal(skeletonJointFor(file(), ['Hips', 'LeftHand', 'RightLeg'], 'LEFT_WRIST'), 1)
  assert.equal(skeletonJointFor(file(), ['Hips', 'LeftHand'], 'NOSE'), -1)
})

test('an ear picks the Head, not the Neck that also takes the shoulders', () => {
  const f = file({ rig_sources: { Neck: ['LEFT_SHOULDER', 'RIGHT_SHOULDER', 'LEFT_EAR', 'RIGHT_EAR'], Head: ['LEFT_EAR', 'RIGHT_EAR'] } })
  assert.equal(skeletonJointFor(f, ['Hips', 'Neck', 'Head'], 'LEFT_EAR'), 2)
})

// fix check of the fix round
test('staggered losses of different joints stay separate marks instead of one over the whole take', () => {
  const n = 600
  const joints = Array.from({ length: 6 }, (_, j) => `J${j}`)
  const state: Record<string, string> = {}
  joints.forEach((j, k) => {
    const s = Array(n).fill('g')
    for (let rep = 0; rep < 4; rep++) for (let f = rep * 150 + k * 20; f < rep * 150 + k * 20 + 30; f++) if (f < n) s[f] = 'u'
    state[j] = s.join('')
  })
  const rows = Object.fromEntries(joints.map((j) => [j, Array(n).fill(150)]))
  const marks = findMarks(file({ frames: n, joints, state, per_camera_cpx: { cam0: rows, cam1: rows } }))
  assert.ok(marks.length >= 4, `${marks.length} marks`)
  assert.ok(marks.every((m) => m.end - m.start < 150), 'no mark spans more than one loss event')
})

test('a joint seen in most frames of a span is not marked lost; a joint lost most of the time on and off says so', () => {
  const flicker = Array(F).fill('g')
  for (let f = 0; f < F; f += 4) flicker[f] = 'u'
  assert.deepEqual(findMarks(file({ state: { LEFT_WRIST: flicker.join(''), RIGHT_KNEE: states([]) } })), [])
  const mostly = Array(F).fill('u')
  for (let f = 3; f < 60; f += 3) mostly[f] = 'g'
  const marks = findMarks(file({ state: { LEFT_WRIST: mostly.join(''), RIGHT_KNEE: states([]) } }))
  assert.match(marks[0].sentence, /lost on and off/)
})
