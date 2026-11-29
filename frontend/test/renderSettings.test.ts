// "More settings" on the motion page (SPEC-wave2.md item 3, done checks 3, 5 and 6).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SETTINGS,
  describe,
  checkSettings,
  checkTimesFor,
  followCameras,
  formFrom,
  isDefault,
  loudnessLabel,
  settingsWords,
  otherSmoother,
  rerunSettings,
  toRequest,
  type RenderSettings,
} from '../src/features/motions/renderSettings.ts'

const names = ['Cam 1', 'Cam 2']
const CAMS = ['r1', 'r2']

test('a form left as it opens sends the defaults, with each clap found from the sound', () => {
  const check = toRequest(formFrom(null, CAMS), names)
  assert.equal(check.ok, true)
  if (check.ok) {
    assert.deepEqual(check.settings, DEFAULT_SETTINGS)
    assert.equal(check.settings.clap_times, null)
  }
})

test('the next render starts from the last render settings', () => {
  const last: RenderSettings = { ...DEFAULT_SETTINGS, smoother: 'butterworth', clap_loudness: 0.7, clap_times: [1.25, 0.8], fov: [null, 70] }
  const form = formFrom(last, CAMS)
  assert.equal(form.smoother, 'butterworth')
  assert.equal(form.clapLoudness, 0.7)
  assert.deepEqual(form.clapTimes, ['1.25', '0.8'])
  assert.deepEqual(form.fov, ['', '70'])
})

test('per-camera boxes start empty when the camera count changed since the last render', () => {
  const form = formFrom({ ...DEFAULT_SETTINGS, clap_times: [1, 2] }, ['r1', 'r2', 'r3'])
  assert.deepEqual(form.clapTimes, ['', '', ''])
})

test('typed clap times are sent as numbers, a comma read as a decimal point', () => {
  const form = { ...formFrom(null, CAMS), clapTimes: ['1,25', ' 0.8 '] }
  const check = toRequest(form, names)
  assert.equal(check.ok, true)
  if (check.ok) assert.deepEqual(check.settings.clap_times, [1.25, 0.8])
})

test('some clap time boxes filled and some empty asks for the rest', () => {
  const check = toRequest({ ...formFrom(null, CAMS), clapTimes: ['1.2', ''] }, names)
  assert.equal(check.ok, false)
  if (!check.ok) assert.match(check.problems[0], /Cam 2/)
})

test('a clap time that is not a number of seconds, or a field of view out of range, is refused with the camera named', () => {
  const bad = toRequest({ ...formFrom(null, CAMS), clapTimes: ['abc', '-1'], fov: ['10', ''] }, names)
  assert.equal(bad.ok, false)
  if (!bad.ok) {
    assert.equal(bad.problems.length, 3)
    assert.match(bad.problems.join(' '), /Cam 1.*Cam 2.*Cam 1/)
  }
})

test('a field of view typed for one camera only is sent for that camera, the rest left to the default', () => {
  const check = toRequest({ ...formFrom(null, CAMS), fov: ['', '70'] }, names)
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
  assert.match(lines.join('\n'), /Sync: clap · loudness Very quiet\n/)
  assert.match(lines.join('\n'), /Clap times typed: Cam 1 1\.25 s, Cam 2 0\.80 s/)
  assert.match(lines.join('\n'), /Field of view: Cam 2 70°/)
})

test('with the chirp chosen, the loudness words never name the clap', () => {
  const lines = describe({ ...DEFAULT_SETTINGS, sync_signal: 'chirp', clap_loudness: 0.5 }, names)
  // the loudness carries no sound word (it used to read "Very quiet chirp", and before that "Very quiet clap")
  assert.match(lines.join('\n'), /loudness Very quiet(\n|$)/)
  assert.doesNotMatch(lines.join('\n'), /clap/i)
  // the choices carry no sound word: the field above them says which sound (Gianni, 2026-11-29)
  assert.equal(loudnessLabel(0.7), 'Quiet')
  assert.equal(loudnessLabel(0.5), 'Very quiet')
  assert.equal(loudnessLabel(1), 'Normal')
  assert.equal(loudnessLabel(0.3), '0.3')
})

test('the compare table words for a chirp render name the chirp', () => {
  assert.equal(
    settingsWords({ ...DEFAULT_SETTINGS, sync_signal: 'chirp', clap_loudness: 0.7, clap_times: [1, 2] }),
    'chirp, loudness Quiet, typed chirp times',
  )
  assert.equal(settingsWords({ ...DEFAULT_SETTINGS, clap_times: [1, 2] }), 'typed clap times')
  assert.equal(settingsWords(DEFAULT_SETTINGS), 'defaults')
})

test('a render that reused a calibration names the render it came from', () => {
  const lines = describe({ ...DEFAULT_SETTINGS, calibration_from: 'abc', calibration_from_label: '"Arm raise" version 5' }, names)
  assert.ok(lines.includes('Calibration: reused from "Arm raise" version 5'))
})

test('a reused calibration is not carried into the next render form', () => {
  assert.equal(formFrom({ ...DEFAULT_SETTINGS, calibration_from: 'abc' }, CAMS).calibrationFrom, null)
})

test('the form keeps a chosen calibration and sends it', () => {
  const check = toRequest({ ...formFrom(null, CAMS), calibrationFrom: 'abc' }, names)
  assert.equal(check.ok, true)
  if (check.ok) assert.equal(check.settings.calibration_from, 'abc')
})

// fix plan items 1, 6, 7 and 13
test('typed clap times and fields of view move with their camera when the cameras are reordered', () => {
  const form = { ...formFrom(null, ['front', 'side']), clapTimes: ['1.2', '3.4'], fov: ['', '70'] }
  const moved = followCameras(form, ['side', 'front'])
  assert.deepEqual(moved.clapTimes, ['3.4', '1.2'])
  assert.deepEqual(moved.fov, ['70', ''])
})

test('a recording swapped in starts with empty boxes, and the other choices stay', () => {
  const form = { ...formFrom(null, ['front', 'side']), smoother: 'butterworth' as const, clapLoudness: 0.5, clapTimes: ['1.2', '3.4'] }
  const swapped = followCameras(form, ['front', 'back', 'side'])
  assert.deepEqual(swapped.clapTimes, ['1.2', '', '3.4'])
  assert.equal(swapped.smoother, 'butterworth')
  assert.equal(swapped.clapLoudness, 0.5)
})

test('a chosen calibration is dropped when the cameras are reordered', () => {
  const form = { ...formFrom(null, ['front', 'side']), calibrationFrom: 'abc' }
  assert.equal(followCameras(form, ['side', 'front']).calibrationFrom, null)
  assert.equal(followCameras(form, ['front', 'side']).calibrationFrom, 'abc')
})

test('a mistake in a box leaves the check listening for the chosen signal and loudness', () => {
  const form = { ...formFrom(null, CAMS), syncSignal: 'chirp' as const, clapLoudness: 0.5, fov: ['abc', ''] }
  const used = checkSettings(form, toRequest(form, names))
  assert.deepEqual(used.settings, { clap_loudness: 0.5, sync_signal: 'chirp', clap_times: null })
  assert.equal(used.partial, true)
})

test("the check's times fill the boxes only when it listened for the form's signal, from the sound, for these cameras", () => {
  const form = formFrom(null, CAMS)
  const check = { signal: 'clap' as const, videos: [{ clap_s: 1.25 }, { clap_s: 0.8 }] }
  assert.deepEqual(checkTimesFor(check, form, CAMS), ['1.25', '0.8'])
  assert.equal(checkTimesFor(check, { ...form, syncSignal: 'chirp' }, CAMS), null)
  assert.equal(checkTimesFor(check, form, ['r2', 'r1']), null)
  assert.equal(checkTimesFor({ ...check, videos: [{ clap_s: 1.25, typed: true }, { clap_s: 0.8, typed: true }] }, form, CAMS), null)
})

test('a field of view box hidden because the camera has lens data is neither checked nor sent', () => {
  const form = { ...formFrom(null, CAMS), fov: ['20', '70'] }
  const check = toRequest(form, names, [true, false])
  assert.equal(check.ok, true)
  if (check.ok) assert.deepEqual(check.settings.fov, [null, 70])
})

test('no field of view is sent while a calibration is reused', () => {
  const check = toRequest({ ...formFrom(null, CAMS), fov: ['', '70'], calibrationFrom: 'abc' }, names)
  assert.equal(check.ok, true)
  if (check.ok) assert.equal(check.settings.fov, null)
})

test('with chirp chosen the box problems say chirp', () => {
  const check = toRequest({ ...formFrom(null, CAMS), syncSignal: 'chirp', clapTimes: ['1', ''] }, names)
  assert.equal(check.ok, false)
  if (!check.ok) assert.match(check.problems[0], /chirp time/)
})
