// Reading out3d.quality.json in the browser (slice 3; SPEC "Decided": built against a sample file
// until the database stores it). A file that does not fit the skeleton is refused, not drawn.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkQualityFile } from '../src/features/results/qualityFile.ts'

const file = (over: Record<string, unknown> = {}) => ({
  format: 2,
  fps: 30,
  frames: 3,
  thresholds_px: { good: 3, bad: 10 },
  joints: ['LEFT_KNEE'],
  cameras: ['a', 'b'],
  rig_sources: { LeftKnee: ['LEFT_KNEE'] },
  rebuilt: false,
  state: { LEFT_KNEE: 'gfu' },
  error_cpx: { LEFT_KNEE: [120, null, null] },
  per_camera_cpx: { a: { LEFT_KNEE: [100, null, null] }, b: { LEFT_KNEE: [140, 2300, null] } },
  used: { a: { LEFT_KNEE: '1--' }, b: { LEFT_KNEE: '10-' } },
  ...over,
})

test('a file that fits the skeleton is accepted', () => {
  const out = checkQualityFile(file(), 3)
  assert.equal(out.ok, true)
})

test('a file for a different number of frames is refused, so colours never drift against the motion', () => {
  const out = checkQualityFile(file(), 330)
  assert.equal(out.ok, false)
  assert.match(out.ok ? '' : out.reason, /3 frames.*330/)
})

test('an unknown format, or rows of the wrong length, are refused with a reason', () => {
  // format 1 (tenths of a pixel, no class letters) is no longer read
  assert.equal(checkQualityFile(file({ format: 1 }), 3).ok, false)
  assert.equal(checkQualityFile(file({ state: { LEFT_KNEE: 'gf' } }), 3).ok, false)
  assert.equal(checkQualityFile(file({ error_cpx: { LEFT_KNEE: [1, 2] } }), 3).ok, false)
  assert.equal(checkQualityFile(file({ rig_sources: null }), 3).ok, false)
  assert.equal(checkQualityFile(file({ used: { a: { LEFT_KNEE: '1--' } } }), 3).ok, false)
  assert.equal(checkQualityFile(null, 3).ok, false)
  assert.equal(checkQualityFile('nonsense', 3).ok, false)
})
