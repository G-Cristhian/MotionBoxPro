// The "at a glance" numbers (SPEC done check 12): graded at the desktop tester's thresholds.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { glanceRows, grade } from '../src/features/results/glance.ts'
import type { ApiGlance } from '../src/features/results/glance.ts'

const take: ApiGlance = {
  calibration_worst_px: 10.31,
  triangulation_mean_px: 5.07,
  bone_spread_mm: 8,
  missing_percent: 6.47,
  upright_frames: 177,
  total_s: 380.9,
}

test('a real take reads as the desktop shows it: bad calibration, middling error, good bones and height', () => {
  const rows = glanceRows(take)
  assert.deepEqual(
    rows.map((r) => [r.label, r.value, r.grade]),
    [
      ['Calibration error, worst camera', '10.31 px', 'bad'],
      ['Triangulation error, mean', '5.07 px', ''],
      ['Bone length spread', '8.0 mm', 'good'],
      ['Joints missing', '6.5 %', ''],
      ['Upright frames for height', '177', 'good'],
      ['Total time', '381 s', ''],
    ],
  )
})

test('each threshold edge counts on the side the desktop puts it', () => {
  assert.equal(grade(3, 3, 10), 'good')
  assert.equal(grade(3.01, 3, 10), '')
  assert.equal(grade(10, 3, 10), 'bad')
  // higher is better for upright frames
  assert.equal(grade(30, 30, 10), 'good')
  assert.equal(grade(29, 30, 10), '')
  assert.equal(grade(10, 30, 10), 'bad')
})

test('a number the run did not record shows a dash and no grade', () => {
  const rows = glanceRows({ ...take, calibration_worst_px: null, upright_frames: null })
  assert.deepEqual([rows[0].value, rows[0].grade], ['–', ''])
  assert.deepEqual([rows[4].value, rows[4].grade], ['–', ''])
})

test('every graded row says its rule in words, so colour is never the only signal', () => {
  for (const row of glanceRows(take).slice(0, 5)) assert.ok(row.rule.length > 0, row.label)
})
