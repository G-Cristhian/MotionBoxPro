// The whole-take table under the quality panel (SPEC done check 14; arm F's table, ported in
// docs/specs/take-results/PLAN.md 1.7): one row per skeleton joint with its share of frames in each state, its mean error,
// and the frames of its largest error and its longest gap. Built from the per-frame quality table
// when the page has it, otherwise from the summary the pipeline keeps in metrics (no jump targets
// then, as the frames are unknown). The backend's quality.summary uses the same rules; a shared
// test file keeps the two in step. No React; tested in test/summary.test.ts.
import { sideOf } from './appearance.ts'
import type { Side } from './appearance.ts'
import { labelOf, ROW_ORDER } from './panel.ts'
import type { PanelRow } from './panel.ts'
import { Q } from './quality.ts'
import type { QualityClass, QualityTable } from './quality.ts'

export interface Shares {
  good: number
  soso: number
  bad: number
  filled: number
  untracked: number
  unknown: number
}

/** The pipeline's whole-take summary (metrics quality.summary; results quality_summary). */
export interface QualitySummary {
  format: number
  frames: number
  thresholds_px: { good: number; bad: number }
  joints: Record<string, Shares & { mean_error_px: number | null }>
  cameras: Record<string, { mean_error_px: number | null; dropped_share: number | null }>
}

export interface SummaryRow {
  /** the skeleton joint, as the pipeline names it */
  rig: string
  label: string
  side: Side
  shares: Shares
  /** mean error over the measured frames, px; null if never measured */
  meanError: number | null
  /** the measured frame with the largest error (the earliest on a tie); null if never measured or unknown */
  largestError: { frame: number; error: number } | null
  /** the longest run of filled-in or untracked frames (the earliest on a tie), and how many of them had no position */
  longestGap: { frame: number; frames: number; untrackedFrames: number } | null
  /** the panel row to jump to, when the skeleton has loaded */
  panelRow: PanelRow | null
}

const SHARE_OF: Partial<Record<QualityClass, keyof Shares>> = {
  [Q.Good]: 'good',
  [Q.SoSo]: 'soso',
  [Q.Bad]: 'bad',
  [Q.Filled]: 'filled',
  [Q.Untracked]: 'untracked',
  [Q.Unknown]: 'unknown',
}

const isMeasured = (q: QualityClass) => q === Q.Good || q === Q.SoSo || q === Q.Bad
const isGap = (q: QualityClass) => q === Q.Filled || q === Q.Untracked

/** One row per panel row, counted from the per-frame table. */
export function rowsFromTable(table: QualityTable, rows: PanelRow[]): SummaryRow[] {
  const frames = table.frames
  return rows.map((row) => {
    const counts: Shares = { good: 0, soso: 0, bad: 0, filled: 0, untracked: 0, unknown: 0 }
    let errorSum = 0
    let errorCount = 0
    let largestError: SummaryRow['largestError'] = null
    let longestGap: SummaryRow['longestGap'] = null
    let runStart = -1
    let runUntracked = 0
    const closeRun = (end: number) => {
      if (runStart < 0) return
      const length = end - runStart
      if (!longestGap || length > longestGap.frames)
        longestGap = { frame: runStart, frames: length, untrackedFrames: runUntracked }
      runStart = -1
      runUntracked = 0
    }
    for (let f = 0; f < frames; f++) {
      const cls = table.jointClass(f, row.jointIndex)
      counts[SHARE_OF[cls] ?? 'unknown']++
      if (isGap(cls)) {
        if (runStart < 0) runStart = f
        if (cls === Q.Untracked) runUntracked++
        continue
      }
      closeRun(f)
      if (!isMeasured(cls)) continue
      const error = table.errorAt(f, row.jointIndex)
      if (error === null) continue
      errorSum += error
      errorCount++
      if (!largestError || error > largestError.error) largestError = { frame: f, error }
    }
    closeRun(frames)
    const n = Math.max(frames, 1)
    const shares: Shares = {
      good: counts.good / n,
      soso: counts.soso / n,
      bad: counts.bad / n,
      filled: counts.filled / n,
      untracked: counts.untracked / n,
      unknown: counts.unknown / n,
    }
    return {
      rig: row.rig,
      label: row.label,
      side: row.side,
      shares,
      meanError: errorCount > 0 ? errorSum / errorCount : null,
      largestError,
      longestGap,
      panelRow: row,
    }
  })
}

/**
 * One row per joint the stored summary describes, in the panel's order (joints the page does not
 * know come last), with no jump targets. `rows` are the panel rows once the skeleton has loaded.
 */
export function rowsFromSummary(summary: QualitySummary, rows: PanelRow[] | null): SummaryRow[] {
  const known = ROW_ORDER.filter((rig) => rig in summary.joints)
  const others = Object.keys(summary.joints).filter((rig) => !ROW_ORDER.includes(rig))
  return [...known, ...others].map((rig) => {
    const { mean_error_px, ...shares } = summary.joints[rig]
    return {
      rig,
      label: labelOf(rig),
      side: sideOf(rig),
      shares: {
        good: shares.good ?? 0,
        soso: shares.soso ?? 0,
        bad: shares.bad ?? 0,
        filled: shares.filled ?? 0,
        untracked: shares.untracked ?? 0,
        unknown: shares.unknown ?? 0,
      },
      meanError: mean_error_px ?? null,
      largestError: null,
      longestGap: null,
      panelRow: rows?.find((r) => r.rig === rig) ?? null,
    }
  })
}

/** "2 frames filled in", "1 frame not tracked", "41 frames filled in or not tracked". */
export function gapText(gap: { frames: number; untrackedFrames: number }): string {
  const what =
    gap.untrackedFrames === 0 ? 'filled in' : gap.untrackedFrames === gap.frames ? 'not tracked' : 'filled in or not tracked'
  return `${gap.frames} ${gap.frames === 1 ? 'frame' : 'frames'} ${what}`
}

/**
 * A share as a percentage that never hides a few frames: above 0 and under 1% reads "<1%", under
 * 100% and over 99% reads ">99%" (arm F, round 2, R2-F1).
 */
export function percent(share: number): string {
  if (share <= 0) return '0%'
  if (share >= 1) return '100%'
  if (share < 0.01) return '<1%'
  if (share > 0.99) return '>99%'
  return `${Math.round(share * 100)}%`
}
