import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

export type TextSize = 'small' | 'default' | 'large' | 'xlarge'
export type Animation = 'full' | 'reduced' | 'none'
/** System follows the computer's own light or dark setting (prefers-color-scheme) */
export type Theme = 'system' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'

export interface AppSettings {
  theme: Theme
  animation: Animation
  freezeViewport: boolean
  toneOnTake: boolean
  soundOnErrors: boolean
  cueVolume: number
  textSize: TextSize
  /**
   * One-letter shortcuts that work anywhere on a page (R on Streaming). WCAG 2.2 SC 2.1.4 asks that they can be
   * turned off; keys that only work while their control has focus (the take player) are not affected.
   */
  singleKeyShortcuts: boolean
}

export const defaultSettings: AppSettings = {
  theme: 'system',
  animation: 'full',
  freezeViewport: false,
  toneOnTake: false,
  soundOnErrors: false,
  cueVolume: 70,
  textSize: 'default',
  singleKeyShortcuts: true,
}

const FONT_SCALE: Record<TextSize, number> = {
  small: 0.9,
  default: 1,
  large: 1.14,
  xlarge: 1.3,
}

// index.html reads this key too, to set the theme before the first paint
const STORAGE_KEY = 'hybrid-mocap.settings'
const STORAGE_VERSION = 1

// The slider in SettingsPage uses this too, so it always matches what validation accepts.
// The letter, word and line spacing sliders and "Always underline links" were removed on 2026-11-29 (Gianni:
// "These are strange accessibility settings"): WCAG 2.2 SC 1.4.12 asks only that pages survive a reader's own
// spacing tools, and links in text are now always underlined. Saved values for them are dropped on load.
export const SETTING_RANGES = {
  cueVolume: { min: 0, max: 100 },
} as const

type Parser<T> = (value: unknown) => T | undefined

const oneOf =
  <T extends string>(...options: T[]): Parser<T> =>
  (value) =>
    options.find((option) => option === value)

const bool: Parser<boolean> = (value) => {
  if (value === true || value === 'true') return true
  if (value === false || value === 'false') return false
  return undefined
}

const numberIn =
  ({ min, max }: { min: number; max: number }): Parser<number> =>
  (value) => {
    // Plain decimals only: Number() would also turn '' into 0 and '0x10' into 16
    const n = typeof value === 'string' && /^-?\d*\.?\d+$/.test(value) ? Number(value) : value
    return typeof n === 'number' && n >= min && n <= max ? n : undefined
  }

const PARSERS: { [K in keyof AppSettings]: Parser<AppSettings[K]> } = {
  theme: oneOf('system', 'light', 'dark'),
  animation: oneOf('full', 'reduced', 'none'),
  freezeViewport: bool,
  toneOnTake: bool,
  soundOnErrors: bool,
  cueVolume: numberIn(SETTING_RANGES.cueVolume),
  textSize: oneOf('small', 'default', 'large', 'xlarge'),
  singleKeyShortcuts: bool,
}

const FIELDS = Object.keys(PARSERS) as (keyof AppSettings)[]

const DARK_QUERY = '(prefers-color-scheme: dark)'

function systemTheme(): ResolvedTheme {
  try {
    return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

/** The computer's light or dark setting, kept current when it changes (some systems switch at sunset) */
function useSystemTheme(): ResolvedTheme {
  const [theme, setTheme] = useState<ResolvedTheme>(systemTheme)
  useEffect(() => {
    let query: MediaQueryList
    try {
      query = window.matchMedia(DARK_QUERY)
    } catch {
      return
    }
    const onChange = () => setTheme(query.matches ? 'dark' : 'light')
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return theme
}

interface Ctx {
  settings: AppSettings
  /** The theme on screen now: the setting, or the computer's own when the setting is System */
  theme: ResolvedTheme
  update: (patch: Partial<AppSettings>) => void
  save: () => void
  reset: () => void
}

const SettingsContext = createContext<Ctx | null>(null)

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Bad fields fall back to their default. `changed` means the input differs from what comes back. */
function validate(raw: unknown) {
  const input = isObject(raw) ? raw : {}
  const settings = { ...defaultSettings }
  const resetFields: string[] = isObject(raw) ? [] : [...FIELDS]
  let changed =
    !isObject(raw) || Object.keys(input).some((key) => !(FIELDS as string[]).includes(key))

  const applyField = <K extends keyof AppSettings>(key: K) => {
    const value = input[key]
    if (value === undefined) return

    const parsed = PARSERS[key](value)
    if (parsed === undefined) {
      resetFields.push(key)
      changed = true
    } else {
      settings[key] = parsed
      if (parsed !== value) changed = true
    }
  }
  FIELDS.forEach((key) => applyField(key))

  return { settings, resetFields, changed }
}

function write(settings: AppSettings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: STORAGE_VERSION, settings }))
  } catch {
    /* storage may be unavailable — settings still apply for this session */
  }
}

function load(): AppSettings {
  let raw: string | null
  try {
    raw = localStorage.getItem(STORAGE_KEY)
  } catch {
    return defaultSettings
  }
  if (raw === null) return defaultSettings

  let saved: unknown
  try {
    saved = JSON.parse(raw)
  } catch {
    saved = null
  }

  const version = isObject(saved) ? saved.version : undefined
  // Saved by a newer build: leave its settings alone
  if (typeof version === 'number' && version > STORAGE_VERSION) return defaultSettings

  const current = version === STORAGE_VERSION
  const { settings, resetFields, changed } = validate(
    current && isObject(saved) ? saved.settings : saved,
  )
  if (resetFields.length > 0) {
    console.warn(`Saved settings were invalid, reset to defaults: ${resetFields.join(', ')}`)
  }
  if (changed || !current) write(settings)

  return settings
}

// Once per page load: StrictMode calls useState initializers twice, and load() can warn and write.
const initialSettings = load()

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<AppSettings>(initialSettings)
  const system = useSystemTheme()
  const theme: ResolvedTheme = settings.theme === 'system' ? system : settings.theme

  // Accessibility choices apply to every screen, not just the settings page.
  useEffect(() => {
    const root = document.documentElement
    root.style.setProperty('--font-scale', String(FONT_SCALE[settings.textSize]))
    root.dataset.motion = settings.animation
  }, [settings])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  // Every change is kept at once: a switch turned off (one-letter shortcuts, for someone using speech input)
  // must stay off after a reload, not only after a Save press (scan 3, A-F1). The first run is the loaded value.
  const loaded = useRef(true)
  useEffect(() => {
    if (loaded.current) {
      loaded.current = false
      return
    }
    write(validate(settings).settings)
  }, [settings])

  const value = useMemo<Ctx>(
    () => ({
      settings,
      theme,
      update: (patch) => setSettings((s) => ({ ...s, ...patch })),
      save: () => write(validate(settings).settings),
      reset: () => {
        setSettings(defaultSettings)
        try {
          localStorage.removeItem(STORAGE_KEY)
        } catch {
          /* storage may be unavailable — defaults still apply for this session */
        }
      },
    }),
    [settings, theme],
  )

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>
}

export function useSettings() {
  const ctx = useContext(SettingsContext)
  if (!ctx) throw new Error('useSettings must be used inside <SettingsProvider>')
  return ctx
}
