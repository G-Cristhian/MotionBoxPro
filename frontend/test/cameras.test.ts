// Cameras in the results view (SPEC done checks 2 and 3): the shape drawn for each, and its words.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cameraMark, cameraNote, cameraPyramid, sceneBox } from '../src/features/results/cameras.ts'
import type { ViewCamera } from '../src/features/results/cameras.ts'

const cam = (over: Partial<ViewCamera> = {}): ViewCamera => ({
  index: 0,
  camera_id: 'cam0',
  label: 'Camera 1 · Front phone',
  position: [0, 1.5, 3],
  forward: [0, 0, -1],
  up: [0, 1, 0],
  hfov_deg: 90,
  aspect: 2,
  calibration_error_px: 1.2,
  calibration_ok: true,
  ...over,
})

const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9)

test('the pyramid starts at the camera and opens the way it faces, as wide as its view', () => {
  const p = cameraPyramid(cam(), 0.5)
  assert.ok(near(p.apex, [0, 1.5, 3]))
  // 0.5 m ahead along -z; 90 degrees wide means half-width 0.5, aspect 2 means half-height 0.25
  const xs = p.corners.map((c) => c[0]).sort((a, b) => a - b)
  const ys = p.corners.map((c) => c[1]).sort((a, b) => a - b)
  assert.ok(p.corners.every((c) => Math.abs(c[2] - 2.5) < 1e-9))
  assert.ok(near([xs[0], xs[3]], [-0.5, 0.5]))
  assert.ok(near([ys[0], ys[3]], [1.25, 1.75]))
  // the tick that marks the top of the picture sits above the top edge
  assert.ok(p.upTick[1] > 1.75)
})

test('a camera line list has the four sides, four edges and the up tick', () => {
  const p = cameraPyramid(cam(), 0.5)
  assert.equal(p.segments.length, 4 + 4 + 2)
})

test('the words for a camera say its error and whether to check it, never colour alone', () => {
  assert.equal(cameraNote(cam(), 3), '1.2 px, good')
  assert.equal(cameraNote(cam({ calibration_error_px: 4.8, calibration_ok: false }), 3), 'Check: 4.8 px, over 3 px')
  assert.equal(cameraNote(cam({ calibration_error_px: 3, calibration_ok: false }), 3), 'Check: 3.0 px, at the 3 px limit')
  assert.equal(cameraNote(cam({ calibration_error_px: null, calibration_ok: null }), 3), 'error not recorded')
})

test('near the limit the words show enough decimals never to contradict the rule', () => {
  assert.equal(cameraNote(cam({ calibration_error_px: 2.96, calibration_ok: true }), 3), '2.96 px, good')
  assert.equal(cameraNote(cam({ calibration_error_px: 3.04, calibration_ok: false }), 3), 'Check: 3.04 px, over 3 px')
  assert.equal(cameraNote(cam({ calibration_error_px: 2.999, calibration_ok: true }), 3), '2.999 px, good')
  assert.equal(cameraNote(cam({ calibration_error_px: 1.24, calibration_ok: true }), 3), '1.2 px, good')
})

test('a camera to point out in the scene: flagged, or never measured', () => {
  assert.equal(cameraMark(cam()), 'ok')
  assert.equal(cameraMark(cam({ calibration_error_px: 4.8, calibration_ok: false })), 'check')
  assert.equal(cameraMark(cam({ calibration_error_px: null, calibration_ok: null })), 'unknown')
})

test('the scene box holds the skeleton and every camera', () => {
  const box = sceneBox({ min: [-1, 0, -1], max: [1, 2, 1] }, [cam({ position: [0, 1.5, 4] }), cam({ position: [-5, 1, 0] })])
  assert.deepEqual(box.min, [-5, 0, -1])
  assert.deepEqual(box.max, [1, 2, 4])
  assert.deepEqual(sceneBox({ min: [-1, 0, -1], max: [1, 2, 1] }, null), { min: [-1, 0, -1], max: [1, 2, 1] })
})
