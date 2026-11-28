import { AlertIcon } from '@/components/ui/Icons'
import { cameraNote } from './cameras'
import type { ViewCamera } from './cameras'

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
