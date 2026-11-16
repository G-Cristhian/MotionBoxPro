/**
 * The triangulation comparison (decision D-004): reads
 * out3d.triangulation_comparison.json, which
 * backend/mocap_pipeline/compare_triangulation.py writes, and turns it into
 * the rows of the table in the result panel. Used by the main process (to
 * check the file) and by the page (to draw the table).
 */
import type { ComparisonReport, ComparisonScore, ComparisonScoreKey } from './types'

export const COMPARISON_SCHEMA = 1
export const COMPARISON_FILE = 'out3d.triangulation_comparison.json'

export const SCORE_ORDER: ComparisonScoreKey[] = ['held_out_px', 'jitter_mm', 'bone_spread_mm', 'missing_percent']

/** Label, a one-line explanation, and decimals for each score. Lower is better for all of them. */
export const SCORE_INFO: Record<ComparisonScoreKey, { label: string; hint: string; unit: string; digits: number }> = {
  held_out_px: {
    label: 'Hide one phone: how far off its view',
    hint: '3D from the other phones, drawn into the hidden phone and compared with what it saw',
    unit: 'px',
    digits: 2,
  },
  jitter_mm: {
    label: 'Shakiness before smoothing',
    hint: 'how much each joint jumps from frame to frame (real movement counts too)',
    unit: 'mm/frame²',
    digits: 2,
  },
  bone_spread_mm: {
    label: 'Bone length wobble',
    hint: 'how much each bone’s length changes over the take; a real bone does not change',
    unit: 'mm',
    digits: 1,
  },
  missing_percent: {
    label: 'Joints missing',
    hint: 'joints with no 3D point before smoothing',
    unit: '%',
    digits: 1,
  },
}

export interface ComparisonRow {
  key: ComparisonScoreKey
  label: string
  hint: string
  unit: string
  today: string
  c: string
  /** C minus today, with the percentage */
  difference: string
  /** "-18.2 to -0.3", or empty */
  range: string
  verdict: string
  /** CSS class: good, bad or muted */
  tone: 'good' | 'bad' | 'muted'
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function score(v: unknown, key: string): ComparisonScore {
  const s = obj(v)
  if (!s) throw new Error(`the comparison file has no "${key}" score`)
  const verdict = s.verdict
  if (verdict !== null && verdict !== 'better' && verdict !== 'worse' && verdict !== 'unclear') {
    throw new Error(`the "${key}" score has an unknown verdict ${JSON.stringify(verdict)}`)
  }
  return {
    A: num(s.A),
    C: num(s.C),
    difference: num(s.difference),
    percent: num(s.percent),
    low: num(s.low),
    high: num(s.high),
    verdict: verdict ?? null,
  }
}

/** The JSON text of a comparison file, checked. Throws an Error with a plain message when it is not one. */
export function parseComparison(text: string): ComparisonReport {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error('the comparison file is not valid JSON')
  }
  const d = obj(raw)
  if (!d) throw new Error('the comparison file is not a JSON object')
  if (d.schema !== COMPARISON_SCHEMA) {
    throw new Error(`the comparison file is version ${JSON.stringify(d.schema)}, this app reads version ${COMPARISON_SCHEMA}; update the app or rerun the comparison`)
  }
  const scoresIn = obj(d.scores)
  if (!scoresIn) throw new Error('the comparison file has no scores')
  const scores = {} as Record<ComparisonScoreKey, ComparisonScore>
  for (const key of SCORE_ORDER) scores[key] = score(scoresIn[key], key)

  const held = obj(d.held_out) ?? {}
  const perCameraIn = obj(held.per_camera) ?? {}
  const perCamera = Object.entries(perCameraIn).map(([camera, v]) => {
    const c = obj(v) ?? {}
    return { camera, A: num(c.A), C: num(c.C), points: num(c.points) ?? 0 }
  })
  const methodsIn = obj(d.methods) ?? {}
  const method = (m: 'A' | 'C', fallback: string) => {
    const x = obj(methodsIn[m]) ?? {}
    return { label: str(x.label) ?? fallback, reprojectionPx: num(x.reprojection_px), robustSkipped: x.robust_skipped === true }
  }
  return {
    schema: COMPARISON_SCHEMA,
    detector: str(d.detector) ?? '',
    smoother: str(d.smoother) ?? '',
    cameras: Array.isArray(d.cameras) ? d.cameras.filter((c): c is string => typeof c === 'string') : [],
    frames: num(d.frames) ?? 0,
    resamples: num(d.resamples) ?? 0,
    scores,
    heldOut: { available: held.available === true, reason: str(held.reason), perCamera },
    methods: { A: method('A', 'Today’s method'), C: method('C', 'C') },
    notes: Array.isArray(d.notes) ? d.notes.filter((n): n is string => typeof n === 'string') : [],
  }
}

function fix(v: number | null, digits: number): string {
  return v === null ? '–' : v.toFixed(digits)
}

/** With a + for a rise; a value that rounds to zero is shown as plain 0 (never "-0" or "+0"). */
function signed(v: number, digits: number): string {
  const s = v.toFixed(digits)
  if (Number(s) === 0) return (0).toFixed(digits)
  return v > 0 ? `+${s}` : s
}

/** One row per score, in table order, with the words for the verdict. */
export function comparisonRows(report: ComparisonReport): ComparisonRow[] {
  return SCORE_ORDER.map((key) => {
    const info = SCORE_INFO[key]
    const s = report.scores[key]
    let difference = '–'
    if (s.difference !== null) {
      difference = signed(s.difference, info.digits)
      if (s.percent !== null) difference += ` (${signed(s.percent, 0)}%)`
    }
    const range = s.low !== null && s.high !== null ? `${fix(s.low, info.digits)} to ${fix(s.high, info.digits)}` : ''
    let verdict: string
    let tone: ComparisonRow['tone'] = 'muted'
    if (key === 'held_out_px' && !report.heldOut.available) {
      verdict = `Not available: ${report.heldOut.reason ?? 'needs 3 or more phones'}`
    } else if (s.verdict === 'better') {
      verdict = 'C better'
      tone = 'good'
    } else if (s.verdict === 'worse') {
      verdict = 'C worse'
      tone = 'bad'
    } else if (s.verdict === 'unclear') {
      verdict = 'No clear difference'
    } else if (s.A === null || s.C === null) {
      verdict = 'No value for this take'
    } else {
      verdict = 'No range (take too short)'
    }
    return { key, label: info.label, hint: info.hint, unit: info.unit, today: fix(s.A, info.digits), c: fix(s.C, info.digits), difference, range, verdict, tone }
  })
}

/** A one-line plain summary of the table, for the top of the box. */
export function comparisonSummary(report: ComparisonReport): string {
  const rows = comparisonRows(report)
  const better = rows.filter((r) => r.tone === 'good').map((r) => r.label.toLowerCase())
  const worse = rows.filter((r) => r.tone === 'bad').map((r) => r.label.toLowerCase())
  const phones = `${report.cameras.length} phones, ${report.frames} frames, ${report.detector || 'unknown detector'}`
  if (!better.length && !worse.length) return `No clear difference between today’s method and C on this take (${phones}).`
  const parts = []
  if (better.length) parts.push(`C is better on ${better.join(', ')}`)
  if (worse.length) parts.push(`C is worse on ${worse.join(', ')}`)
  return `${parts.join('; ')} (${phones}).`
}
