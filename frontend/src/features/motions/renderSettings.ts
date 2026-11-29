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
/**
 * The loudness choices. Their names leave out the sound: the field says which ("Clap loudness", "Chirp loudness"),
 * so the same choice never reads "Quiet clap" while the chirp is chosen (Gianni, 2026-11-29: "chirp should be named
 * "chirp" not quiet chirp").
 */
export const CLAP_LOUDNESS: { value: number; label: string }[] = [
  { value: 1, label: 'Normal' },
  { value: 0.7, label: 'Quiet' },
  { value: 0.5, label: 'Very quiet' },
]
/** A loudness in words: "Normal", "Quiet", "Very quiet"; the number if it is not one of the choices. */
export function loudnessLabel(value: number): string {
  return CLAP_LOUDNESS.find((c) => c.value === value)?.label ?? String(value)
}
export const SYNC_LABEL: Record<SyncSignal, string> = { clap: 'Clap', chirp: 'Chirp (the sync sound)' }
/** the pipeline's field of view for a camera without lens data (mocap_pipeline config.DEFAULT_HFOV_DEG) */
export const DEFAULT_FOV_DEG = 65
export const MIN_FOV_DEG = 30
export const MAX_FOV_DEG = 120
export const MAX_CLAP_TIME_S = 600

/**
 * What the form holds: the choices, and the per-camera boxes as typed ('' = empty). `cameras` names the
 * recording each box belongs to, in camera order, so the boxes move with their camera when the cameras are
 * reordered or changed (followCameras; fix plan item 1).
 */
export interface SettingsForm {
  smoother: Smoother
  clapLoudness: number
  syncSignal: SyncSignal
  cameras: string[]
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

/**
 * The form for the next render, starting from a render's settings (the last one's) or the defaults, for the
 * cameras `cameras` (recording ids in camera order; a render's per-camera values are in the order its motion
 * had then, which is locked while it has renders). A reused calibration is not carried over: each render chooses
 * that again (fix plan item 4).
 */
export function formFrom(settings: RenderSettings | null, cameras: string[]): SettingsForm {
  const s = normalise(settings)
  return {
    smoother: s.smoother,
    clapLoudness: CLAP_LOUDNESS.some((c) => c.value === s.clap_loudness) ? s.clap_loudness : 1,
    syncSignal: s.sync_signal,
    cameras: [...cameras],
    clapTimes: boxes(s.clap_times, cameras.length),
    fov: boxes(s.fov, cameras.length),
    calibrationFrom: null,
  }
}

/**
 * The form with its per-camera boxes moved to follow the cameras now in the motion (recording ids in camera
 * order): a camera that moved takes its boxes along, a new camera starts empty, a camera taken out loses its
 * boxes. Every other choice stays as it was (fix plan items 1 and 6). A chosen calibration is dropped when the
 * order changed, since it was matched to the old order (item 2).
 */
export function followCameras(form: SettingsForm, cameras: string[]): SettingsForm {
  const same = form.cameras.length === cameras.length && form.cameras.every((c, i) => c === cameras[i])
  if (same) return form
  const at = (values: string[], id: string) => {
    const i = form.cameras.indexOf(id)
    return i >= 0 ? (values[i] ?? '') : ''
  }
  return {
    ...form,
    cameras: [...cameras],
    clapTimes: cameras.map((id) => at(form.clapTimes, id)),
    fov: cameras.map((id) => at(form.fov, id)),
    calibrationFrom: null,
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
 * empty means each clap is found from the sound; some filled and some empty is a mistake. `hasLens[i]` marks a
 * camera the video check found iPhone lens data for: its field of view box is hidden, so it is neither checked
 * nor sent (fix plan item 13). While a calibration is reused, no field of view is sent: it would not be used.
 */
export function toRequest(form: SettingsForm, cameraNames: string[], hasLens: boolean[] = []): SettingsCheck {
  const problems: string[] = []
  const sound = form.syncSignal === 'chirp' ? 'chirp' : 'clap'
  const times = form.clapTimes.map(typed)
  let clapTimes: number[] | null = null
  if (times.some((t) => t !== null)) {
    times.forEach((t, i) => {
      if (t === null) problems.push(`Type a ${sound} time for ${cameraNames[i]}, or empty every ${sound} time box.`)
      else if (Number.isNaN(t) || t < 0 || t > MAX_CLAP_TIME_S)
        problems.push(`${cameraNames[i]}'s ${sound} time must be a number of seconds from 0 to ${MAX_CLAP_TIME_S}.`)
    })
    clapTimes = times as number[]
  }
  const fovs = form.fov.map((text, i) => (hasLens[i] || form.calibrationFrom ? null : typed(text)))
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

/**
 * What the video check listens with: the form's signal and loudness always, and its typed times only when the
 * boxes are valid (a mistake in an unrelated box must not make the check listen for the wrong sound; fix plan
 * item 7). `partial` says the typed times were left out.
 */
export function checkSettings(form: SettingsForm, request: SettingsCheck) {
  return {
    settings: {
      clap_loudness: form.clapLoudness,
      sync_signal: form.syncSignal,
      clap_times: request.ok ? request.settings.clap_times : null,
    },
    partial: !request.ok,
  }
}

/**
 * The video check's times for "Use the video check's times", or null when they can't be used: the check must have
 * listened for the form's signal (fix plan item 7), found it in every camera of this motion in the same order, and
 * found it from the sound, not from typed times (which would only give the typed times back).
 */
export function checkTimesFor(
  check: { signal: SyncSignal; videos: { clap_s: number | null; typed?: boolean }[] } | null,
  form: SettingsForm,
  checkedCameras: string[] | null,
): string[] | null {
  if (!check || check.signal !== form.syncSignal) return null
  if (!checkedCameras || checkedCameras.join(',') !== form.cameras.join(',')) return null
  if (check.videos.length !== form.cameras.length) return null
  if (check.videos.some((v) => v.clap_s === null || v.typed)) return null
  return check.videos.map((v) => (v.clap_s as number).toFixed(3).replace(/0+$/, '').replace(/\.$/, ''))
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

/** The settings that differ from the defaults, in a few words ("chirp, loudness Quiet, typed chirp times"). */
export function settingsWords(stored: Partial<RenderSettings> | null | undefined): string {
  const s = normalise(stored)
  const sound = s.sync_signal === 'chirp' ? 'chirp' : 'clap'
  const words: string[] = []
  if (s.sync_signal === 'chirp') words.push('chirp')
  if (s.clap_loudness !== 1) words.push(`loudness ${loudnessLabel(s.clap_loudness)}`)
  if (s.clap_times) words.push(`typed ${sound} times`)
  if (s.fov && s.fov.some((v) => v !== null)) words.push('field of view set')
  if (s.calibration_from) words.push(`calibration from ${s.calibration_from_label ?? 'an earlier render'}`)
  return words.length ? words.join(', ') : 'defaults'
}

const seconds = (t: number) => `${t.toFixed(2)} s`

/** A render's settings as lines for its results: "Smoother: Butterworth", "Clap times: typed (Cam 1 1.25 s, …)". */
export function describe(settings: RenderSettings, cameraNames: string[]): string[] {
  const s = normalise(settings)
  const loud = loudnessLabel(s.clap_loudness)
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
