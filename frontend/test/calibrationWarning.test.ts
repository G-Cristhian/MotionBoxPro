// Issue #191: the words shown above the player when a render's calibration error is over the limit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { calibrationWarningText } from '../src/features/results/calibrationWarning.ts'

test('an over-limit calibration says the animation may be inaccurate, with its numbers and likely causes', () => {
  const { headline, detail } = calibrationWarningText({ mean_px: 13.2, worst_px: 15.5, limit_px: 10 })
  assert.equal(headline, 'This animation may be inaccurate.')
  assert.match(detail, /calibration error 13\.2 px on average, 15\.5 px at the worst camera \(under 10 px is good\)/)
  assert.match(detail, /phone may have moved/)
  assert.match(detail, /More settings/)
})

test('without saved numbers it still warns, naming the limit', () => {
  const { detail } = calibrationWarningText({ mean_px: null, worst_px: null, limit_px: 10 })
  assert.match(detail, /the calibration error is over 10 px\./)
})

test('the words are for a web user: no command-line options or file names', () => {
  const { headline, detail } = calibrationWarningText({ mean_px: 12, worst_px: 12, limit_px: 7.5 })
  assert.doesNotMatch(headline + detail, /--|\.json|\.py|\.md|max-error/)
  assert.match(detail, /under 7\.5 px/)
})
