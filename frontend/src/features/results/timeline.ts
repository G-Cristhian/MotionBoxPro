// The quality timeline's spike graph (SPEC done check 10, Gianni's "1a" of 2026-11-26): the worst joint's
// error at each moment of the take, with the moments where some joint was filled in or not tracked marked
// apart. No React; tested in test/timeline.test.ts.
import { Q } from './quality.ts'
import type { QualityTable } from './quality.ts'

export interface WorstSeries {
  frames: number
  /** the largest error of any measured joint on each frame, px; NaN when no joint was measured */
  error: Float32Array
  /** the joint behind that error (skeleton joint index), -1 when none */
  joint: Int16Array
  /** 1 when some joint had no usable measurement on that frame (filled in or not tracked) */
  unseen: Uint8Array
}

export function worstSeries(table: QualityTable, joints: number): WorstSeries {
  const F = table.frames
  const error = new Float32Array(F).fill(NaN)
  const joint = new Int16Array(F).fill(-1)
  const unseen = new Uint8Array(F)
  for (let f = 0; f < F; f++) {
    for (let j = 0; j < joints; j++) {
      const cls = table.jointClass(f, j)
      if (cls === Q.Filled || cls === Q.Untracked) unseen[f] = 1
      const e = table.errorAt(f, j)
      if (e !== null && Number.isFinite(e) && !(e <= error[f])) {
        error[f] = e
        joint[f] = j
      }
    }
  }
  return { frames: F, error, joint, unseen }
}

export interface SpikeBin {
  /** the largest error in the column, px; NaN when nothing in it was measured */
  error: number
  /** the frame with that error (the column's first frame when nothing was measured) */
  frame: number
  /** the joint behind it, -1 when none */
  joint: number
  /** some joint was filled in or not tracked somewhere in the column */
  unseen: boolean
}

/**
 * The series squeezed into `columns` columns for drawing: each column keeps its worst frame, so a
 * one-frame spike never disappears when a long take is drawn narrow. A take shorter than `columns`
 * gives one column per frame.
 */
export function spikeBins(series: WorstSeries, columns: number): SpikeBin[] {
  const F = series.frames
  const n = Math.max(0, Math.min(F, Math.floor(columns)))
  const bins: SpikeBin[] = []
  for (let c = 0; c < n; c++) {
    const start = Math.floor((c * F) / n)
    const end = Math.max(start + 1, Math.floor(((c + 1) * F) / n))
    let bin: SpikeBin = { error: NaN, frame: start, joint: -1, unseen: false }
    for (let f = start; f < end; f++) {
      if (series.unseen[f]) bin.unseen = true
      const e = series.error[f]
      if (Number.isFinite(e) && !(e <= bin.error)) bin = { ...bin, error: e, frame: f, joint: series.joint[f] }
    }
    bins.push(bin)
  }
  return bins
}

/**
 * Where column `i` of `columns` sits across a graph `width` pixels wide, and how wide it is: the columns always
 * fill the whole width, so a short take's spikes line up with the playhead (scan of 2026-11-28, C-F1).
 */
export function columnBox(i: number, columns: number, width: number): { x: number; w: number } {
  if (columns <= 0) return { x: 0, w: 0 }
  const w = width / columns
  return { x: i * w, w }
}

/** The column under a point `x` pixels across, inside 0 to columns - 1. */
export function columnAt(x: number, width: number, columns: number): number {
  if (columns <= 0 || width <= 0) return 0
  return Math.min(columns - 1, Math.max(0, Math.floor((x / width) * columns)))
}

/** The frame under a point `x` pixels across a graph `width` pixels wide, inside 0 to frames - 1. */
export function frameAtX(x: number, width: number, frames: number): number {
  if (frames <= 0 || width <= 0) return 0
  const f = Math.floor((x / width) * frames)
  return Math.min(frames - 1, Math.max(0, f))
}

/** Steps the graph's top snaps to, px, so its label reads as a round number. */
const TOPS = [30, 50, 100, 200, 500, 1000]

/**
 * The error drawn at the top of the graph: at least three times the bad line, and high enough for
 * nineteen moments in twenty, so a handful of wild frames (often at the very start or end of a take)
 * do not flatten everything else. Larger errors are drawn at the top.
 */
export function scaleTop(series: WorstSeries, bad: number): number {
  const errors = Array.from(series.error).filter(Number.isFinite).sort((a, b) => a - b)
  const p95 = errors.length ? errors[Math.min(errors.length - 1, Math.floor(errors.length * 0.95))] : 0
  const want = Math.max(bad * 3, p95)
  return TOPS.find((t) => t >= want) ?? TOPS[TOPS.length - 1]
}

/**
 * Height of a spike as a share of the graph, on a log scale (log of 1 + error), so the 3 px and
 * 10 px lines sit well apart while spikes of hundreds of pixels still fit. Past `top`, the top.
 */
export function spikeHeight(error: number, top: number): number {
  if (!Number.isFinite(error) || top <= 0 || error <= 0) return 0
  return Math.min(1, Math.log1p(error) / Math.log1p(top))
}
