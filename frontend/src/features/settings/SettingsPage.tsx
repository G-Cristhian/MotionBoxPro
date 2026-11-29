import { Link, useParams } from 'react-router-dom'
import { SETTING_RANGES, useSettings, type TextSize, type Theme } from '@/app/SettingsProvider'
import { AccessibilityIcon, InfoIcon } from '@/components/ui/Icons'
import { rangeFill } from '@/lib/rangeFill'
import './settings.css'

const SECTIONS = [
  { id: 'accessibility', title: 'Accessibility', sub: 'Theme, text size, motion, sound, keys', Icon: AccessibilityIcon },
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
                    <div className="field" style={{ marginTop: 16 }}>
                      <span className="field__label" id="text-size-label">Text size</span>
                      <span className="field__hint">Applies to every screen, not just this one.</span>
                      <div className="sizes" role="group" aria-labelledby="text-size-label">
                        {TEXT_SIZES.map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            aria-pressed={settings.textSize === t.id}
                            onClick={() => update({ textSize: t.id })}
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

                <div className="settings__stack">
                  <fieldset className="fieldset">
                    <legend>Keyboard</legend>
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={settings.singleKeyShortcuts}
                        onChange={(e) => update({ singleKeyShortcuts: e.target.checked })}
                      />
                      One-letter shortcuts (R starts and stops a take on Streaming)
                    </label>
                    <p className="field__hint" style={{ marginTop: 8 }}>
                      Turn this off if you use speech input or a screen reader and keys trigger things by accident.
                      Keys that only work while the take player has focus stay on. The ? button at the top lists every
                      shortcut.
                    </p>
                  </fieldset>
                </div>
              </div>

              <div className="settings__preview">
                <p style={{ fontWeight: 700 }}>Preview</p>
                <div className="settings__previewbox">
                  <h4>Sample heading</h4>
                  <p>
                    This is how body text looks with these settings. Change the text size to see it here.
                  </p>
                </div>
              </div>
            </>
          )}

          <div className="settings__footer">
            <p className="note">
              <InfoIcon />
              <span>
                <b>You can change this later:</b> every setting here can be adjusted at any time,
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
