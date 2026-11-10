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

const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

/** Each corner in the view's own terms: horizontal and vertical offset over depth (1 = the edge of the picture). */
function cornersInView(min: V, max: V, fov: number, aspect: number) {
  const { position, target } = frameBox(min, max, fov, aspect)
  const f0 = sub(target, position)
  const forward: V = [f0[0] / len(f0), f0[1] / len(f0), f0[2] / len(f0)]
  const r0 = cross(forward, [0, 1, 0])
  const right: V = [r0[0] / len(r0), r0[1] / len(r0), r0[2] / len(r0)]
  const up = cross(right, forward)
  const tanV = Math.tan((fov * Math.PI) / 360)
  const tanH = tanV * aspect
  const out: { h: number; v: number; depth: number }[] = []
  for (const x of [min[0], max[0]])
    for (const y of [min[1], max[1]])
      for (const z of [min[2], max[2]]) {
        const p = sub([x, y, z], position)
        const depth = dot(p, forward)
        out.push({ h: dot(p, right) / depth / tanH, v: dot(p, up) / depth / tanV, depth })
      }
  return out
}

for (const aspect of [16 / 9, 1, 9 / 16]) {
  test(`every corner of the box is inside the picture, and the box fills it, at aspect ${aspect.toFixed(2)}`, () => {
    const min: V = [-3, 0, -2]
    const max: V = [3, 2.1, 4]
    const corners = cornersInView(min, max, 45, aspect)
    for (const c of corners) {
      assert.ok(c.depth > 0, 'a corner is behind the camera')
      assert.ok(Math.abs(c.h) <= 1 && Math.abs(c.v) <= 1, `a corner is outside the picture: ${JSON.stringify(c)}`)
    }
    // not framed loosely: the box reaches at least 80% of the way to one edge
    const reach = Math.max(...corners.map((c) => Math.max(Math.abs(c.h), Math.abs(c.v))))
    assert.ok(reach > 0.8, `the box only reaches ${reach.toFixed(2)} of the way to the edge`)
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
