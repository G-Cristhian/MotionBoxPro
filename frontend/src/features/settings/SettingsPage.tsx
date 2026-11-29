import { Link, useParams } from 'react-router-dom'
import { SETTING_RANGES, useSettings, type TextSize, type Theme } from '@/app/SettingsProvider'
import { AccessibilityIcon, InfoIcon } from '@/components/ui/Icons'
import { rangeFill } from '@/lib/rangeFill'
import './settings.css'

const SECTIONS = [
  { id: 'accessibility', title: 'Accessibility', sub: 'Motion, sound, text spacing', Icon: AccessibilityIcon },
] as const

type SectionId = (typeof SECTIONS)[number]['id']

const TEXT_SIZES: { id: TextSize; label: string }[] = [
  { id: 'small', label: 'Small' },
  { id: 'default', label: 'Default' },
  { id: 'large', label: 'Large' },
  { id: 'xlarge', label: 'Extra large' },
]

const THEMES: { id: Theme; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
]

export function SettingsPage() {
  const { section } = useParams()
  const { settings, update, save, reset } = useSettings()
  const active: SectionId = SECTIONS.some((s) => s.id === section)
    ? (section as SectionId)
    : 'accessibility'

  return (
    <div className="page">
      <h1 className="page-title" style={{ marginBottom: 34 }}>
        Settings
      </h1>

      <div className="settings">
        <nav className="settings__nav" aria-label="Settings sections">
          {SECTIONS.map(({ id, title, sub, Icon }) => (
            <Link
              key={id}
              to={`/settings/${id}`}
              className="settings__navitem"
              aria-current={active === id}
            >
              <span className="settings__icon">
                <Icon />
              </span>
              <span>
                <strong>{title}</strong>
                <span>{sub}</span>
              </span>
            </Link>
          ))}
        </nav>

        <section>
          {active === 'accessibility' && (
            <>
              <h2 className="settings__title">Accessibility</h2>
              <p className="settings__sub">
                Tune how the app looks, moves and sounds. Changes apply to every screen.
              </p>

              <div className="settings__cols">
                <div className="settings__stack">
                  <fieldset className="fieldset">
                    <legend>Appearance</legend>
                    <div className="field">
                      <span className="field__label" id="theme-label">Theme</span>
                      <span className="field__hint">System follows your computer's light or dark setting.</span>
                      <div className="sizes" role="group" aria-labelledby="theme-label">
                        {THEMES.map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            aria-pressed={settings.theme === t.id}
                            onClick={() => update({ theme: t.id })}
                          >
                            {t.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </fieldset>

                  <fieldset className="fieldset">
                    <legend>Motion</legend>
                    <label className="field">
                      <span className="field__label">Interface animation</span>
                      <span className="field__hint">
                        Reduced keeps things in place and removes sliding and easing.
                      </span>
                      <select
                        className="select"
                        value={settings.animation}
                        onChange={(e) =>
                          update({ animation: e.target.value as typeof settings.animation })
                        }
                      >
                        <option value="full">Full</option>
                        <option value="reduced">Reduced</option>
                        <option value="none">None</option>
                      </select>
                    </label>
                    <label className="check" style={{ marginTop: 16 }}>
                      <input
                        type="checkbox"
                        checked={settings.freezeViewport}
                        onChange={(e) => update({ freezeViewport: e.target.checked })}
                      />
                      Freeze the 3D viewport until I press play
                    </label>
                  </fieldset>

                  <fieldset className="fieldset">
                    <legend>Sound</legend>
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={settings.toneOnTake}
                        onChange={(e) => update({ toneOnTake: e.target.checked })}
                      />
                      Tone at the start and end of a take
                    </label>
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={settings.soundOnErrors}
                        onChange={(e) => update({ soundOnErrors: e.target.checked })}
                      />
                      Sound on errors and disconnections
                    </label>
                    <div className="field" style={{ marginTop: 16 }}>
                      <span className="field__label">Cue volume</span>
                      <div className="slider" style={{ marginTop: 10 }}>
                        <input
                          type="range"
                          {...SETTING_RANGES.cueVolume}
                          value={settings.cueVolume}
                          style={rangeFill(settings.cueVolume, SETTING_RANGES.cueVolume.min, SETTING_RANGES.cueVolume.max)}
                          aria-label="Cue volume"
                          onChange={(e) => update({ cueVolume: Number(e.target.value) })}
                        />
                        <span className="slider__value">{settings.cueVolume}%</span>
                      </div>
                    </div>
                  </fieldset>
                </div>

                <fieldset className="fieldset">
                  <legend>Text and spacing</legend>
                  <div className="field">
                    <span className="field__label">Text size</span>
                    <span className="field__hint">Applies to every screen, not just this one.</span>
                    <div className="sizes">
                      {TEXT_SIZES.map((s) => (
                        <button
                          key={s.id}
                          aria-pressed={settings.textSize === s.id}
                          onClick={() => update({ textSize: s.id })}
                        >
                          {s.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="field" style={{ marginTop: 22 }}>
                    <span className="field__label">Letter spacing</span>
                    <div className="slider" style={{ marginTop: 10 }}>
                      <input
                        type="range"
                        {...SETTING_RANGES.letterSpacing}
                        step={0.01}
                        value={settings.letterSpacing}
                        style={rangeFill(settings.letterSpacing, SETTING_RANGES.letterSpacing.min, SETTING_RANGES.letterSpacing.max)}
                        aria-label="Letter spacing"
                        onChange={(e) => update({ letterSpacing: Number(e.target.value) })}
                      />
                      <span className="slider__value">{settings.letterSpacing.toFixed(2)}em</span>
                    </div>
                  </div>

                  <div className="field" style={{ marginTop: 18 }}>
                    <span className="field__label">Word spacing</span>
                    <span className="field__hint">
                      Widens the gap between words without stretching the line.
                    </span>
                    <div className="slider" style={{ marginTop: 10 }}>
                      <input
                        type="range"
                        {...SETTING_RANGES.wordSpacing}
                        step={0.01}
                        value={settings.wordSpacing}
                        style={rangeFill(settings.wordSpacing, SETTING_RANGES.wordSpacing.min, SETTING_RANGES.wordSpacing.max)}
                        aria-label="Word spacing"
                        onChange={(e) => update({ wordSpacing: Number(e.target.value) })}
                      />
                      <span className="slider__value">{settings.wordSpacing.toFixed(2)}em</span>
                    </div>
                  </div>

                  <div className="field" style={{ marginTop: 18 }}>
                    <span className="field__label">Line height</span>
                    <div className="slider" style={{ marginTop: 10 }}>
                      <input
                        type="range"
                        {...SETTING_RANGES.lineHeight}
                        step={0.1}
                        value={settings.lineHeight}
                        style={rangeFill(settings.lineHeight, SETTING_RANGES.lineHeight.min, SETTING_RANGES.lineHeight.max)}
                        aria-label="Line height"
                        onChange={(e) => update({ lineHeight: Number(e.target.value) })}
                      />
                      <span className="slider__value">{settings.lineHeight.toFixed(1)}</span>
                    </div>
                  </div>

                  <label className="check" style={{ marginTop: 18 }}>
                    <input
                      type="checkbox"
                      checked={settings.underlineLinks}
                      onChange={(e) => update({ underlineLinks: e.target.checked })}
                    />
                    Always underline links
                  </label>
                </fieldset>
              </div>

              <div className="settings__preview">
                <p style={{ fontWeight: 700 }}>Preview</p>
                <div className="settings__previewbox">
                  <h4>Sample heading</h4>
                  <p>
                    This is how body text looks with these settings. Change the size and spacing on the
                    left to see it here.
                  </p>
                </div>
              </div>
            </>
          )}

          <div className="settings__footer">
            <p className="note">
              <InfoIcon />
              <span>
                <b>You can change this later</b> — every setting here can be adjusted at any time,
                and nothing you have recorded is affected.
              </span>
            </p>
            <button
              className="btn btn--ghost"
              onClick={() => {
                reset()
              }}
            >
              Reset to defaults
            </button>
            <button
              className="btn btn--primary"
              onClick={() => {
                save()
              }}
            >
              Save changes
            </button>
          </div>
        </section>
      </div>

    </div>
  )
}
