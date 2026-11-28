// A render's settings, as "More settings" on the motion page edits them (SPEC-wave2.md item 3; backend
// apps/motions/render_settings.py). The form keeps text as typed; toRequest turns it into what the server
// takes, or says what is wrong. No React; tested in test/renderSettings.test.ts.

export type Smoother = 'savgol' | 'butterworth'
export type SyncSignal = 'clap' | 'chirp'

/** The settings a render was made with, as the server stores and returns them. */
export interface RenderSettings {
  smoother: Smoother
  clap_loudness: number
  /** null: each clap found from the video's sound (the default); otherwise one time per camera in seconds */
  clap_times: number[] | null
  /** null, or one field of view per camera in degrees; null for a camera keeps the pipeline's default */
  fov: (number | null)[] | null
  sync_signal: SyncSignal
  /** null: a new calibration; otherwise the uuid of the earlier render whose calibration is reused */
  calibration_from: string | null
  /** set by the server with calibration_from: '"Arm raise" version 5' */
  calibration_from_label?: string | null
}

export const DEFAULT_SETTINGS: RenderSettings = {
  smoother: 'savgol',
  clap_loudness: 1,
  clap_times: null,
  fov: null,
  sync_signal: 'clap',
  calibration_from: null,
  calibration_from_label: null,
}

export const SMOOTHER_LABEL: Record<Smoother, string> = { savgol: 'Savitzky-Golay', butterworth: 'Butterworth' }
export const CLAP_LOUDNESS: { value: number; label: string }[] = [
  { value: 1, label: 'Normal' },
  { value: 0.7, label: 'Quiet clap' },
  { value: 0.5, label: 'Very quiet clap' },
]
export const SYNC_LABEL: Record<SyncSignal, string> = { clap: 'Clap', chirp: 'Chirp (the sync sound)' }
/** the pipeline's field of view for a camera without lens data (mocap_pipeline config.DEFAULT_HFOV_DEG) */
export const DEFAULT_FOV_DEG = 65
export const MIN_FOV_DEG = 30
export const MAX_FOV_DEG = 120
export const MAX_CLAP_TIME_S = 600

/** What the form holds: the choices, and the per-camera boxes as typed ('' = empty). */
export interface SettingsForm {
  smoother: Smoother
  clapLoudness: number
  syncSignal: SyncSignal
  clapTimes: string[]
  fov: string[]
  calibrationFrom: string | null
}

/** The other smoother, for "Rerun with …". */
export function otherSmoother(s: Smoother): Smoother {
  return s === 'savgol' ? 'butterworth' : 'savgol'
}

/** The settings for "Rerun with the other smoother": everything as the render had it, the smoother switched. */
export function rerunSettings(stored: Partial<RenderSettings> | null | undefined): RenderSettings {
  const s = normalise(stored)
  return { ...s, smoother: otherSmoother(s.smoother) }
}

/** A render's stored settings with every key present (older renders store fewer, or none). */
export function normalise(stored: Partial<RenderSettings> | null | undefined): RenderSettings {
  return { ...DEFAULT_SETTINGS, ...(stored ?? {}) }
}

function boxes(values: (number | null)[] | null, cameras: number): string[] {
  // per-camera values only carry over when the camera count is the same
  if (!values || values.length !== cameras) return Array(cameras).fill('')
  return values.map((v) => (v === null || v === undefined ? '' : String(v)))
}

/** The form for the next render, starting from a render's settings (the last one's) or the defaults. */
export function formFrom(settings: RenderSettings | null, cameras: number): SettingsForm {
  const s = normalise(settings)
  return {
    smoother: s.smoother,
    clapLoudness: CLAP_LOUDNESS.some((c) => c.value === s.clap_loudness) ? s.clap_loudness : 1,
    syncSignal: s.sync_signal,
    clapTimes: boxes(s.clap_times, cameras),
    fov: boxes(s.fov, cameras),
    calibrationFrom: s.calibration_from,
  }
}

/** A number typed in a box: '' is empty (null), otherwise a finite number or NaN for text that is not one. */
function typed(text: string): number | null {
  const t = text.trim().replace(',', '.')
  if (t === '') return null
  return /^-?\d+(\.\d+)?$|^-?\.\d+$/.test(t) ? Number(t) : Number.NaN
}

export type SettingsCheck = { ok: true; settings: RenderSettings } | { ok: false; problems: string[] }

/**
 * The settings to send with "Start rendering", or what to fix. Clap times are all or nothing: every box
 * empty means each clap is found from the sound; some filled and some empty is a mistake.
 */
export function toRequest(form: SettingsForm, cameraNames: string[]): SettingsCheck {
  const problems: string[] = []
  const times = form.clapTimes.map(typed)
  let clapTimes: number[] | null = null
  if (times.some((t) => t !== null)) {
    times.forEach((t, i) => {
      if (t === null) problems.push(`Type a clap time for ${cameraNames[i]}, or empty every clap time box.`)
      else if (Number.isNaN(t) || t < 0 || t > MAX_CLAP_TIME_S)
        problems.push(`${cameraNames[i]}'s clap time must be a number of seconds from 0 to ${MAX_CLAP_TIME_S}.`)
    })
    clapTimes = times as number[]
  }
  const fovs = form.fov.map(typed)
  fovs.forEach((v, i) => {
    if (v !== null && (Number.isNaN(v) || v < MIN_FOV_DEG || v > MAX_FOV_DEG))
      problems.push(`${cameraNames[i]}'s field of view must be from ${MIN_FOV_DEG} to ${MAX_FOV_DEG} degrees.`)
  })
  if (problems.length) return { ok: false, problems }
  return {
    ok: true,
    settings: {
      smoother: form.smoother,
      clap_loudness: form.clapLoudness,
      clap_times: clapTimes,
      fov: fovs.some((v) => v !== null) ? fovs : null,
      sync_signal: form.syncSignal,
      calibration_from: form.calibrationFrom,
      calibration_from_label: null,
    },
  }
}

/** True when nothing differs from the defaults (the summary then says so in one line). */
export function isDefault(settings: RenderSettings): boolean {
  const s = normalise(settings)
  return (
    s.smoother === DEFAULT_SETTINGS.smoother &&
    s.clap_loudness === DEFAULT_SETTINGS.clap_loudness &&
    s.clap_times === null &&
    s.fov === null &&
    s.sync_signal === DEFAULT_SETTINGS.sync_signal &&
    s.calibration_from === null
  )
}

const seconds = (t: number) => `${t.toFixed(2)} s`

/** A render's settings as lines for its results: "Smoother: Butterworth", "Clap times: typed (Cam 1 1.25 s, …)". */
export function describe(settings: RenderSettings, cameraNames: string[]): string[] {
  const s = normalise(settings)
  const loud = CLAP_LOUDNESS.find((c) => c.value === s.clap_loudness)?.label ?? String(s.clap_loudness)
  const sound = s.sync_signal === 'chirp' ? 'chirp' : 'clap'
  const lines = [
    `Smoother: ${SMOOTHER_LABEL[s.smoother] ?? s.smoother}`,
    `Sync: ${s.sync_signal === 'chirp' ? 'chirp (the sync sound)' : 'clap'} · loudness ${loud}`,
    s.clap_times
      ? `${sound === 'chirp' ? 'Chirp' : 'Clap'} times typed: ${s.clap_times.map((t, i) => `${cameraNames[i] ?? `Cam ${i + 1}`} ${seconds(t)}`).join(', ')}`
      : `${sound === 'chirp' ? 'Chirp' : 'Clap'} times: found from the sound`,
  ]
  if (s.fov && s.fov.some((v) => v !== null)) {
    lines.push(
      `Field of view: ${s.fov
        .map((v, i) => (v === null ? null : `${cameraNames[i] ?? `Cam ${i + 1}`} ${v}°`))
        .filter(Boolean)
        .join(', ')} (others ${DEFAULT_FOV_DEG}° unless the video has iPhone lens data)`,
    )
  }
  lines.push(
    s.calibration_from
      ? `Calibration: reused from ${s.calibration_from_label ?? 'an earlier render'}`
      : 'Calibration: made for this render',
  )
  return lines
}
