// The quality timeline's spike graph (SPEC done check 10): the worst joint at each moment, kept visible
// when a long take is drawn narrow, and a click lands on the frame under it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Q } from '../src/features/results/quality.ts'
import type { QualityClass, QualityTable } from '../src/features/results/quality.ts'
import { frameAtX, spikeBins, spikeHeight, worstSeries } from '../src/features/results/timeline.ts'

/** A table from rows of [class, error] per joint per frame. */
function fakeTable(frames: [QualityClass, number | null][][]): QualityTable {
  return {
    frames: frames.length,
    thresholds: { good: 3, bad: 10 },
    jointClass: (f, j) => frames[f][j][0],
    boneClass: () => Q.Unknown,
    jointsAt: (f) => frames[f].map((c) => c[0]),
    bonesAt: () => [],
    errorAt: (f, j) => frames[f][j][1],
  }
}

const G = Q.Good
const B = Q.Bad
const F = Q.Filled

test('each frame takes its worst measured joint, and names it', () => {
  const s = worstSeries(fakeTable([[[G, 1], [G, 2]], [[B, 14], [G, 2]], [[F, null], [G, 2.5]]]), 2)
  assert.deepEqual(Array.from(s.error), [2, 14, 2.5])
  assert.deepEqual(Array.from(s.joint), [1, 0, 1])
})

test('a frame where some joint was filled in is marked unseen, and a frame with nothing measured has no error', () => {
  const s = worstSeries(fakeTable([[[F, null], [G, 1]], [[F, null], [Q.Untracked, null]]]), 2)
  assert.deepEqual(Array.from(s.unseen), [1, 1])
  assert.ok(Number.isNaN(s.error[1]))
  assert.equal(s.joint[1], -1)
})

test('a one-frame spike survives a long take drawn in a few columns', () => {
  const frames: [QualityClass, number | null][][] = Array.from({ length: 1000 }, () => [[G, 1]])
  frames[637] = [[B, 40]]
  const bins = spikeBins(worstSeries(fakeTable(frames), 1), 50)
  assert.equal(bins.length, 50)
  const worst = bins.reduce((a, b) => (b.error > a.error ? b : a))
  assert.deepEqual([worst.error, worst.frame, worst.joint], [40, 637, 0])
})

test('a take shorter than the graph gives one column per frame', () => {
  const bins = spikeBins(worstSeries(fakeTable([[[G, 1]], [[G, 2]], [[G, 3]]]), 1), 400)
  assert.deepEqual(bins.map((b) => b.frame), [0, 1, 2])
})

test('a click lands on the frame under it, never outside the take', () => {
  assert.equal(frameAtX(0, 500, 700), 0)
  assert.equal(frameAtX(250, 500, 700), 350)
  assert.equal(frameAtX(500, 500, 700), 699)
  assert.equal(frameAtX(-5, 500, 700), 0)
})

test('a spike past the top is drawn at the top; no error draws nothing', () => {
  assert.equal(spikeHeight(15, 30), 0.5)
  assert.equal(spikeHeight(90, 30), 1)
  assert.equal(spikeHeight(NaN, 30), 0)
})
