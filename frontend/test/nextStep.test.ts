// The motion page's "Next:" note says what a motion still needs before it can be rendered (style fix 2026-11-30).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nextStepText, renderBlockers } from '../src/features/motions/nextStep.ts'

test('a motion with one camera is told to add at least 2 recordings, then render', () => {
  assert.equal(nextStepText(renderBlockers(1, true, 'Alex')), 'add at least 2 recordings, then render.')
})

test('a performer without a height is named, so the note says whose height to add', () => {
  assert.equal(nextStepText(renderBlockers(2, false, 'Alex')), 'add a height for Alex, then render.')
})

test('a motion missing everything lists the steps in order', () => {
  assert.deepEqual(renderBlockers(0, false, null), ['add at least 2 recordings', 'set the performer (or a height)'])
  assert.equal(
    nextStepText(renderBlockers(0, false, null)),
    'add at least 2 recordings, set the performer (or a height), then render.',
  )
})

test('a motion ready to render shows no note', () => {
  assert.deepEqual(renderBlockers(2, true, 'Alex'), [])
  assert.equal(nextStepText([]), null)
})

test('a motion with versions is told to delete them before it can change its cameras', () => {
  // its Choose recordings button is disabled while it has versions, so "add recordings" alone could not be done
  assert.equal(
    nextStepText(renderBlockers(1, true, 'Alex', true)),
    'delete its versions to change its cameras, add at least 2 recordings, then render.',
  )
  // locked but with its cameras, nothing about them is said
  assert.equal(nextStepText(renderBlockers(2, false, 'Alex', true)), 'add a height for Alex, then render.')
})
