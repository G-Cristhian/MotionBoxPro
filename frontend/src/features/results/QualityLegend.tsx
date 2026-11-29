import { createContext, useContext, useState } from 'react'
import { useSettings } from '@/app/SettingsProvider'
import { cameraColours, meaningOf, qualityLook, sceneBackground, SIDE_STYLE } from './appearance'
import type { SceneTheme } from './appearance'
import type { Marker, Side } from './appearance'
import { Q } from './quality'
import type { QualityClass } from './quality'

// the swatches draw the 3D view's look in the site's current theme (appearance.ts)
const ThemeContext = createContext<SceneTheme>('dark')

/** A small drawing of a bone and a joint in a state's look, as the 3D view draws them. */
function StateSwatch({ q }: { q: QualityClass }) {
  const theme = useContext(ThemeContext)
  const look = qualityLook(q, theme)
  const SCENE_BACKGROUND = sceneBackground(theme)
  // bone thickness in the swatch follows the 3D bone radius
  const width = Math.max(1.5, look.boneRadius * 400)
  return (
    <svg width="44" height="22" viewBox="0 0 44 22" aria-hidden="true" className="qlegend__swatch">
      <rect width="44" height="22" rx="4" fill={SCENE_BACKGROUND} />
      <line x1="6" y1="11" x2="30" y2="11" stroke={look.colour} strokeOpacity={look.opacity} strokeWidth={width} strokeLinecap="round" />
      <circle cx="34" cy="11" r="6.5" fill={SCENE_BACKGROUND} />
      <circle cx="34" cy="11" r="4.5" fill={look.colour} fillOpacity={look.opacity} />
    </svg>
  )
}

/** The side markers, drawn as the 3D view draws them (appearance.ts SIDE_STYLE). */
function MarkerSwatch({ marker }: { marker: Marker }) {
  const theme = useContext(ThemeContext)
  const fill = qualityLook(Q.Good, theme).colour
  const SCENE_BACKGROUND = sceneBackground(theme)
  return (
    <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true" className="qlegend__swatch">
      <rect width="22" height="22" rx="4" fill={SCENE_BACKGROUND} />
      {marker === 'filled' && <circle cx="11" cy="11" r="6" fill={fill} />}
      {marker === 'ring' && <circle cx="11" cy="11" r="5" fill="none" stroke={fill} strokeWidth="2.6" />}
      {marker === 'diamond' && <path d="M11 3.5 18.5 11 11 18.5 3.5 11Z" fill={fill} />}
    </svg>
  )
}

const MEASURED: QualityClass[] = [Q.Good, Q.SoSo, Q.Bad]
const UNMEASURED: QualityClass[] = [Q.Filled, Q.Untracked]
const SIDES: { side: Side; label: string }[] = [
  { side: 'left', label: 'Left side' },
  { side: 'right', label: 'Right side' },
  { side: 'centre', label: 'Centre line (hips, spine, neck, head)' },
]

/**
 * What every colour and shape in the 3D view means, with the numbers behind it (SPEC done check 6).
 * Open by default on wide screens; on a phone it starts folded under "What the colours mean".
 */
export function QualityLegend({
  thresholds,
  hasQuality,
  calibrationGoodPx,
}: {
  thresholds: { good: number; bad: number }
  /** false when the take has no quality data: only "quality unknown" is in use */
  hasQuality: boolean
  calibrationGoodPx: number
}) {
  const [open] = useState(() => typeof window === 'undefined' || !window.matchMedia?.('(max-width: 720px)').matches)
  const theme = useSettings().theme
  const SCENE_BACKGROUND = sceneBackground(theme)
  const cameras = cameraColours(theme)
  const row = (q: QualityClass) => (
    <li key={q}>
      <StateSwatch q={q} />
      <span>
        <b>{qualityLook(q, theme).name}</b>: {meaningOf(q, thresholds)}
      </span>
    </li>
  )

  return (
    <ThemeContext.Provider value={theme}>
    <details className="qlegend" open={open}>
      <summary>What the colours mean</summary>
      <p className="qlegend__lead">
        Each joint is coloured by how far, in pixels, its 3D position lands from where the cameras saw it (reprojection
        error), frame by frame. A joint made from several (hip, spine, neck, head) takes the worst one that was measured;
        it is filled in when none was, or when any of them has no position. A bone takes the worse of its two joints.
      </p>
      <ul className="qlegend__list">
        {hasQuality ? [...MEASURED, ...UNMEASURED].map(row) : row(Q.Unknown)}
      </ul>
      <ul className="qlegend__list">
        {SIDES.map(({ side, label }) => (
          <li key={side}>
            <MarkerSwatch marker={SIDE_STYLE[side]} />
            <span>{label}</span>
          </li>
        ))}
      </ul>
      <ul className="qlegend__list">
        <li>
          <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true" className="qlegend__swatch">
            <rect width="22" height="22" rx="4" fill={SCENE_BACKGROUND} />
            <path d="M5 11 17 5V17Z" fill="none" stroke={cameras.ok} strokeWidth="1.6" />
          </svg>
          <span>Camera, pointing the way it faced</span>
        </li>
        <li>
          <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true" className="qlegend__swatch">
            <rect width="22" height="22" rx="4" fill={SCENE_BACKGROUND} />
            <path d="M5 11 17 5V17Z" fill="none" stroke={cameras.check} strokeWidth="1.6" strokeDasharray="3 2" />
          </svg>
          <span>Camera to check: calibration error at or over {calibrationGoodPx} px</span>
        </li>
      </ul>
    </details>
    </ThemeContext.Provider>
  )
}
