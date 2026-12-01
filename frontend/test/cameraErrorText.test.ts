import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cameraErrorText } from '../src/features/streaming/streamingHelpers.ts'

// the browser throws a DOMException; Node has one too, with the same name and message fields
const browserError = (name: string, message: string) => new DOMException(message, name)
const FALLBACK = 'The camera could not be opened. Try again.'

test('a missing webcam says what to do instead of the browser text "Requested device not found"', () => {
  const text = cameraErrorText(browserError('NotFoundError', 'Requested device not found'), FALLBACK)
  assert.equal(text, 'No camera found. Plug in a webcam or allow camera access in the browser, then try again.')
  assert.doesNotMatch(text, /Requested device/)
})

test('on the phone page a missing camera does not ask for a webcam', () => {
  const text = cameraErrorText(browserError('NotFoundError', 'Requested device not found'), FALLBACK, 'phone')
  assert.doesNotMatch(text, /webcam/)
  assert.match(text, /^No camera found/)
})

test('each common camera error gets its own plain sentence, without the raw browser text', () => {
  const cases: [string, string, RegExp][] = [
    ['NotAllowedError', 'Permission denied', /^Camera access is blocked\./],
    ['PermissionDeniedError', 'Permission denied', /^Camera access is blocked\./],
    ['NotReadableError', 'Could not start video source', /^The camera is busy\./],
    ['TrackStartError', 'Could not start video source', /^The camera is busy\./],
    ['OverconstrainedError', 'Constraints could be not satisfied.', /^That camera could not be opened\./],
    ['SecurityError', 'The operation is insecure.', /https/],
    ['DevicesNotFoundError', 'Requested device not found', /^No camera found\./],
    ['AbortError', 'Starting videoinput failed', /^The camera stopped/],
  ]
  for (const [name, raw, expected] of cases) {
    const text = cameraErrorText(browserError(name, raw), FALLBACK)
    assert.match(text, expected, name)
    assert.ok(!text.includes(raw), `${name} keeps the raw text out`)
  }
})

test('an unknown browser error, or something that is not an error, gets the fallback', () => {
  assert.equal(cameraErrorText(browserError('UnknownError', 'Something odd'), FALLBACK), FALLBACK)
  assert.equal(cameraErrorText(new TypeError('x is undefined'), FALLBACK), FALLBACK)
  assert.equal(cameraErrorText('a string', FALLBACK), FALLBACK)
  assert.equal(cameraErrorText(null, FALLBACK), FALLBACK)
  assert.equal(cameraErrorText(new Error(''), FALLBACK), FALLBACK)
})

test("the app's own plain errors are kept as they are", () => {
  const own = new Error('Browser camera capture requires HTTPS or localhost.')
  assert.equal(cameraErrorText(own, FALLBACK), own.message)
})

test('an OverconstrainedError object that is not a DOMException is still recognised by its name', () => {
  // Chrome's older OverconstrainedError was its own class, not a DOMException
  const err = Object.assign(new Error('constraint'), { name: 'OverconstrainedError' })
  assert.match(cameraErrorText(err, FALLBACK), /^That camera could not be opened\./)
})

test('a blocked camera on the phone page does not tell the phone to use localhost', () => {
  const err = Object.assign(new Error('blocked'), { name: 'SecurityError' })
  assert.doesNotMatch(cameraErrorText(err, FALLBACK, 'phone'), /localhost/)
  assert.match(cameraErrorText(err, FALLBACK, 'computer'), /localhost/)
})
