// Issue #191: the words shown above the player when a render's calibration error is over the limit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { calibrationNoticeFor, calibrationWarningText } from '../src/features/results/calibrationWarning.ts'
import type { ApiCalibrationWarning } from '../src/lib/motions.ts'

const over: ApiCalibrationWarning = {
  kind: 'mean', mean_px: 13.17, worst_px: 15.5, worst_camera: 'Camera 2 · Left phone', limit_px: 10, reused: false, fov_used: false,
}

test('an over-limit calibration says the animation may be inaccurate, with its numbers, the scale and what to do', () => {
  const { headline, detail } = calibrationWarningText(over, 3)
  assert.equal(headline, 'This animation may be inaccurate.')
  assert.match(detail, /calibration error 13\.2 px on average, worst 15\.5 px at Camera 2 · Left phone \(the limit is 10 px; under 3 px is good\)/)
  assert.match(detail, /phone may have moved/)
  // an all-iPhone take used no field of view, so it is not named as a cause
  assert.doesNotMatch(detail, /field of view/)
})

test('one camera over the limit is named though the average is within it', () => {
  const { detail } = calibrationWarningText({ ...over, kind: 'camera', mean_px: 9.67, worst_px: 27, worst_camera: 'Camera 3 · Right phone' }, 3)
  assert.match(detail, /^Camera 3 · Right phone could not be lined up well: its calibration error is 27\.0 px .*though the cameras average 9\.7 px\./)
})

test('a reused calibration is told to make a new one, not to change the field of view', () => {
  const { detail } = calibrationWarningText({ ...over, reused: true, fov_used: true }, 3)
  assert.match(detail, /reused an earlier calibration that was itself over the limit/)
  assert.match(detail, /"Make a new calibration"/)
  assert.doesNotMatch(detail, /field of view|phone may have moved/)
})

test('the field of view is named only when a camera used one, and softly when unknown', () => {
  const fov = calibrationWarningText({ ...over, fov_used: true }, 3).detail
  assert.match(fov, /If a field of view under the motion's More settings is wrong, correct it and render again\./)
  // filming again is offered for a moved phone or a switched lens, not as the fix for a field of view
  assert.match(fov, /lens may have switched: if so, film the take again/)
  assert.match(calibrationWarningText({ ...over, fov_used: null }, 3).detail, /If a camera has no iPhone lens data, check its field of view/)
})

test('a number near the limit never reads as the limit or on its other side', () => {
  assert.match(calibrationWarningText({ ...over, mean_px: 10.03, worst_px: 10.04 }, 3).detail, /10\.03 px on average, worst 10\.04 px/)
  assert.match(calibrationWarningText({ ...over, mean_px: 10.004 }, 3).detail, /10\.004 px on average/)
  const camera = calibrationWarningText({ ...over, kind: 'camera', mean_px: 9.96, worst_px: 12 }, 3).detail
  assert.match(camera, /though the cameras average 9\.96 px/)
})

test('without usable numbers it still warns, naming the limit', () => {
  const { detail } = calibrationWarningText({ ...over, mean_px: null, worst_px: null, worst_camera: null }, 3)
  assert.match(detail, /the calibration error is over the 10 px limit\./)
})

test('the words are for a web user: no command-line options or file names', () => {
  for (const w of [over, { ...over, reused: true }, { ...over, kind: 'camera' as const }]) {
    const { headline, detail } = calibrationWarningText(w, 3)
    assert.doesNotMatch(headline + detail, /--|\.json|\.py|\.md|max-error/)
  }
})

test('the notice shows only for results answered for the version on screen', () => {
  const results = { number: 5, calibration_warning: over, calibration_good_px: 3 }
  assert.ok(calibrationNoticeFor(results, 5))
  assert.equal(calibrationNoticeFor(results, 6), null) // switched to version 6, its results not here yet
  assert.equal(calibrationNoticeFor({ ...results, calibration_warning: null }, 5), null)
  assert.equal(calibrationNoticeFor(null, 5), null)
})
