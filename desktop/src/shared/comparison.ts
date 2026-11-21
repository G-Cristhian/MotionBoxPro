/**
 * The triangulation comparison (decision D-004): reads
 * out3d.triangulation_comparison.json, which
 * backend/mocap_pipeline/compare_triangulation.py writes, and turns it into
 * the rows of the table in the result panel. Used by the main process (to
 * check the file) and by the page (to draw the table).
 */
import type { ComparisonReport, ComparisonScore, ComparisonScoreKey, ComparisonVerdict } from './types'

export const COMPARISON_SCHEMA = 2
export const COMPARISON_FILE = 'out3d.triangulation_comparison.json'

export const SCORE_ORDER: ComparisonScoreKey[] = ['held_out_px', 'jitter_mm', 'bone_spread_mm', 'missing_percent']

const VERDICTS: ComparisonVerdict[] = ['better', 'worse', 'slightly_better', 'slightly_worse', 'unclear']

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
    hint: 'how much each joint jumps from frame to frame, on the joints both methods have (real movement counts too)',
    unit: 'mm/frame²',
    digits: 2,
  },
  bone_spread_mm: {
    label: 'Bone length wobble',
    hint: 'how much each bone’s length changes, on frames where every joint was measured; a real bone does not change',
    unit: 'mm',
    digits: 1,
  },
  missing_percent: {
    label: 'Joints missing',
    hint: 'joints with no 3D point before smoothing; for information, not a sign of better 3D on its own',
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
  const verdict = s.verdict ?? null
  if (verdict !== null && !VERDICTS.includes(verdict as ComparisonVerdict)) {
    throw new Error(`the "${key}" score has an unknown verdict ${JSON.stringify(verdict)}`)
  }
  const reason = s.range_reason ?? null
  return {
    A: num(s.A),
    C: num(s.C),
    difference: num(s.difference),
    percent: num(s.percent),
    low: num(s.low),
    high: num(s.high),
    verdict: verdict as ComparisonVerdict | null,
    rangeReason: reason === 'short' || reason === 'sparse' ? reason : null,
    infoOnly: s.info_only === true,
    cAdds: num(s.c_adds),
    cDrops: num(s.c_drops),
    frames: num(s.frames),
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
    minEffectPercent: num(d.min_effect_percent) ?? 3,
    scores,
    heldOut: { available: held.available === true, reason: str(held.reason), perCamera },
    methods: { A: method('A', 'Today’s method'), C: method('C', 'C') },
    notes: Array.isArray(d.notes) ? d.notes.filter((n): n is string => typeof n === 'string') : [],
  }
}

/** A value that rounds to zero is shown as plain 0, never "-0.0". */
function fix(v: number | null, digits: number): string {
  if (v === null) return '–'
  const s = v.toFixed(digits)
  return Number(s) === 0 ? (0).toFixed(digits) : s
}

/** With a + for a rise; a value that rounds to zero is shown as plain 0 (never "-0" or "+0"). */
function signed(v: number, digits: number): string {
  const s = v.toFixed(digits)
  if (Number(s) === 0) return (0).toFixed(digits)
  return v > 0 ? `+${s}` : s
}

function verdictWords(report: ComparisonReport, key: ComparisonScoreKey, s: ComparisonScore): { verdict: string; tone: ComparisonRow['tone'] } {
  const bar = `${report.minEffectPercent}%`
  if (key === 'held_out_px' && !report.heldOut.available) return { verdict: `Not available: ${report.heldOut.reason ?? 'needs 3 or more phones'}`, tone: 'muted' }
  if (s.infoOnly) {
    const parts = s.cAdds !== null && s.cDrops !== null ? `: C has ${s.cAdds} joint-frames today’s method lacks, and lacks ${s.cDrops} it has` : ''
    return { verdict: `For information${parts}`, tone: 'muted' }
  }
  switch (s.verdict) {
    case 'better':
      return { verdict: 'C better', tone: 'good' }
    case 'worse':
      return { verdict: 'C worse', tone: 'bad' }
    case 'slightly_better':
      return { verdict: `C slightly better (under the ${bar} bar)`, tone: 'muted' }
    case 'slightly_worse':
      return { verdict: `C slightly worse (under the ${bar} bar)`, tone: 'muted' }
    case 'unclear':
      return { verdict: 'No clear difference', tone: 'muted' }
  }
  if (s.A === null || s.C === null) return { verdict: 'No value for this take', tone: 'muted' }
  if (s.rangeReason === 'sparse') return { verdict: 'No range (the score is missing in too much of the take)', tone: 'muted' }
  return { verdict: 'No range (take too short)', tone: 'muted' }
}

/** One row per score, in table order, with the words for the verdict. */
export function comparisonRows(report: ComparisonReport): ComparisonRow[] {
  return SCORE_ORDER.map((key) => {
    const info = SCORE_INFO[key]
    const s = report.scores[key]
    let difference = '–'
    if (s.difference !== null) {
      difference = signed(s.difference, info.digits)
      // one decimal, so 2.7% is never shown as "3%" beside "under the 3% bar"
      if (s.percent !== null) difference += ` (${signed(s.percent, 1)}%)`
    }
    // at least two decimals, so a range that stops just short of zero does not print as touching it
    const rd = Math.max(info.digits, 2)
    const range = s.low !== null && s.high !== null ? `${fix(s.low, rd)} to ${fix(s.high, rd)}` : ''
    let hint = info.hint
    if (key === 'bone_spread_mm' && s.frames !== null && s.frames < report.frames) hint += ` (${s.frames} of ${report.frames} frames)`
    return { key, label: info.label, hint, unit: info.unit, today: fix(s.A, info.digits), c: fix(s.C, info.digits), difference, range, ...verdictWords(report, key, s) }
  })
}

/**
 * The line above the table: every scored row (all but the information-only one) with its result
 * and size, or "not available" when it has no value, then the caveat. A single take cannot decide
 * D-004, so it never says "C is better" without it.
 */
export function comparisonSummary(report: ComparisonReport): string {
  const phrases: string[] = []
  for (const row of comparisonRows(report)) {
    const s = report.scores[row.key]
    if (s.infoOnly) continue
    const name = row.label.split(':')[0].toLowerCase()
    if (s.A === null || s.C === null) {
      phrases.push(`${name}: not available`)
      continue
    }
    const size = s.percent !== null ? ` (${signed(s.percent, 1)}%)` : ''
    const word = row.verdict.startsWith('No clear') ? 'no clear difference' : row.verdict.startsWith('No range') ? 'no range' : row.verdict
    phrases.push(`${name}: ${word}${size}`)
  }
  const head = `On this take (${report.cameras.length} phones, ${report.frames} frames, ${report.detector || 'unknown detector'})`
  const body = phrases.length ? `${head}: ${phrases.join('; ')}.` : `${head}: no score could be computed.`
  return `${body} One take is not enough to decide D-004; compare several.`
}
