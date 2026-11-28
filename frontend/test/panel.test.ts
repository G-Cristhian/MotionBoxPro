// The per-joint quality panel (SPEC done check 7; keys from SPEC "Decided": arrow keys move between
// cells in the panel): rows, the cell under a point, the keyboard cursor and the words read out.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cameraClasses, frameAtX, moveCursor, panelRows, readout } from '../src/features/results/panel.ts'
import { buildQualityTable, Q } from '../src/features/results/quality.ts'
import type { QualityFile } from '../src/features/results/qualityFile.ts'

const bvhJoints = ['Hip', 'RightHip', 'RightKnee', 'RightAnkle', 'RightAnkleEnd', 'LeftHip', 'Spine', 'Neck', 'NeckEnd']

test('rows are the skeleton joints with plain names, head first, end sites other than the head left out', () => {
  const rows = panelRows(bvhJoints)
  assert.deepEqual(
    rows.map((r) => r.label),
    ['Head', 'Neck', 'Spine', 'Hip', 'Left hip', 'Right hip', 'Right knee', 'Right ankle'],
  )
  assert.equal(rows[0].jointIndex, bvhJoints.indexOf('NeckEnd'))
  assert.equal(rows.find((r) => r.label === 'Right knee')?.side, 'right')
})

test('a point on the panel maps to the frame drawn there, never out of range', () => {
  assert.equal(frameAtX(0, 300, 301), 0)
  assert.equal(frameAtX(299.9, 300, 301), 300)
  assert.equal(frameAtX(150, 300, 301), 150)
  assert.equal(frameAtX(-5, 300, 301), 0)
  assert.equal(frameAtX(999, 300, 301), 300)
})

test('the cursor: up and down change joint, left and right one frame, page keys one second, home and end', () => {
  const at = { row: 2, frame: 40 }
  const size = { rows: 8, frames: 301, fps: 30 }
  assert.deepEqual(moveCursor(at, 'ArrowUp', size), { row: 1, frame: 40 })
  assert.deepEqual(moveCursor(at, 'ArrowDown', size), { row: 3, frame: 40 })
  assert.deepEqual(moveCursor(at, 'ArrowLeft', size), { row: 2, frame: 39 })
  assert.deepEqual(moveCursor(at, 'ArrowRight', size), { row: 2, frame: 41 })
  assert.deepEqual(moveCursor(at, 'PageDown', size), { row: 2, frame: 70 })
  assert.deepEqual(moveCursor(at, 'PageUp', size), { row: 2, frame: 10 })
  assert.deepEqual(moveCursor(at, 'Home', size), { row: 2, frame: 0 })
  assert.deepEqual(moveCursor(at, 'End', size), { row: 2, frame: 300 })
  assert.deepEqual(moveCursor({ row: 0, frame: 0 }, 'ArrowUp', size), { row: 0, frame: 0 })
  assert.deepEqual(moveCursor({ row: 7, frame: 300 }, 'ArrowRight', size), { row: 7, frame: 300 })
  assert.equal(moveCursor(at, 'x', size), null)
})

const file: QualityFile = {
  format: 2,
  fps: 30,
  frames: 2,
  thresholds_px: { good: 3, bad: 10 },
  joints: ['RIGHT_KNEE'],
  cameras: ['cam0', 'cam1'],
  rig_sources: { RightKnee: ['RIGHT_KNEE'] },
  rebuilt: false,
  state: { RIGHT_KNEE: 'sr' },
  error_cpx: { RIGHT_KNEE: [720, 1970] },
  per_camera_cpx: { cam0: { RIGHT_KNEE: [250, 1800] }, cam1: { RIGHT_KNEE: [1190, null] } },
  used: { cam0: { RIGHT_KNEE: '10' }, cam1: { RIGHT_KNEE: '1-' } },
}
const joints = ['RightKnee']

test('the readout says the joint, the moment, the number, the class and the cameras that counted', () => {
  const table = buildQualityTable(file, joints, [])
  const row = panelRows(joints)[0]
  assert.equal(readout(table, file, row, 0, 'all'), 'Right knee, 0.0 s (frame 1): 7.20 px, so-so; 2 of 2 cameras counted')
  // rejected: the cameras saw it but disagreed, so none counted
  assert.equal(readout(table, file, row, 1, 'all'), 'Right knee, 0.0 s (frame 2): 19.70 px, bad (the cameras disagreed so much it was dropped); 0 of 2 cameras counted')
})

test('with one camera picked, the readout and the colours are that camera\'s', () => {
  const table = buildQualityTable(file, joints, [])
  const row = panelRows(joints)[0]
  assert.equal(readout(table, file, row, 0, 'cam1'), 'Right knee, 0.0 s (frame 1), cam1: 11.90 px, bad')
  // without page labels the id is the fallback; "not seen" became more exact in round 3 (3.6)
  assert.equal(
    readout(table, file, row, 1, 'cam1'),
    'Right knee, 0.0 s (frame 2), cam1: no error from this camera (not seen confidently, or nothing was triangulated)',
  )
  assert.deepEqual(Array.from(cameraClasses(file, 'cam0', ['RIGHT_KNEE'])), [Q.Good, Q.Bad])
  assert.deepEqual(Array.from(cameraClasses(file, 'cam1', ['RIGHT_KNEE'])), [Q.Bad, Q.Unknown])
})

test('without quality data the readout says so', () => {
  const row = panelRows(joints)[0]
  assert.equal(readout(null, null, row, 0, 'all'), 'Right knee, 0.0 s (frame 1): quality not recorded')
})

test('pointing at a joint or a bone in the 3D view gives its words and number (done check 8)', async () => {
  const { sceneReadout } = await import('../src/features/results/panel.ts')
  const f2: QualityFile = {
    ...file,
    joints: ['RIGHT_KNEE', 'RIGHT_ANKLE'],
    rig_sources: { RightKnee: ['RIGHT_KNEE'], RightAnkle: ['RIGHT_ANKLE'] },
    state: { RIGHT_KNEE: 'sr', RIGHT_ANKLE: 'gf' },
    error_cpx: { RIGHT_KNEE: [720, 1970], RIGHT_ANKLE: [150, null] },
    per_camera_cpx: { cam0: { RIGHT_KNEE: [250, 1800], RIGHT_ANKLE: [150, null] }, cam1: { RIGHT_KNEE: [1190, null], RIGHT_ANKLE: [150, null] } },
    used: { cam0: { RIGHT_KNEE: '10', RIGHT_ANKLE: '1-' }, cam1: { RIGHT_KNEE: '1-', RIGHT_ANKLE: '1-' } },
  }
  const js = ['RightKnee', 'RightAnkle', 'RightAnkleEnd']
  const bones: [number, number][] = [
    [0, 1],
    [1, 2],
  ]
  const t = buildQualityTable(f2, js, bones)
  assert.equal(sceneReadout(t, js, bones, { kind: 'joint', index: 0 }, 0), 'Right knee: 7.20 px, so-so')
  assert.equal(sceneReadout(t, js, bones, { kind: 'joint', index: 1 }, 1), 'Right ankle: filled in')
  assert.equal(sceneReadout(t, js, bones, { kind: 'bone', index: 0 }, 0), 'Right knee to right ankle: so-so (the worse of its two joints)')
  assert.equal(sceneReadout(null, js, bones, { kind: 'joint', index: 0 }, 0), 'Right knee: quality not recorded')
})

test('near a cut-off the number never contradicts its class (round 3, 3.4)', async () => {
  const { pxText } = await import('../src/features/results/panel.ts')
  const T = { good: 3, bad: 10 }
  assert.equal(pxText(3.0, Q.Good, T), 'just under 3 px') // stored 3.00 for an exact 2.996
  assert.equal(pxText(10.0, Q.Bad, T), 'just over 10 px') // stored 10.00 for an exact 10.004
  assert.equal(pxText(2.99, Q.Good, T), '2.99 px')
  assert.equal(pxText(3.0, Q.SoSo, T), '3.00 px')
  assert.equal(pxText(10.0, Q.SoSo, T), '10.00 px')
})

test('the one-camera readout names the camera as the page does and says what no error means (3.5, 3.6)', () => {
  const table = buildQualityTable(file, joints, [])
  const row = panelRows(joints)[0]
  const labels = { cam0: 'Camera 1 · Front phone', cam1: 'Camera 2 · Left phone' }
  assert.equal(readout(table, file, row, 0, 'cam1', labels), 'Right knee, 0.0 s (frame 1), Camera 2 · Left phone: 11.90 px, bad')
  assert.equal(
    readout(table, file, row, 1, 'cam1', labels),
    'Right knee, 0.0 s (frame 2), Camera 2 · Left phone: no error from this camera (not seen confidently, or nothing was triangulated)',
  )
})

test('a file with the Head joint (since the rotations change) gets its head row from that joint', () => {
  const joints = ['Hip', 'Spine', 'Thorax', 'Neck', 'Head', 'HeadEnd', 'LeftShoulder']
  const head = panelRows(joints).find((r) => r.rig === 'Head')
  assert.equal(head?.jointIndex, joints.indexOf('Head'))
  // an older file still finds its head at the end of the neck
  const old = panelRows(['Hip', 'Neck', 'NeckEnd']).find((r) => r.rig === 'Head')
  assert.equal(old?.jointIndex, 2)
})
