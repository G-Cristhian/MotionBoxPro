// The triangulation comparison (D-004): reading out3d.triangulation_comparison.json, the table's
// wording, and the command the app runs (node --test, after tsc -p tsconfig.main.json).
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { comparisonRows, comparisonSummary, parseComparison, COMPARISON_FILE } = require('../dist/main/shared/comparison.js')
const { compareArgs } = require('../dist/main/main/pipeline.js')

function score(over = {}) {
  return { A: 10, C: 9, difference: -1, percent: -10, low: -1.5, high: -0.5, verdict: 'better', range_reason: null, ...over }
}

// the shape compare_triangulation.py writes (schema 2)
function report(over = {}) {
  return {
    schema: 2,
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
    min_effect_percent: 3,
    run_numbers: { jitter_mm: 11.38, bone_spread_mm: 36.51, missing_percent: 8.16 },
    methods: {
      A: { label: "Today's method", reprojection_px: 9.04, robust_skipped: false, noise_px: null },
      C: { label: 'C: plays down a phone that disagrees', reprojection_px: 8.52, robust_skipped: false, noise_px: { cam0: 5.9 } },
    },
    scores: {
      held_out_px: score({ A: 17.55, C: 17.55, difference: -0.01, percent: -0.05, low: -0.03, high: 0.02, verdict: 'unclear', points: 52497 }),
      jitter_mm: score({ A: 11.23, C: 11.53, difference: 0.3, percent: 2.7, low: 0.02, high: 0.6, verdict: 'slightly_worse', points: 19863 }),
      bone_spread_mm: score({ A: 15.71, C: 15.22, difference: -0.49, percent: -3.1, low: -0.92, high: -0.04, frames: 339 }),
      missing_percent: score({ A: 8.16, C: 7.78, difference: -0.38, percent: -4.6, low: null, high: null, verdict: null, info_only: true, c_adds: 112, c_drops: 29 }),
    },
    held_out: {
      available: true,
      reason: null,
      points: 52497,
      robust_ran: false,
      per_camera: { cam0: { A: 13.36, C: 13.49, points: 17574 }, cam1: { A: 29.25, C: 29.25, points: 17878 }, cam2: { A: 9.61, C: 9.45, points: 17045 } },
    },
    notes: ['With 3 phones, hiding one leaves two.', 'One take is not enough to decide D-004: compare several takes, with each detector.'],
    ...over,
  }
}

test('a report is read with every score, the per-phone scores and the notes', () => {
  const r = parseComparison(JSON.stringify(report()))
  assert.equal(r.frames, 669)
  assert.deepEqual(r.cameras, ['cam0', 'cam1', 'cam2'])
  assert.equal(r.scores.bone_spread_mm.C, 15.22)
  assert.equal(r.scores.bone_spread_mm.frames, 339)
  assert.equal(r.scores.missing_percent.infoOnly, true)
  assert.equal(r.scores.missing_percent.cAdds, 112)
  assert.equal(r.minEffectPercent, 3)
  assert.equal(r.scores.held_out_px.verdict, 'unclear')
  assert.equal(r.heldOut.available, true)
  assert.deepEqual(r.heldOut.perCamera.map((p) => p.camera), ['cam0', 'cam1', 'cam2'])
  assert.equal(r.heldOut.perCamera[1].points, 17878)
  assert.equal(r.methods.C.label, 'C: plays down a phone that disagrees')
  assert.equal(r.notes.length, 2)
})

test('rows follow the table order and put the verdict in words', () => {
  const rows = comparisonRows(parseComparison(JSON.stringify(report())))
  assert.deepEqual(rows.map((r) => r.key), ['held_out_px', 'jitter_mm', 'bone_spread_mm', 'missing_percent'])
  assert.deepEqual(rows.map((r) => r.verdict), [
    'No clear difference',
    'C slightly worse (under the 3% bar)',
    'C better',
    'For information: C has 112 joint-frames today’s method lacks, and lacks 29 it has',
  ])
  assert.deepEqual(rows.map((r) => r.tone), ['muted', 'muted', 'good', 'muted'])
  const bone = rows[2]
  assert.equal(bone.today, '15.7')
  assert.equal(bone.c, '15.2')
  assert.equal(bone.difference, '-0.5 (-3.1%)')
  assert.equal(bone.range, '-0.92 to -0.04')               // two decimals: a range just short of zero shows it
  assert.match(bone.hint, /\(339 of 669 frames\)$/)
  assert.equal(rows[1].difference, '+0.30 (+2.7%)')                 // one decimal: never "3%" under the 3% bar
  assert.equal(rows[0].difference, '-0.01 (-0.1%)')
  assert.equal(rows[3].range, '')
})

test('every verdict has its words, and only the full-size ones are coloured', () => {
  const words = {}
  for (const v of ['better', 'worse', 'slightly_better', 'slightly_worse', 'unclear']) {
    const r = report()
    r.scores.jitter_mm.verdict = v
    const row = comparisonRows(parseComparison(JSON.stringify(r)))[1]
    words[v] = [row.verdict, row.tone]
  }
  assert.deepEqual(words, {
    better: ['C better', 'good'],
    worse: ['C worse', 'bad'],
    slightly_better: ['C slightly better (under the 3% bar)', 'muted'],
    slightly_worse: ['C slightly worse (under the 3% bar)', 'muted'],
    unclear: ['No clear difference', 'muted'],
  })
})

test('the summary names every scored row with its size and ends with the caveat', () => {
  const s = comparisonSummary(parseComparison(JSON.stringify(report())))
  assert.equal(
    s,
    'On this take (3 phones, 669 frames, mediapipe): hide one phone: no clear difference (-0.1%); shakiness before smoothing: ' +
      'C slightly worse (under the 3% bar) (+2.7%); bone length wobble: C better (-3.1%). One take is not enough to decide D-004; compare several.',
  )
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

test('a percentage that rounds to zero shows as plain 0.0, never -0.0', () => {
  const r = report()
  r.scores.held_out_px.percent = -0.04
  assert.equal(comparisonRows(parseComparison(JSON.stringify(r)))[0].difference, '-0.01 (0.0%)')
})

test('the summary says a row with no value is not available instead of leaving it out', () => {
  const two = report({
    cameras: ['cam0', 'cam1'],
    held_out: { available: false, reason: 'needs 3 or more phones; with 2, hiding one leaves one', per_camera: {} },
  })
  two.scores.held_out_px = { A: null, C: null, difference: null, percent: null, low: null, high: null, verdict: null, range_reason: null }
  assert.match(comparisonSummary(parseComparison(JSON.stringify(two))), /^On this take \(2 phones, 669 frames, mediapipe\): hide one phone: not available; shakiness/)
})

test('a take too short for ranges, or a score missing in too much of it, says which', () => {
  const short = report({ resamples: 0 })
  for (const k of ['held_out_px', 'jitter_mm', 'bone_spread_mm']) Object.assign(short.scores[k], { low: null, high: null, verdict: null, range_reason: 'short' })
  const rows = comparisonRows(parseComparison(JSON.stringify(short)))
  assert.ok(rows.slice(0, 3).every((r) => r.verdict === 'No range (take too short)' && r.range === ''))
  const sparse = report()
  Object.assign(sparse.scores.jitter_mm, { low: null, high: null, verdict: null, range_reason: 'sparse' })
  assert.equal(comparisonRows(parseComparison(JSON.stringify(sparse)))[1].verdict, 'No range (the score is missing in too much of the take)')
  assert.match(comparisonSummary(parseComparison(JSON.stringify(sparse))), /shakiness before smoothing: no range \(\+2\.7%\)/)
})

test('files that are not a comparison report are refused with a plain reason', () => {
  assert.throws(() => parseComparison('{not json'), /not valid JSON/)
  assert.throws(() => parseComparison('[1, 2]'), /not a JSON object/)
  assert.throws(() => parseComparison(JSON.stringify(report({ schema: 1 }))), /version 1, this app reads version 2/)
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

// ---- runCompare's stop (D-004 merged with the run keeper of PR #133) ----------------------------------

const { EventEmitter } = require('node:events')
const { runCompare } = require('../dist/main/main/pipeline.js')

/** A stand-in Python that ends by itself with `code` (no pid, so a stop has nothing to kill). */
function endedSpawn(code, said = '') {
  return () => {
    const child = new EventEmitter()
    setImmediate(() => {
      if (said) child.emit('said', said)
      child.emit('exit', code, null)
      child.emit('close', code, null)
    })
    return child
  }
}

test('a comparison whose Python cannot start says why, and its Cancel has nothing to stop', async () => {
  const lines = []
  const handle = runCompare(path.join('out', 'take1'), 'savgol', (l) => lines.push(l), () => {
    throw Object.assign(new Error('spawn python ENOMEM'), { code: 'ENOMEM' })
  })
  const result = await handle.done
  assert.equal(result.ok, false)
  assert.match(result.error, /^Could not start .*ENOMEM/)
  assert.equal(await handle.cancel(), undefined)
})

test('Cancel after the comparison has already failed keeps its own message, and is one stop', async () => {
  const handle = runCompare(path.join('out', 'take1'), 'savgol', () => {}, endedSpawn(1))
  const result = await handle.done
  assert.equal(result.error, 'The comparison stopped with exit code 1')
  const first = handle.cancel()
  assert.equal(handle.cancel(), first, 'a second Cancel started a second stop')
  assert.equal(await first, undefined)
})

// ---- a stop that lands as the comparison finishes (D-004 merge scan, findings 1 and 2) ----------------

const fs = require('node:fs')
const os = require('node:os')
const { COMPARISON_MAY_BE_LEFT } = require('../dist/main/main/pipeline.js')

/** A stand-in Python that is running (it has a pid) until end(code) is called. */
function runningChild() {
  const child = new EventEmitter()
  Object.assign(child, { pid: 4321, exitCode: null, signalCode: null })
  child.end = (code) => {
    child.exitCode = code
    setImmediate(() => {
      child.emit('exit', code, null)
      child.emit('close', code, null)
    })
  }
  return child
}

/** A run folder, holding an older comparison report when `older` is given. */
function runFolder(older) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd004-compare-'))
  if (older) {
    const file = path.join(dir, COMPARISON_FILE)
    fs.writeFileSync(file, JSON.stringify(older))
    const longAgo = new Date(Date.now() - 3600 * 1000)
    fs.utimesSync(file, longAgo, longAgo)
  }
  return dir
}

const saveReport = (dir, r = report()) => fs.writeFileSync(path.join(dir, COMPARISON_FILE), JSON.stringify(r))

test('quitting just as the comparison finishes gives its table and no Task Manager warning', async () => {
  const dir = runFolder()
  const child = runningChild()
  // the Python saves its report and exits while taskkill runs; taskkill then says it "could not be terminated"
  const kill = async () => {
    saveReport(dir)
    child.end(0)
    return 'taskkill ended with exit code 128: ERROR: The process with PID 4321 could not be terminated.'
  }
  const handle = runCompare(dir, 'savgol', () => {}, () => child, kill)
  assert.equal(await handle.cancel(), undefined, 'the stop warned about a comparison that had finished')
  const result = await handle.done
  assert.equal(result.ok, true)
  assert.equal(result.report.frames, 669)
})

test('a Cancel pressed after the comparison saved its report shows the table, not "cancelled"', async () => {
  const dir = runFolder(report({ frames: 1 })) // an older comparison of the same run
  const child = runningChild()
  const handle = runCompare(dir, 'savgol', () => {}, () => child, async () => {
    child.end(1) // taskkill ends the Python while it prints the table it has already saved
    return undefined
  })
  saveReport(dir)
  const stop = handle.cancel()
  const result = await handle.done
  assert.equal(result.ok, true, `a finished comparison was reported as ${JSON.stringify(result)}`)
  assert.equal(result.report.frames, 669, 'the older report was shown instead of the new one')
  assert.equal(await stop, undefined)
})

test('a Cancel in the middle still says cancelled, and keeps the warning when the stop failed', async () => {
  const dir = runFolder(report({ frames: 1 })) // the older report is left as it was
  const child = runningChild()
  const handle = runCompare(dir, 'savgol', () => {}, () => child, async () => {
    child.end(1)
    return 'taskkill ended with exit code 1: ERROR: Access is denied.'
  })
  assert.equal(await handle.cancel(), COMPARISON_MAY_BE_LEFT)
  assert.deepEqual(await handle.done, { ok: false, error: 'Cancelled', stopWarning: COMPARISON_MAY_BE_LEFT })
})
