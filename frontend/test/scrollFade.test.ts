// Motion page review, 2026-11-30: on a phone, a table wider than the screen shows a fade on its right edge while
// there is more of it to scroll to, and none once the reader has reached its end.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hasMoreRight } from '../src/lib/scrollFade.ts'

test('a table wider than its box, not yet scrolled to the end, shows the fade', () => {
  assert.equal(hasMoreRight(0, 330, 977), true)
  assert.equal(hasMoreRight(500, 330, 977), true)
})

test('no fade once the table fits or is scrolled to its end', () => {
  assert.equal(hasMoreRight(0, 330, 330), false)
  assert.equal(hasMoreRight(647, 330, 977), false)
  assert.equal(hasMoreRight(646.5, 330, 977), false)
})
