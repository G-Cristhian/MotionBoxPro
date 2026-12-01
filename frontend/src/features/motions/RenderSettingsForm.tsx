import { useId, useState } from 'react'
import type { ReactNode } from 'react'
import { POSE_LABEL, type ApiReusableCalibrations, type ApiVideoCheck } from '@/lib/motions'
import {
  CLAP_LOUDNESS,
  loudnessLabel,
  DEFAULT_FOV_DEG,
  MAX_FOV_DEG,
  MIN_FOV_DEG,
  SMOOTHER_LABEL,
  SYNC_LABEL,
  checkTimesFor,
  type SettingsForm,
  type Smoother,
  type SyncSignal,
} from './renderSettings'
import './renderPanels.css'

/**
 * "More settings" under the pose model (SPEC-wave2.md item 3; Gianni, 2026-11-28: "1a", closed until opened). The
 * smoother, how loud the clap must be, the sync signal, typed clap times (empty by default: each clap is then found
 * from the video's sound) and the field of view of cameras without iPhone lens data. The form starts from the last
 * render's settings (MotionPage). `check` is the video check's answer, when one has run: it fills the clap time
 * boxes on a button, and says which cameras have lens data (their field of view box is left out).
 */
export function RenderSettingsForm({
  form,
  onChange,
  cameraNames,
  check,
  checkedCameras,
  hasLens: lensFlags,
  calibrations,
  disabled = false,
  before,
}: {
  form: SettingsForm
  onChange: (form: SettingsForm) => void
  /** "Cam 1", "Cam 2", in camera order */
  cameraNames: string[]
  check: ApiVideoCheck | null
  /** the cameras (recording ids in order) the check's answer is for; null without one */
  checkedCameras: string[] | null
  /** per camera, true when the check found iPhone lens data (its field of view box is left out) */
  hasLens: boolean[]
  /** the calibrations this motion can reuse (SPEC-wave2.md item 7); null while they load or could not be loaded */
  calibrations: ApiReusableCalibrations | null
  disabled?: boolean
  /** at the top of the opened panel (the motion page's pose model, tab mock-ups 2026-11-30) */
  before?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const sound = form.syncSignal === 'chirp' ? 'chirp' : 'clap'
  const set = (patch: Partial<SettingsForm>) => onChange({ ...form, ...patch })
  const setBox = (key: 'clapTimes' | 'fov', i: number, value: string) =>
    set({ [key]: form[key].map((v, j) => (j === i ? value : v)) } as Partial<SettingsForm>)
  // the check's times, when it listened for this signal and found one from the sound in every camera (fix plan item 7)
  const found = checkTimesFor(check, form, checkedCameras)
  const anyTyped = form.clapTimes.some((t) => t.trim() !== '')
  // a camera the check found iPhone lens data for uses it, so it needs no field of view
  const hasLens = (i: number) => Boolean(lensFlags[i])

  return (
    <div className="rsettings">
      <button
        type="button"
        className="rsettings__toggle"
        aria-expanded={open}
        aria-controls={`${id}-panel`}
        onClick={() => setOpen((o) => !o)}
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> More settings
      </button>
      {open && (
        <div id={`${id}-panel`} className="rsettings__panel">
          {before}
          <label className="field">
            <span className="field__label">Smoother</span>
            <select
              className="select"
              value={form.smoother}
              disabled={disabled}
              onChange={(e) => set({ smoother: e.target.value as Smoother })}
            >
              {Object.entries(SMOOTHER_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                  {value === 'savgol' ? ' (default)' : ''}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span className="field__label">Sync signal</span>
            <select
              className="select"
              value={form.syncSignal}
              disabled={disabled}
              onChange={(e) => set({ syncSignal: e.target.value as SyncSignal })}
            >
              {Object.entries(SYNC_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {/* the sound itself is played from the top bar's Sync sound button, before filming (Gianni, 2026-11-29:
              "It cannot sit inside a settings tab") */}
          {form.syncSignal === 'chirp' && (
            <p className="rsettings__hint">
              The render listens for the chirp from the Sync sound button: the speaker in the top bar, or under Menu on a
              phone. Play it once while every camera records.
            </p>
          )}

          <label className="field">
            <span className="field__label">{sound === 'chirp' ? 'Chirp' : 'Clap'} loudness</span>
            <select
              className="select"
              value={String(form.clapLoudness)}
              disabled={disabled}
              onChange={(e) => set({ clapLoudness: Number(e.target.value) })}
            >
              {CLAP_LOUDNESS.map((c) => (
                <option key={c.value} value={String(c.value)}>
                  {loudnessLabel(c.value)}
                </option>
              ))}
            </select>
            <span className="rsettings__hint">
              If the video check says the {sound} is not loud enough, choose a quieter setting.
            </span>
          </label>

          <fieldset className="rsettings__group">
            <legend className="field__label">{sound === 'chirp' ? 'Chirp' : 'Clap'} times (seconds)</legend>
            <p className="rsettings__hint">
              Leave these empty to find each {sound} from the video's sound (the default). Type a time for every camera
              only if the {sound} can't be found; a video player shows the time.
            </p>
            <div className="rsettings__boxes">
              {cameraNames.map((name, i) => (
                <label key={name} className="rsettings__box">
                  <span>{name}</span>
                  <input
                    className="input"
                    inputMode="decimal"
                    value={form.clapTimes[i] ?? ''}
                    placeholder="from sound"
                    disabled={disabled}
                    onChange={(e) => setBox('clapTimes', i, e.target.value)}
                  />
                </label>
              ))}
            </div>
            <div className="rsettings__actions">
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={disabled || !found}
                title={found ? undefined : `Run "Check videos" listening for the ${sound}, with these boxes empty; it fills them with the ${sound} it finds in each video`}
                onClick={() => found && set({ clapTimes: found })}
              >
                Use the video check's times
              </button>
              {anyTyped && (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={disabled}
                  onClick={(e) => {
                    set({ clapTimes: form.clapTimes.map(() => '') })
                    // this button goes away with the times; focus moves to the first box (fix plan item 18)
                    const box = e.currentTarget.closest('fieldset')?.querySelector('input') as HTMLInputElement | null
                    requestAnimationFrame(() => box?.focus())
                  }}
                >
                  Empty the boxes
                </button>
              )}
            </div>
          </fieldset>

          <label className="field">
            <span className="field__label">Calibration</span>
            <select
              className="select"
              value={form.calibrationFrom ?? ''}
              disabled={disabled}
              onChange={(e) => set({ calibrationFrom: e.target.value || null })}
            >
              <option value="">Make a new calibration (default)</option>
              {(calibrations?.calibrations ?? []).map((c) => (
                <option key={c.uuid} value={c.uuid} disabled={!c.usable}>
                  Reuse {c.label} · {POSE_LABEL[c.pose_model] ?? c.pose_model}
                  {c.worst_error_px !== null ? ` · worst camera ${c.worst_error_px} px` : ''}
                  {c.cameras ? ` · ${c.cameras.join(', ')}` : ''}
                  {c.usable ? '' : ` (not usable: ${c.why_not})`}
                </option>
              ))}
            </select>
            {form.calibrationFrom ? (
              <span className="rsettings__hint rsettings__warn" role="note">
                The same phones must stand in the same places, in the same order, without turning or zooming, as when that
                take was filmed, or the 3D will be wrong. The calibration numbers are copied, so they can't tell; check
                the triangulation error and bone length spread in the results against that render's.
              </span>
            ) : (
              <span className="rsettings__hint">
                {calibrations === null
                  ? 'Looking for calibrations to reuse…'
                  : !calibrations.sizes_known
                    ? "A video's size is not known, so no calibration can be matched to these cameras."
                    : calibrations.calibrations.length === 0
                      ? 'No finished render of yours has cameras like these (same number, video sizes and order) to reuse.'
                      : 'Reuse one when the cameras stayed where they were for an earlier take, for example if this take calibrates badly.'}
              </span>
            )}
          </label>

          <fieldset className="rsettings__group">
            <legend className="field__label">Field of view (degrees)</legend>
            <p className="rsettings__hint">
              {form.calibrationFrom
                ? 'Not used while a calibration is reused: the lenses come with it.'
                : `Only for cameras without iPhone lens data; empty uses ${DEFAULT_FOV_DEG}°. From ${MIN_FOV_DEG} to ${MAX_FOV_DEG}.${check ? '' : ' "Check videos" tells which cameras have lens data.'}`}
            </p>
            <div className="rsettings__boxes">
              {cameraNames.map((name, i) =>
                hasLens(i) ? (
                  <p key={name} className="rsettings__box rsettings__box--note">
                    <span>{name}</span> iPhone lens data
                  </p>
                ) : (
                  <label key={name} className="rsettings__box">
                    <span>{name}</span>
                    <input
                      className="input"
                      inputMode="decimal"
                      value={form.fov[i] ?? ''}
                      placeholder={String(DEFAULT_FOV_DEG)}
                      disabled={disabled || Boolean(form.calibrationFrom)}
                      onChange={(e) => setBox('fov', i, e.target.value)}
                    />
                  </label>
                ),
              )}
            </div>
          </fieldset>
        </div>
      )}
    </div>
  )
}
