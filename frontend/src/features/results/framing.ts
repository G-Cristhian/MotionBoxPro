// Where the results view's 3D camera starts, and the maths behind the view buttons. Plain numbers,
// no three.js, so it is tested on its own (test/framing.test.ts). Y is up, metres.

export type Vec3 = [number, number, number]

/**
 * The desktop preview's starting angle: camera at (2.8, 1.7, 3.6) looking at (0, 0.9, 0)
 * (desktop/src/renderer/viewer.ts), so the website view starts the way the desktop one does.
 */
export const DESKTOP_VIEW_DIRECTION: Vec3 = [2.8, 0.8, 3.6]

/**
 * A camera position and target that show the whole box (`min` to `max`) at this vertical field of
 * view (degrees) and aspect (width / height), seen from the desktop preview's angle. The box is
 * wrapped in a sphere, so every corner is inside the view whatever the angle.
 */
export function frameBox(min: Vec3, max: Vec3, fovDeg: number, aspect: number): { position: Vec3; target: Vec3 } {
  const target: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]
  const radius = Math.max(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2, 0.5)
  const halfV = (fovDeg * Math.PI) / 360
  const halfH = Math.atan(Math.tan(halfV) * Math.max(aspect, 1e-3))
  // a little margin so the sphere does not touch the edge
  const distance = (radius / Math.sin(Math.min(halfV, halfH))) * 1.05
  const d = DESKTOP_VIEW_DIRECTION
  const n = Math.hypot(d[0], d[1], d[2])
  const position: Vec3 = [
    target[0] + (d[0] / n) * distance,
    target[1] + (d[1] / n) * distance,
    target[2] + (d[2] / n) * distance,
  ]

  return { position, target }
}

/** The camera turned by `angle` radians around the vertical line through the target. */
export function orbitAround(position: Vec3, target: Vec3, angle: number): Vec3 {
  const x = position[0] - target[0]
  const z = position[2] - target[2]
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)

  return [target[0] + x * cos + z * sin, position[1], target[2] - x * sin + z * cos]
}

/** The camera moved along its line to the target, `factor` times as far, kept within `min` to `max` metres. */
export function zoomBy(position: Vec3, target: Vec3, factor: number, min: number, max: number): Vec3 {
  const offset: Vec3 = [position[0] - target[0], position[1] - target[1], position[2] - target[2]]
  const distance = Math.hypot(offset[0], offset[1], offset[2])
  if (distance === 0) return position
  const next = Math.min(Math.max(distance * factor, min), max)
  const k = next / distance

  return [target[0] + offset[0] * k, target[1] + offset[1] * k, target[2] + offset[2] * k]
}
