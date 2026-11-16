// The triangulation comparison (D-004): reading out3d.triangulation_comparison.json, the table's
// wording, and the command the app runs (node --test, after tsc -p tsconfig.main.json).
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { comparisonRows, comparisonSummary, parseComparison, COMPARISON_FILE } = require('../dist/main/shared/comparison.js')
const { compareArgs } = require('../dist/main/main/pipeline.js')

function score(over = {}) {
  return { A: 10, C: 9, difference: -1, percent: -10, low: -1.5, high: -0.5, verdict: 'better', ...over }
}

// the shape compare_triangulation.py writes (schema 1)
function report(over = {}) {
  return {
    schema: 1,
    created: '2026-11-16T15:00:00-08:00',
    out: '/o/out3d.json',
    calibration: '/o/calibration.json',
    detector: 'mediapipe',
    smoother: 'savgol',
    cameras: ['cam0', 'cam1', 'cam2'],
    frames: 669,
    fps: 30,
    block_frames: 30,
    resamples: 1000,
    methods: {
      A: { label: "Today's method", reprojection_px: 9.04, robust_skipped: false, noise_px: null },
      C: { label: 'C: plays down a phone that disagrees', reprojection_px: 8.52, robust_skipped: false, noise_px: { cam0: 5.9 } },
    },
    scores: {
      held_out_px: score({ A: 17.55, C: 17.55, difference: -0.01, percent: -0.05, low: -0.03, high: 0.02, verdict: 'unclear' }),
      jitter_mm: score({ A: 11.38, C: 11.46, difference: 0.08, percent: 0.7, low: 0.02, high: 0.6, verdict: 'worse' }),
      bone_spread_mm: score({ A: 36.51, C: 26.76, difference: -9.74, percent: -26.7, low: -18.18, high: -0.33 }),
      missing_percent: score({ A: 8.16, C: 7.78, difference: -0.38, percent: -4.6, low: -0.83, high: -0.07 }),
    },
    held_out: {
      available: true,
      reason: null,
      points: 52497,
      robust_ran: false,
      per_camera: { cam0: { A: 13.36, C: 13.49, points: 17574 }, cam1: { A: 29.25, C: 29.25, points: 17878 }, cam2: { A: 9.61, C: 9.45, points: 17045 } },
    },
    notes: ['With 3 phones, hiding one leaves two.'],
    ...over,
  }
}

test('a report is read with every score, the per-phone scores and the notes', () => {
  const r = parseComparison(JSON.stringify(report()))
  assert.equal(r.frames, 669)
  assert.deepEqual(r.cameras, ['cam0', 'cam1', 'cam2'])
  assert.equal(r.scores.bone_spread_mm.C, 26.76)
  assert.equal(r.scores.held_out_px.verdict, 'unclear')
  assert.equal(r.heldOut.available, true)
  assert.deepEqual(r.heldOut.perCamera.map((p) => p.camera), ['cam0', 'cam1', 'cam2'])
  assert.equal(r.heldOut.perCamera[1].points, 17878)
  assert.equal(r.methods.C.label, 'C: plays down a phone that disagrees')
  assert.deepEqual(r.notes, ['With 3 phones, hiding one leaves two.'])
})

test('rows follow the table order and put the verdict in words', () => {
  const rows = comparisonRows(parseComparison(JSON.stringify(report())))
  assert.deepEqual(rows.map((r) => r.key), ['held_out_px', 'jitter_mm', 'bone_spread_mm', 'missing_percent'])
  assert.deepEqual(rows.map((r) => r.verdict), ['No clear difference', 'C worse', 'C better', 'C better'])
  assert.deepEqual(rows.map((r) => r.tone), ['muted', 'bad', 'good', 'good'])
  const bone = rows[2]
  assert.equal(bone.today, '36.5')
  assert.equal(bone.c, '26.8')
  assert.equal(bone.difference, '-9.7 (-27%)')
  assert.equal(bone.range, '-18.2 to -0.3')
  assert.equal(rows[1].difference, '+0.08 (+1%)')
  assert.equal(rows[0].difference, '-0.01 (0%)')            // -0.05% rounds to zero: no "-0%"
})

test('the summary names what C is better and worse on', () => {
  const s = comparisonSummary(parseComparison(JSON.stringify(report())))
  assert.match(s, /^C is better on bone length wobble, joints missing; C is worse on shakiness before smoothing \(3 phones, 669 frames, mediapipe\)\.$/)
  const flat = report()
  for (const k of Object.keys(flat.scores)) flat.scores[k].verdict = 'unclear'
  assert.match(comparisonSummary(parseComparison(JSON.stringify(flat))), /^No clear difference between today’s method and C/)
})

test('with two phones the left-out row gives the reason instead of a verdict', () => {
  const two = report({
    cameras: ['cam0', 'cam1'],
    held_out: { available: false, reason: 'needs 3 or more phones; with 2, hiding one leaves one', per_camera: {} },
  })
  two.scores.held_out_px = { A: null, C: null, difference: null, percent: null, low: null, high: null, verdict: null }
  const row = comparisonRows(parseComparison(JSON.stringify(two)))[0]
  assert.equal(row.verdict, 'Not available: needs 3 or more phones; with 2, hiding one leaves one')
  assert.equal(row.today, '–')
  assert.equal(row.difference, '–')
  assert.equal(row.range, '')
})

test('a take too short for ranges says so rather than giving a verdict', () => {
  const short = report({ resamples: 0 })
  for (const k of Object.keys(short.scores)) Object.assign(short.scores[k], { low: null, high: null, verdict: null })
  const rows = comparisonRows(parseComparison(JSON.stringify(short)))
  assert.ok(rows.every((r) => r.verdict === 'No range (take too short)' && r.range === ''))
})

test('files that are not a comparison report are refused with a plain reason', () => {
  assert.throws(() => parseComparison('{not json'), /not valid JSON/)
  assert.throws(() => parseComparison('[1, 2]'), /not a JSON object/)
  assert.throws(() => parseComparison(JSON.stringify(report({ schema: 2 }))), /version 2, this app reads version 1/)
  assert.throws(() => parseComparison(JSON.stringify(report({ scores: undefined }))), /has no scores/)
  const noJitter = report()
  delete noJitter.scores.jitter_mm
  assert.throws(() => parseComparison(JSON.stringify(noJitter)), /no "jitter_mm" score/)
  const odd = report()
  odd.scores.jitter_mm.verdict = 'maybe'
  assert.throws(() => parseComparison(JSON.stringify(odd)), /unknown verdict "maybe"/)
})

test('compareArgs points at the files pipelineArgs writes, with the run’s smoother', () => {
  const out = path.resolve('/out/t1')
  assert.deepEqual(compareArgs(out, 'butterworth'), [
    '-u',
    '-m',
    'mocap_pipeline.compare_triangulation',
    '--out',
    path.join(out, 'out3d.json'),
    '--calibration',
    path.join(out, 'calibration.json'),
    '--smoother',
    'butterworth',
  ])
  assert.equal(COMPARISON_FILE, 'out3d.triangulation_comparison.json')
})
