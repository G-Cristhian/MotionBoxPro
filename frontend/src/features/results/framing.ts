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
 * view (degrees) and aspect (width / height), seen from the desktop preview's angle: the camera
 * backs off along that angle until every corner of the box is inside the view, plus a margin.
 */
export function frameBox(min: Vec3, max: Vec3, fovDeg: number, aspect: number): { position: Vec3; target: Vec3 } {
  const target: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]
  const tanV = Math.tan((fovDeg * Math.PI) / 360)
  const tanH = tanV * Math.max(aspect, 1e-3)

  // the view's own axes: back (towards the camera), right and up
  const d = DESKTOP_VIEW_DIRECTION
  const n = Math.hypot(d[0], d[1], d[2])
  const back: Vec3 = [d[0] / n, d[1] / n, d[2] / n]
  const rightRaw: Vec3 = [back[2], 0, -back[0]] // world up x back
  const rn = Math.hypot(rightRaw[0], rightRaw[2])
  const right: Vec3 = [rightRaw[0] / rn, 0, rightRaw[2] / rn]
  const up: Vec3 = [
    back[1] * right[2] - back[2] * right[1],
    back[2] * right[0] - back[0] * right[2],
    back[0] * right[1] - back[1] * right[0],
  ]
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

  // a box smaller than this is treated as this big, so an empty take still gives a sensible view
  const MIN_HALF = 0.5
  const lo: Vec3 = [0, 1, 2].map((k) => Math.min(min[k], target[k] - MIN_HALF)) as Vec3
  const hi: Vec3 = [0, 1, 2].map((k) => Math.max(max[k], target[k] + MIN_HALF)) as Vec3
  let distance = 0
  for (const x of [lo[0], hi[0]])
    for (const y of [lo[1], hi[1]])
      for (const z of [lo[2], hi[2]]) {
        const p: Vec3 = [x - target[0], y - target[1], z - target[2]]
        const towards = dot(p, back)
        distance = Math.max(distance, towards + Math.abs(dot(p, right)) / tanH, towards + Math.abs(dot(p, up)) / tanV)
      }
  distance *= 1.08

  const position: Vec3 = [target[0] + back[0] * distance, target[1] + back[1] * distance, target[2] + back[2] * distance]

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
