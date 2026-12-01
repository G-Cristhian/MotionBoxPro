import { AlertIcon } from '@/components/ui/Icons'
import { cameraNote } from './cameras'
import type { ViewCamera } from './cameras'

/**
 * A camera's calibration error in one version, as a small badge beside its row in the Setup tab (tab mock-ups,
 * 2026-11-30): the number, and "check" in words when it is over the limit, so colour is never the only signal.
 */
export function CalibrationBadge({ camera, goodPx, versionNumber }: { camera: ViewCamera | undefined; goodPx: number; versionNumber: number | undefined }) {
  if (!camera || camera.calibration_error_px === null) return null
  const check = camera.calibration_ok === false
  return (
    <span className={`calbadge${check ? ' calbadge--check' : ''}`} title={`Calibration in version ${versionNumber}: ${cameraNote(camera, goodPx)}`}>
      <span className="sr-only">Calibration in version {versionNumber}: </span>
      {camera.calibration_error_px.toFixed(1)} px
      {check && <span className="sr-only">, check it</span>}
    </span>
  )
}

/**
 * The take's cameras as a plain list: name, calibration error and whether to check it, in words.
 * The same facts as the 3D view, for screen readers and small screens (SPEC done checks 2 and 3).
 */
export function CameraList({
  cameras,
  problem,
  goodPx,
}: {
  cameras: ViewCamera[] | null
  problem: string | null
  goodPx: number
}) {
  if (!cameras) {
    return <p className="results__muted">{problem ?? 'Loading the cameras…'}</p>
  }

  return (
    <ul className="results__cameras">
      {cameras.map((camera) => {
        const check = camera.calibration_ok === false
        return (
          <li key={camera.index} className={check ? 'results__camera results__camera--check' : 'results__camera'}>
            {check && <AlertIcon size={18} />}
            <span className="results__camera-name">{camera.label}</span>
            <span className="results__camera-note">{cameraNote(camera, goodPx)}</span>
          </li>
        )
      })}
    </ul>
  )
}
