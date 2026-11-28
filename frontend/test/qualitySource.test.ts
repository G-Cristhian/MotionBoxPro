// Where the take results view gets its per-frame quality (docs/specs/take-results/PLAN.md 1.6; SPEC done checks 13 and 15):
// the server's file when the version has one, otherwise the development sample when it is set,
// otherwise a reason. Tested as a pure function; the page's hook only fetches what it says.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chooseQualitySource } from '../src/features/results/qualitySource.ts'

const results = (has_quality: boolean, quality_reason: string | null = null) => ({ has_quality, quality_reason })

test('nothing is chosen before the skeleton has loaded', () => {
  assert.deepEqual(chooseQualitySource({ frames: null, results: results(true), resultsProblem: null }), { kind: 'idle' })
})

test('it waits for the results answer rather than guessing', () => {
  assert.deepEqual(chooseQualitySource({ frames: 10, results: null, resultsProblem: null, sampleUrl: '/s.json' }), {
    kind: 'wait',
  })
})

test('a version with a stored file uses the server, even with the development sample set', () => {
  assert.deepEqual(chooseQualitySource({ frames: 10, results: results(true), resultsProblem: null, sampleUrl: '/s.json' }), {
    kind: 'server',
  })
})

test('without a stored file the development sample is used when set', () => {
  assert.deepEqual(chooseQualitySource({ frames: 10, results: results(false, 'Rendered before.'), resultsProblem: null, sampleUrl: '/s.json' }), {
    kind: 'sample',
    url: '/s.json',
  })
})

test('otherwise the server reason is shown', () => {
  assert.deepEqual(chooseQualitySource({ frames: 10, results: results(false, 'Rendered before.'), resultsProblem: null }), {
    kind: 'none',
    reason: 'Rendered before. The skeleton is shown in a neutral colour.',
  })
  // an older server without a reason still gets words
  const none = chooseQualitySource({ frames: 10, results: results(false), resultsProblem: null })
  assert.equal(none.kind, 'none')
  assert.ok(none.kind === 'none' && none.reason.includes('neutral colour'))
})

test('when the results call failed, the reason says so', () => {
  const none = chooseQualitySource({ frames: 10, results: null, resultsProblem: 'Camera positions could not be loaded (x).' })
  assert.equal(none.kind, 'none')
  assert.ok(none.kind === 'none' && /could not be checked/.test(none.reason))
  // the server may have answered with an error, so the words must not blame the connection
  assert.ok(none.kind === 'none' && !/did not answer/.test(none.reason) && /try again/.test(none.reason))
})

test('when the results call failed and the development sample is set, the sample is used', () => {
  assert.deepEqual(chooseQualitySource({ frames: 10, results: null, resultsProblem: 'failed', sampleUrl: '/s.json' }), {
    kind: 'sample',
    url: '/s.json',
  })
})
