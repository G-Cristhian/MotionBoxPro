// The motion page's words for a render's progress (desktop port SPEC done checks 3 and 4).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cameraName, cameraShare, cameraText, stageSteps } from '../src/features/motions/renderProgressText.ts'
import type { CameraProgress } from '../src/lib/motions.ts'

const cam = (patch: Partial<CameraProgress>): CameraProgress => ({
  slot: 0, name: 'IMG_5624.MOV', state: 'waiting', frame: null, total: null, detail: '', ...patch,
})

test('a running render shows the stages before it done and its own going', () => {
  assert.deepEqual(stageSteps('calibrating', 'running').map((s) => s.state), ['done', 'done', 'current', 'todo', 'todo'])
})

test('a failed render marks where it stopped; a finished one has done every stage', () => {
  assert.deepEqual(stageSteps('detecting', 'failed').map((s) => s.state), ['stopped', 'todo', 'todo', 'todo', 'todo'])
  assert.deepEqual(stageSteps('writing', 'done').map((s) => s.state), ['done', 'done', 'done', 'done', 'done'])
  assert.deepEqual(stageSteps(null, 'queued').map((s) => s.state), ['todo', 'todo', 'todo', 'todo', 'todo'])
})

test('each camera says how far it has got, in words', () => {
  assert.equal(cameraText(cam({ state: 'detecting', frame: 300, total: 2676 })), 'frame 300 of 2,676')
  assert.equal(cameraText(cam({ state: 'detecting', frame: 300, total: null })), 'frame 300')
  assert.equal(cameraText(cam({ state: 'done', frame: 2676, total: 2676 })), 'done, 2,676 frames')
  assert.equal(cameraText(cam({ state: 'waiting' })), 'waiting')
})

test('after a render stops, a camera that never started says it was not run', () => {
  assert.equal(cameraText(cam({ state: 'waiting' }), true), 'not run')
  assert.equal(cameraText(cam({ state: 'waiting' }), false), 'waiting')
})

test('a camera that failed says why', () => {
  assert.equal(cameraText(cam({ state: 'failed', detail: 'OSError: cannot read frame 12' })), 'failed: OSError: cannot read frame 12')
})

test('a bar shows only where there is a count', () => {
  assert.equal(cameraShare(cam({ state: 'detecting', frame: 45, total: 90 })), 0.5)
  assert.equal(cameraShare(cam({ state: 'detecting', frame: 45, total: null })), null)
  assert.equal(cameraShare(cam({ state: 'done' })), 1)
  assert.equal(cameraShare(cam({ state: 'failed' })), null)
})

test('cameras keep the numbers the page shows when a slot is empty (scan C-F2)', () => {
  // slot 1's recording was taken out: the two left are Cam 1 and Cam 3, at positions 0 and 1
  const recordings = [{ camera_slot: 2, name: 'Back' }, { camera_slot: 0, name: 'Front' }]
  assert.equal(cameraName(cam({ slot: 0, name: 'a.mov' }), recordings), 'Cam 1 · Front')
  assert.equal(cameraName(cam({ slot: 1, name: 'b.mov' }), recordings), 'Cam 3 · Back')
})
