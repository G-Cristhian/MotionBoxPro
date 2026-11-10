// The whole-take table under the panel (SPEC done check 14): per skeleton joint, the share of frames
// in each state, its mean error, and where its largest error and longest gap are. The backend
// computes the same summary for metrics.json (backend/mocap_pipeline/quality.py, summary); both
// suites read backend/tests/data/quality_small.json and its .summary.json, so they cannot drift.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { panelRows } from '../src/features/results/panel.ts'
import { buildQualityTable } from '../src/features/results/quality.ts'
import { checkQualityFile } from '../src/features/results/qualityFile.ts'
import type { QualityFile } from '../src/features/results/qualityFile.ts'
import { gapText, percent, rowsFromSummary, rowsFromTable } from '../src/features/results/summary.ts'
import type { QualitySummary } from '../src/features/results/summary.ts'

const DATA = new URL('../../backend/tests/data/', import.meta.url)
const small = JSON.parse(readFileSync(new URL('quality_small.json', DATA), 'utf8')) as QualityFile
const expected = JSON.parse(readFileSync(new URL('quality_small.summary.json', DATA), 'utf8')) as QualitySummary

const bvhJoints = ['Hip', 'Spine', 'LeftKnee', 'Neck', 'NeckEnd']

function tableRows(file: QualityFile = small) {
  const check = checkQualityFile(file, file.frames)
  assert.ok(check.ok)
  const rows = panelRows(bvhJoints)
  return rowsFromTable(buildQualityTable(check.file, bvhJoints, []), rows)
}

test('shares counted from the per-frame data match counts made by hand', () => {
  const knee = tableRows().find((r) => r.rig === 'LeftKnee')!
  // ggssbrfu: rejected counts as bad
  assert.deepEqual(knee.shares, { good: 2 / 8, soso: 2 / 8, bad: 2 / 8, filled: 1 / 8, untracked: 1 / 8, unknown: 0 })
  assert.ok(Math.abs(knee.meanError! - 38 / 6) < 0.01)
  const head = tableRows().find((r) => r.rig === 'Head')!
  assert.deepEqual(head.shares, { good: 6 / 8, soso: 1 / 8, bad: 0, filled: 1 / 8, untracked: 0, unknown: 0 })
})

test('the browser rows and the pipeline summary agree on the same file', () => {
  for (const row of tableRows()) {
    const theirs = expected.joints[row.rig]
    if (!theirs) continue // a skeleton joint the small file does not describe
    for (const key of ['good', 'soso', 'bad', 'filled', 'untracked', 'unknown'] as const) {
      assert.ok(Math.abs(row.shares[key] - theirs[key]) < 1e-9, `${row.rig} ${key}`)
    }
    if (theirs.mean_error_px === null) assert.equal(row.meanError, null, row.rig)
    else assert.ok(Math.abs(row.meanError! - theirs.mean_error_px) < 0.01, row.rig)
  }
})

test('the largest error points at the frame with the largest measured error', () => {
  const knee = tableRows().find((r) => r.rig === 'LeftKnee')!
  // 15 px on frame 5 is the rejected (r) frame: still measured, still its number
  assert.deepEqual(knee.largestError, { frame: 5, error: 15 })
  const head = tableRows().find((r) => r.rig === 'Head')!
  assert.deepEqual(head.largestError, { frame: 1, error: 4 })
  assert.equal(tableRows().find((r) => r.rig === 'Hip')!.largestError, null)
})

test('the longest gap points at the start of the longest run of filled-in or untracked frames', () => {
  const knee = tableRows().find((r) => r.rig === 'LeftKnee')!
  assert.deepEqual(knee.longestGap, { frame: 6, frames: 2, untrackedFrames: 1 })
  const head = tableRows().find((r) => r.rig === 'Head')!
  assert.deepEqual(head.longestGap, { frame: 4, frames: 1, untrackedFrames: 0 })
  const hip = tableRows().find((r) => r.rig === 'Hip')!
  assert.deepEqual(hip.longestGap, { frame: 0, frames: 8, untrackedFrames: 8 })
  // a joint with no quality data has no gap to point at
  assert.equal(tableRows().find((r) => r.rig === 'Spine')!.longestGap, null)
})

test('the earliest of two equal gaps or errors is the one pointed at', () => {
  const file = structuredClone(small)
  file.state.LEFT_KNEE = 'gfgfgggg'
  file.error_cpx.LEFT_KNEE = [500, null, 500, null, 100, 100, 100, 100]
  const knee = tableRows(file).find((r) => r.rig === 'LeftKnee')!
  assert.deepEqual(knee.longestGap, { frame: 1, frames: 1, untrackedFrames: 0 })
  assert.deepEqual(knee.largestError, { frame: 0, error: 5 })
})

test('rows come in the panel order and carry the panel row to jump to', () => {
  const rows = tableRows()
  assert.deepEqual(rows.map((r) => r.label), ['Head', 'Neck', 'Spine', 'Hip', 'Left knee'])
  assert.equal(rows[0].panelRow?.jointIndex, bvhJoints.indexOf('NeckEnd'))
})

test('rows from the stored summary have the same numbers but no jump targets', () => {
  const rows = rowsFromSummary(expected, panelRows(bvhJoints))
  // only the joints the summary describes, in the panel order
  assert.deepEqual(rows.map((r) => r.rig), ['Head', 'Spine', 'Hip', 'LeftKnee'])
  const knee = rows.find((r) => r.rig === 'LeftKnee')!
  assert.equal(knee.shares.bad, 0.25)
  assert.equal(knee.meanError, expected.joints.LeftKnee.mean_error_px)
  assert.equal(knee.largestError, null)
  assert.equal(knee.longestGap, null)
  assert.equal(knee.panelRow?.rig, 'LeftKnee')
})

test('rows from the summary still come in order before the skeleton has loaded', () => {
  const rows = rowsFromSummary(expected, null)
  assert.deepEqual(rows.map((r) => r.label), ['Head', 'Spine', 'Hip', 'Left knee'])
  assert.equal(rows[0].panelRow, null)
})

test('a summary with joints the page does not know lists them after the known ones', () => {
  const odd: QualitySummary = structuredClone(expected)
  odd.joints.Tail = { ...odd.joints.Hip }
  const rigs = rowsFromSummary(odd, null).map((r) => r.rig)
  assert.equal(rigs[rigs.length - 1], 'Tail')
})

test('a tiny share never reads as 0% and a nearly whole one never as 100%', () => {
  assert.equal(percent(0), '0%')
  assert.equal(percent(0.004), '<1%')
  assert.equal(percent(0.009), '<1%')
  assert.equal(percent(0.25), '25%')
  assert.equal(percent(0.996), '>99%')
  assert.equal(percent(1), '100%')
})

test('a gap is worded by what it holds', () => {
  assert.equal(gapText({ frames: 2, untrackedFrames: 0 }), '2 frames filled in')
  assert.equal(gapText({ frames: 1, untrackedFrames: 1 }), '1 frame not tracked')
  assert.equal(gapText({ frames: 41, untrackedFrames: 9 }), '41 frames filled in or not tracked')
})
