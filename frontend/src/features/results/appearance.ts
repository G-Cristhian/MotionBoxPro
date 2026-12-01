// The single home of how quality states and sides look in the results view: colours, see-through,
// bone thickness, dot shapes. The scene, the legend and (later) the panel all read from here, so the
// look stays cheap to change (SPEC "Decided": left/right is option B "tentatively. We will probably
// change the design later."). No React or three.js; tested in test/appearance.test.ts.
import { Q } from './quality.ts'
import type { QualityClass } from './quality.ts'

/** The 3D view's background, from the desktop preview (desktop/src/renderer/viewer.ts). */
export const SCENE_BACKGROUND = '#0e1116'

export interface QualityLook {
  name: string
  /** what it means, in words, for the legend */
  meaning: string
  colour: string
  /** 1 = solid; below 1 = see-through, so it reads as "not measured" rather than as a colour */
  opacity: number
  /**
   * bone radius, metres: worse measured quality is thicker (a cue that does not depend on colour
   * vision); unmeasured states are thinner than any measured one
   */
  boneRadius: number
}

/**
 * Good, so-so and bad are the Okabe and Ito colour-blind-safe hues SPEC chose (sky blue, yellow,
 * vermillion: "3 sky blue", 10 November 2026). Filled-in and untracked joints are not colours on
 * that scale at all: see-through and thinner, so they look clearly different from poor data
 * (SPEC done check 4). Unknown is a solid neutral grey, for takes without quality data.
 */
export const QUALITY_LOOK: Record<QualityClass, QualityLook> = {
  [Q.Good]: { name: 'Good', meaning: 'under {good} px', colour: '#56B4E9', opacity: 1, boneRadius: 0.015 },
  [Q.SoSo]: { name: 'So-so', meaning: '{good} to {bad} px', colour: '#F0E442', opacity: 1, boneRadius: 0.02 },
  [Q.Bad]: {
    name: 'Bad',
    meaning: 'over {bad} px, or the cameras saw it but disagreed so much it was dropped',
    colour: '#D55E00',
    opacity: 1,
    boneRadius: 0.026,
  },
  [Q.Filled]: {
    name: 'Filled in',
    meaning: 'no usable measurement; the pipeline filled the gap',
    colour: '#E6E8EC',
    opacity: 0.6,
    boneRadius: 0.009,
  },
  [Q.Untracked]: {
    name: 'Not tracked',
    meaning: 'no position; the skeleton draws a straight line across the gap, or copies the nearest pose at the ends',
    colour: '#FFFFFF',
    opacity: 0.4,
    boneRadius: 0.005,
  },
  [Q.Unknown]: {
    name: 'Quality unknown',
    meaning: 'not recorded for this take',
    colour: '#C9CED8',
    opacity: 1,
    boneRadius: 0.016,
  },
}

/**
 * The 3D view follows the site's light or dark theme (Gianni, 2026-11-29: "The 3d view should have a light
 * mode"). Dark keeps the desktop preview's look above. Light has its own background and darker colours,
 * because sky blue, yellow and the see-through greys cannot be seen on white: good is the Okabe and Ito blue,
 * so-so a dark gold, bad a deeper vermillion, each 3:1 or more on the light background (WCAG 2.2, 1.4.11,
 * tested). Thickness still tells the states apart without colour.
 */
export type SceneTheme = 'light' | 'dark'
export const SCENE_BACKGROUND_LIGHT = '#f2f3f6'

const LIGHT_COLOURS: Record<QualityClass, { colour: string; opacity: number }> = {
  [Q.Good]: { colour: '#0072B2', opacity: 1 },
  [Q.SoSo]: { colour: '#9A7B00', opacity: 1 },
  [Q.Bad]: { colour: '#B23C00', opacity: 1 },
  [Q.Filled]: { colour: '#3B404C', opacity: 0.6 },
  [Q.Untracked]: { colour: '#14161C', opacity: 0.5 },
  [Q.Unknown]: { colour: '#5B6070', opacity: 1 },
}

/** The 3D view's background in a theme. */
export function sceneBackground(theme: SceneTheme): string {
  return theme === 'light' ? SCENE_BACKGROUND_LIGHT : SCENE_BACKGROUND
}

/** How a quality state looks in the 3D view in a theme: the dark look, with light mode's colours swapped in. */
export function qualityLook(q: QualityClass, theme: SceneTheme): QualityLook {
  return theme === 'light' ? { ...QUALITY_LOOK[q], ...LIGHT_COLOURS[q] } : QUALITY_LOOK[q]
}

/**
 * The quality charts under the 3D view (the timeline's spikes and the per-joint panel's cells) as drawn on the
 * charts' background (issue #258).
 */
export function chartFill(q: QualityClass, theme: SceneTheme): string {
  const look = qualityLook(q, theme)
  return blendOver(look.colour, look.opacity, sceneBackground(theme))
}

/** A timeline spike's colour: bad above the bad line, so-so from the good line up, good below it. */
export function spikeColour(error: number, good: number, bad: number, theme: SceneTheme): string {
  if (error > bad) return chartFill(Q.Bad, theme)
  if (error >= good) return chartFill(Q.SoSo, theme)
  return chartFill(Q.Good, theme)
}

/** Camera outlines in the 3D view: fine, and to check (3:1 or more on the background). */
export function cameraColours(theme: SceneTheme): { ok: string; check: string } {
  return theme === 'light' ? { ok: '#5B6070', check: '#B23C00' } : { ok: '#b8bfcc', check: '#d55e00' }
}

/** The legend's words for a state, with the take's cut-offs filled in. */
export function meaningOf(q: QualityClass, thresholds: { good: number; bad: number }) {
  return QUALITY_LOOK[q].meaning.replace('{good}', String(thresholds.good)).replace('{bad}', String(thresholds.bad))
}

export type Side = 'left' | 'right' | 'centre'
export type Marker = 'filled' | 'ring' | 'diamond'

/** Option B: filled dots on the left, rings on the right, diamonds on the centre line. */
export const SIDE_STYLE: Record<Side, Marker> = { left: 'filled', right: 'ring', centre: 'diamond' }

/** The side a skeleton joint is on, from its name in the .bvh. */
export function sideOf(name: string): Side {
  if (name.startsWith('Left')) return 'left'
  if (name.startsWith('Right')) return 'right'
  return 'centre'
}

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))

/** The colour seen when `colour` is drawn at `opacity` over `background`. */
export function blendOver(colour: string, opacity: number, background: string): string {
  const fg = channels(colour)
  const bg = channels(background)
  return `#${fg.map((c, i) => Math.round(c * opacity + bg[i] * (1 - opacity)).toString(16).padStart(2, '0')).join('')}`
}

/** WCAG 2.2 contrast ratio between two #rrggbb colours (relative luminance, sRGB). */
export function contrastRatio(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = channels(hex).map((c) => {
      const s = c / 255
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
