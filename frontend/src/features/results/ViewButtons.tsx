import type { MutableRefObject } from 'react'
import type { ViewControls } from './sceneSupport'
import { GearIcon } from '@/components/ui/Icons'
import { PopButton } from './PopButton'

const TURN = Math.PI / 12 // 15 degrees

const icon = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true }
const TurnLeftIcon = () => (
  <svg {...icon}>
    <path d="M4 12a8 8 0 1 0 2.3-5.6" />
    <path d="M4 4v4h4" />
  </svg>
)
const TurnRightIcon = () => (
  <svg {...icon}>
    <path d="M20 12a8 8 0 1 1-2.3-5.6" />
    <path d="M20 4v4h-4" />
  </svg>
)
const ZoomInIcon = () => (
  <svg {...icon}>
    <path d="M12 5v14M5 12h14" />
  </svg>
)
const ZoomOutIcon = () => (
  <svg {...icon}>
    <path d="M5 12h14" />
  </svg>
)

/**
 * Turn, zoom and reset buttons over the 3D view: a way to do what dragging and the wheel do with
 * single clicks or the keyboard (WCAG 2.2 success criterion 2.5.7, Dragging Movements).
 */
export function ViewButtons({
  controlsRef,
  viewer,
}: {
  controlsRef: MutableRefObject<ViewControls | null>
  /**
   * The gear's viewer settings (tab mock-ups, 2026-11-30): "Freeze the 3D viewport until I press play" (the site
   * setting, also on the Settings page) and whether the cameras are drawn. Left out, there is no gear.
   */
  viewer?: {
    freeze: boolean
    onFreeze: (freeze: boolean) => void
    showCameras: boolean
    onShowCameras: (show: boolean) => void
  }
}) {
  const run = (action: (c: ViewControls) => void) => () => {
    if (controlsRef.current) action(controlsRef.current)
  }

  return (
    <div className="results__viewbtns" role="group" aria-label="View">
      <button type="button" className="results__vbtn" onClick={run((c) => c.turn(-TURN))} aria-label="Turn view left">
        <TurnLeftIcon />
      </button>
      <button type="button" className="results__vbtn" onClick={run((c) => c.turn(TURN))} aria-label="Turn view right">
        <TurnRightIcon />
      </button>
      <button type="button" className="results__vbtn" onClick={run((c) => c.zoom(0.8))} aria-label="Zoom in">
        <ZoomInIcon />
      </button>
      <button type="button" className="results__vbtn" onClick={run((c) => c.zoom(1.25))} aria-label="Zoom out">
        <ZoomOutIcon />
      </button>
      <button type="button" className="results__vbtn results__vbtn--text" onClick={run((c) => c.reset())}>
        Reset view
      </button>
      {viewer && (
        <PopButton label="Viewer settings" icon={<GearIcon size={18} />} className="results__vbtn" panelClassName="results__viewset">
          <label className="check">
            <input type="checkbox" checked={viewer.freeze} onChange={(e) => viewer.onFreeze(e.target.checked)} />
            Freeze the 3D viewport until I press play
          </label>
          <label className="check">
            <input type="checkbox" checked={viewer.showCameras} onChange={(e) => viewer.onShowCameras(e.target.checked)} />
            Show the cameras in the 3D view
          </label>
        </PopButton>
      )}
    </div>
  )
}
