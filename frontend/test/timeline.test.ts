// The quality timeline's spike graph (SPEC done check 10): the worst joint at each moment, kept visible
// when a long take is drawn narrow, and a click lands on the frame under it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Q } from '../src/features/results/quality.ts'
import type { QualityClass, QualityTable } from '../src/features/results/quality.ts'
import { columnAt, columnBox, frameAtX, scaleTop, spikeBins, spikeHeight, worstSeries } from '../src/features/results/timeline.ts'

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
  assert.equal(spikeHeight(30, 30), 1)
  assert.equal(spikeHeight(90, 30), 1)
  assert.equal(spikeHeight(NaN, 30), 0)
  assert.equal(spikeHeight(0, 30), 0)
})

test('the good and bad lines sit well apart even when the top is hundreds of pixels', () => {
  // the real take of 2026-11-28 had 564 of 669 frames over 10 px and a worst of 777 px
  for (const top of [30, 100, 500]) {
    const gap = spikeHeight(10, top) - spikeHeight(3, top)
    assert.ok(gap >= 0.15, `top ${top}: lines only ${gap.toFixed(2)} apart`)
    assert.ok(spikeHeight(10, top) < 0.75, `top ${top}: the bad line is near the top`)
  }
})

test('the top follows most of the take, not its wildest frame, and snaps to a round number', () => {
  const series = (errors: number[]) => worstSeries(fakeTable(errors.map((e) => [[G, e]])), 1)
  // mostly 12 to 40 px with one 777 px frame: the top is 50, not 1000
  const take = Array.from({ length: 100 }, (_, i) => 12 + (i % 29))
  take[99] = 777
  assert.equal(scaleTop(series(take), 10), 50)
  // a clean take still shows the bad line well below the top
  assert.equal(scaleTop(series([1, 2, 2, 3]), 10), 30)
})

test('a short take fills the whole graph, so its spikes, the playhead and clicks agree (scan C-F1)', () => {
  // 150 frames on a 700 px graph: the spikes used to end at x = 300 while the playhead spanned 700 px
  const frames = 150
  const width = 700
  const bins = spikeBins(worstSeries(fakeTable(Array.from({ length: frames }, () => [[G, 1]])), 1), Math.floor(width / 2))
  assert.equal(bins.length, frames)
  const last = columnBox(bins.length - 1, bins.length, width)
  assert.ok(Math.abs(last.x + last.w - width) < 1e-9)
  // the playhead for frame 75 is drawn at (75 + 0.5) / 150 of the width; the column under it is frame 75's
  const playheadX = ((75 + 0.5) / frames) * width
  assert.equal(bins[columnAt(playheadX, width, bins.length)].frame, 75)
})
