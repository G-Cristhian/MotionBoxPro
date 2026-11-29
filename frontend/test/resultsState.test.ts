// What the results page shows for each state of the take (SPEC done checks 1 and 10).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { viewState } from '../src/features/results/resultsState.ts'

const version = (number: number, status: string, error = '') => ({ number, status, error })

test('a done version is ready to show', () => {
  const state = viewState({ kind: 'loaded', versions: [version(1, 'failed', 'x'), version(2, 'done')] }, '2')
  assert.deepEqual(state, { kind: 'ready', number: 2 })
})

test('a queued or running version is still processing', () => {
  assert.deepEqual(viewState({ kind: 'loaded', versions: [version(1, 'queued')] }, '1'), {
    kind: 'processing',
    status: 'queued',
  })
  assert.deepEqual(viewState({ kind: 'loaded', versions: [version(1, 'running')] }, '1'), {
    kind: 'processing',
    status: 'running',
  })
})

test('a failed version carries its error, or says it is unknown', () => {
  assert.deepEqual(viewState({ kind: 'loaded', versions: [version(3, 'failed', 'Too few cameras')] }, '3'), {
    kind: 'failed',
    error: 'Too few cameras',
  })
  assert.deepEqual(viewState({ kind: 'loaded', versions: [version(3, 'failed')] }, '3'), {
    kind: 'failed',
    error: 'No reason was recorded.',
  })
})

test('a version number the motion does not have, or not a number at all, is not found', () => {
  const loaded = { kind: 'loaded' as const, versions: [version(1, 'done')] }
  assert.deepEqual(viewState(loaded, '7'), { kind: 'not-found' })
  assert.deepEqual(viewState(loaded, 'abc'), { kind: 'not-found' })
  assert.deepEqual(viewState(loaded, '1.5'), { kind: 'not-found' })
  assert.deepEqual(viewState(loaded, undefined), { kind: 'not-found' })
})

test('a 404 is not found (the server answers 404 for someone else motion too)', () => {
  assert.deepEqual(viewState({ kind: 'error', status: 404, message: 'Not found.' }, '1'), { kind: 'not-found' })
})

test('a 403 means the login session has ended (Django session login answers 403 when logged out)', () => {
  assert.deepEqual(viewState({ kind: 'error', status: 403, message: 'No.' }, '1'), { kind: 'signed-out' })
  assert.deepEqual(viewState({ kind: 'error', status: 401, message: 'No.' }, '1'), { kind: 'signed-out' })
})

test('no answer at all means the server cannot be reached', () => {
  const state = viewState({ kind: 'error', status: null, message: "Can't reach the server" }, '1')
  assert.deepEqual(state, { kind: 'unreachable', message: "Can't reach the server" })
})

test('any other server error is shown with its message', () => {
  const state = viewState({ kind: 'error', status: 500, message: 'The server answered with HTTP 500' }, '1')
  assert.deepEqual(state, { kind: 'error', message: 'The server answered with HTTP 500' })
})

test('while the motion is loading, the page is loading', () => {
  assert.deepEqual(viewState({ kind: 'loading' }, '1'), { kind: 'loading' })
})

test('a poll that fails because the take is gone or the login ended stops polling; anything else retries (round 3, 3.3)', async () => {
  const { pollFailureIsFinal } = await import('../src/features/results/resultsState.ts')
  assert.equal(pollFailureIsFinal(404), true)
  assert.equal(pollFailureIsFinal(403), true)
  assert.equal(pollFailureIsFinal(401), true)
  assert.equal(pollFailureIsFinal(null), false) // no answer: keep trying
  assert.equal(pollFailureIsFinal(502), false)
  assert.equal(pollFailureIsFinal(0), false)
})

test('a cancelled version says so, not "unknown status" (scan of 2026-11-28, A-F3 and C-F5)', () => {
  assert.deepEqual(viewState({ kind: 'loaded', versions: [version(4, 'cancelled')] }, '4'), { kind: 'cancelled' })
})
