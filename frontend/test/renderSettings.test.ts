// "More settings" on the motion page (SPEC-wave2.md item 3, done checks 3, 5 and 6).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SETTINGS,
  describe,
  formFrom,
  isDefault,
  otherSmoother,
  rerunSettings,
  toRequest,
  type RenderSettings,
} from '../src/features/motions/renderSettings.ts'

const names = ['Cam 1', 'Cam 2']

test('a form left as it opens sends the defaults, with each clap found from the sound', () => {
  const check = toRequest(formFrom(null, 2), names)
  assert.equal(check.ok, true)
  if (check.ok) {
    assert.deepEqual(check.settings, DEFAULT_SETTINGS)
    assert.equal(check.settings.clap_times, null)
  }
})

test('the next render starts from the last render settings', () => {
  const last: RenderSettings = { ...DEFAULT_SETTINGS, smoother: 'butterworth', clap_loudness: 0.7, clap_times: [1.25, 0.8], fov: [null, 70] }
  const form = formFrom(last, 2)
  assert.equal(form.smoother, 'butterworth')
  assert.equal(form.clapLoudness, 0.7)
  assert.deepEqual(form.clapTimes, ['1.25', '0.8'])
  assert.deepEqual(form.fov, ['', '70'])
})

test('per-camera boxes start empty when the camera count changed since the last render', () => {
  const form = formFrom({ ...DEFAULT_SETTINGS, clap_times: [1, 2] }, 3)
  assert.deepEqual(form.clapTimes, ['', '', ''])
})

test('typed clap times are sent as numbers, a comma read as a decimal point', () => {
  const form = { ...formFrom(null, 2), clapTimes: ['1,25', ' 0.8 '] }
  const check = toRequest(form, names)
  assert.equal(check.ok, true)
  if (check.ok) assert.deepEqual(check.settings.clap_times, [1.25, 0.8])
})

test('some clap time boxes filled and some empty asks for the rest', () => {
  const check = toRequest({ ...formFrom(null, 2), clapTimes: ['1.2', ''] }, names)
  assert.equal(check.ok, false)
  if (!check.ok) assert.match(check.problems[0], /Cam 2/)
})

test('a clap time that is not a number of seconds, or a field of view out of range, is refused with the camera named', () => {
  const bad = toRequest({ ...formFrom(null, 2), clapTimes: ['abc', '-1'], fov: ['10', ''] }, names)
  assert.equal(bad.ok, false)
  if (!bad.ok) {
    assert.equal(bad.problems.length, 3)
    assert.match(bad.problems.join(' '), /Cam 1.*Cam 2.*Cam 1/)
  }
})

test('a field of view typed for one camera only is sent for that camera, the rest left to the default', () => {
  const check = toRequest({ ...formFrom(null, 2), fov: ['', '70'] }, names)
  assert.equal(check.ok, true)
  if (check.ok) assert.deepEqual(check.settings.fov, [null, 70])
})

test('rerunning with the other smoother switches between the two', () => {
  assert.equal(otherSmoother('savgol'), 'butterworth')
  assert.equal(otherSmoother('butterworth'), 'savgol')
})

test('a rerun keeps every setting of the render except the smoother', () => {
  const had: RenderSettings = { ...DEFAULT_SETTINGS, clap_loudness: 0.7, clap_times: [1, 2], fov: [null, 70], sync_signal: 'chirp' }
  assert.deepEqual(rerunSettings(had), { ...had, smoother: 'butterworth' })
  // a render from before settings existed reruns with the defaults and Butterworth
  assert.deepEqual(rerunSettings(undefined), { ...DEFAULT_SETTINGS, smoother: 'butterworth' })
})

test('a render with the defaults is described as found from the sound with its own calibration', () => {
  assert.equal(isDefault(DEFAULT_SETTINGS), true)
  const lines = describe(DEFAULT_SETTINGS, names)
  assert.ok(lines.includes('Clap times: found from the sound'))
  assert.ok(lines.includes('Calibration: made for this render'))
})

test('a render with settings lists them for its results', () => {
  const lines = describe({ ...DEFAULT_SETTINGS, smoother: 'butterworth', clap_loudness: 0.5, clap_times: [1.25, 0.8], fov: [null, 70] }, names)
  assert.ok(lines.includes('Smoother: Butterworth'))
  assert.match(lines.join('\n'), /loudness Very quiet clap/)
  assert.match(lines.join('\n'), /Clap times typed: Cam 1 1\.25 s, Cam 2 0\.80 s/)
  assert.match(lines.join('\n'), /Field of view: Cam 2 70°/)
})

test('a render that reused a calibration names the render it came from', () => {
  const lines = describe({ ...DEFAULT_SETTINGS, calibration_from: 'abc', calibration_from_label: '"Arm raise" version 5' }, names)
  assert.ok(lines.includes('Calibration: reused from "Arm raise" version 5'))
})

test('the form keeps a chosen calibration and sends it', () => {
  const check = toRequest({ ...formFrom(null, 2), calibrationFrom: 'abc' }, names)
  assert.equal(check.ok, true)
  if (check.ok) assert.equal(check.settings.calibration_from, 'abc')
})
