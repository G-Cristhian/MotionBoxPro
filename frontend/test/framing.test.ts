// Where the 3D view starts, and what the view buttons do (SPEC done check 1; WCAG 2.2 criterion 2.5.7
// asks for a single-pointer way to do what dragging does).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DESKTOP_VIEW_DIRECTION, frameBox, orbitAround, zoomBy } from '../src/features/results/framing.ts'

type V = [number, number, number]
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const len = (a: V) => Math.hypot(a[0], a[1], a[2])
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

test('the view looks at the middle of the box from the desktop preview direction', () => {
  const { position, target } = frameBox([-1, 0, -1], [1, 2, 1], 45, 16 / 9)
  assert.deepEqual(target, [0, 1, 0])
  const dir = sub(position, target)
  const want = DESKTOP_VIEW_DIRECTION
  const cos = dot(dir, want) / (len(dir) * len(want))
  assert.ok(cos > 0.9999, `view direction is off by ${Math.acos(cos)} rad`)
})

for (const aspect of [16 / 9, 1, 9 / 16]) {
  test(`every corner of the box is inside the view at aspect ${aspect.toFixed(2)}`, () => {
    const min: V = [-3, 0, -2]
    const max: V = [3, 2.1, 4]
    const fov = 45
    const { position, target } = frameBox(min, max, fov, aspect)
    const forward = sub(target, position)
    const halfV = (fov * Math.PI) / 360
    const halfH = Math.atan(Math.tan(halfV) * aspect)
    const half = Math.min(halfV, halfH)
    for (const x of [min[0], max[0]])
      for (const y of [min[1], max[1]])
        for (const z of [min[2], max[2]]) {
          const corner = sub([x, y, z], position)
          const angle = Math.acos(dot(corner, forward) / (len(corner) * len(forward)))
          assert.ok(angle < half, `corner ${[x, y, z]} is ${angle} rad off centre, more than ${half}`)
        }
  })
}

test('an empty or flat box still gives a usable view', () => {
  const { position, target } = frameBox([0, 0, 0], [0, 0, 0], 45, 1)
  assert.ok(len(sub(position, target)) >= 1)
  assert.ok(position.every(Number.isFinite))
})

test('orbiting turns the camera around the target at the same height and distance', () => {
  const target: V = [1, 1, 1]
  const position: V = [1, 2, 4] // 3 m in front, 1 m up
  const turned = orbitAround(position, target, Math.PI / 2)
  assert.ok(Math.abs(turned[1] - 2) < 1e-9)
  assert.ok(Math.abs(len(sub(turned, target)) - len(sub(position, target))) < 1e-9)
  // a quarter turn to the left moves the camera from +z to +x of the target
  assert.ok(Math.abs(turned[0] - 4) < 1e-9 && Math.abs(turned[2] - 1) < 1e-9, `got ${turned}`)
})

test('zooming moves along the line to the target and stays within the limits', () => {
  const target: V = [0, 1, 0]
  const position: V = [0, 1, 4]
  assert.deepEqual(zoomBy(position, target, 0.5, 0.5, 50), [0, 1, 2])
  assert.deepEqual(zoomBy(position, target, 0.01, 0.5, 50), [0, 1, 0.5])
  assert.deepEqual(zoomBy(position, target, 100, 0.5, 50), [0, 1, 50])
})
