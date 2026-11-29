// A refused request's message (fix plan item 14).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { errorSentences } from '../src/lib/errorText.ts'

test('a nested settings refusal gives its sentence, not only the status', () => {
  const body = { settings: { clap_times: ['Give one clap time per camera (2), or none.'] } }
  assert.deepEqual(errorSentences(body), ['Give one clap time per camera (2), or none.'])
})

test('flat field errors and detail still read as before', () => {
  assert.deepEqual(errorSentences({ email: ['Taken.'], name: ['Too long.'] }), ['Taken.', 'Too long.'])
  assert.deepEqual(errorSentences({ detail: 'Not found.' }), ['Not found.'])
  assert.deepEqual(errorSentences(null), [])
})
