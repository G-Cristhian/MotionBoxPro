import type { MotionSource } from '@/features/viewer/MotionViewport'

/** What the viewer shows for one recording's take: a file to play, or a message. */
export interface ViewerState {
  src?: MotionSource
  message?: string
  /** lines shown under the message in a collapsed "Details", e.g. a failed render's last log lines */
  details?: string[]
}

/**
 * Joint marker fill colors for the 3D viewer. Each marker has a dark rim (MARKER_RIM, 14:1 on white),
 * which is what meets WCAG 1.4.11's 3:1, so the fills can stay bright. The colours say nothing about
 * capture quality, which is not measured per limb yet: one colour for the limbs, one for the limb
 * picked by clicking one of its joints, and grey for joints outside every limb (face and hand points).
 */
export const JOINT_COLORS = {
  limb: '#a78bfa',
  selected: '#f472b6',
  neutral: '#8a8a99',
} as const

/** Dark rim around every joint marker and legend swatch. */
export const MARKER_RIM = '#2b2b33'
