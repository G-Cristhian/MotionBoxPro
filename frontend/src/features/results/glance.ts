// The desktop tester's "at a glance" numbers for one version (SPEC done check 12), graded as the desktop
// grades them. The thresholds are copied from desktop/src/shared/metrics.ts (metricSections, "At a glance"),
// because the desktop app and the website are separate packages; change both together. The server sends
// only these numbers (backend views.glance), never the whole metrics file. Tested in test/glance.test.ts.

export type Grade = 'good' | 'bad' | ''

/** The numbers as the results endpoint sends them; each is null when the run did not record it. */
export interface ApiGlance {
  calibration_worst_px: number | null
  triangulation_mean_px: number | null
  bone_spread_mm: number | null
  missing_percent: number | null
  upright_frames: number | null
  total_s: number | null
}

export interface GlanceRow {
  label: string
  value: string
  grade: Grade
  /** what the grade is measured against, in words, so the colour is never the only signal */
  rule: string
}

/**
 * Good at or under `good` and bad at or over `bad` when lower is better (good < bad); the other way round
 * when higher is better. In between, and for a missing number, no grade. Same as the desktop's grade().
 */
export function grade(value: number | null, good: number, bad: number): Grade {
  if (value === null) return ''
  if (good < bad) return value <= good ? 'good' : value >= bad ? 'bad' : ''
  return value >= good ? 'good' : value <= bad ? 'bad' : ''
}

const DASH = '–'
const fix = (v: number | null, digits: number, unit: string) => (v === null ? DASH : `${v.toFixed(digits)}${unit}`)

export function glanceRows(g: ApiGlance): GlanceRow[] {
  return [
    {
      label: 'Calibration error, worst camera',
      value: fix(g.calibration_worst_px, 2, ' px'),
      grade: grade(g.calibration_worst_px, 3, 10),
      rule: 'good at 3 px or less, bad at 10 px or more',
    },
    {
      label: 'Triangulation error, mean',
      value: fix(g.triangulation_mean_px, 2, ' px'),
      grade: grade(g.triangulation_mean_px, 3, 10),
      rule: 'good at 3 px or less, bad at 10 px or more',
    },
    {
      label: 'Bone length spread',
      value: fix(g.bone_spread_mm, 1, ' mm'),
      grade: grade(g.bone_spread_mm, 10, 20),
      rule: 'good at 10 mm or less, bad at 20 mm or more',
    },
    {
      label: 'Joints missing',
      value: fix(g.missing_percent, 1, ' %'),
      grade: grade(g.missing_percent, 5, 15),
      rule: 'good at 5 % or less, bad at 15 % or more',
    },
    {
      label: 'Upright frames for height',
      value: g.upright_frames === null ? DASH : String(g.upright_frames),
      grade: grade(g.upright_frames, 30, 10),
      rule: 'good at 30 or more, bad at 10 or fewer',
    },
    { label: 'Total time', value: fix(g.total_s, 0, ' s'), grade: '', rule: '' },
  ]
}

/** The word shown beside a graded number. */
export const GRADE_WORD: Record<Grade, string> = { good: 'Good', bad: 'Check', '': '' }
