// parseClapTimes, the clap-times box (node --test, after tsc -p tsconfig.main.json).
const test = require('node:test')
const assert = require('node:assert/strict')
const { parseClapTimes } = require('../dist/main/shared/clapTimes.js')

test('a blank box means find the claps from the audio', () => {
  assert.equal(parseClapTimes('', 3), null)
  assert.equal(parseClapTimes('   ', 3), null)
})

test('commas, semicolons and spaces all separate the times', () => {
  assert.deepEqual(parseClapTimes('1.25 0.80 1.10', 3), [1.25, 0.8, 1.1])
  assert.deepEqual(parseClapTimes('1.25, 0.80; 1.10', 3), [1.25, 0.8, 1.1])
  assert.deepEqual(parseClapTimes('  1.25,0.80  ', 2), [1.25, 0.8])
})

test('a stray comma is not a clap at 0 s (#105)', () => {
  assert.deepEqual(parseClapTimes('1.25, 0.80,', 2), [1.25, 0.8])
  assert.deepEqual(parseClapTimes(',1.25 0.80', 2), [1.25, 0.8])
  assert.deepEqual(parseClapTimes('1.25,,0.80', 2), [1.25, 0.8])
  // with three videos the same text is one time short, so it is refused
  assert.equal(parseClapTimes('1.25, 0.80,', 3), 'Give 3 clap times, one per video in camera order (got 2).')
})

test('a typed 0 is still a time', () => {
  assert.deepEqual(parseClapTimes('0 1.5', 2), [0, 1.5])
})

test('words, negative and endless numbers are refused', () => {
  const message = 'Clap times must be numbers of seconds, e.g. 1.25 0.80 1.10'
  assert.equal(parseClapTimes('1.25 abc', 2), message)
  assert.equal(parseClapTimes('1.25 -0.5', 2), message)
  assert.equal(parseClapTimes('1.25 1e999', 2), message)
})

test('a list of the wrong length is refused', () => {
  assert.equal(parseClapTimes('1.25 0.80 1.10', 2), 'Give 2 clap times, one per video in camera order (got 3).')
})

test('only plain decimals with a point count as seconds', () => {
  const message = 'Clap times must be numbers of seconds, e.g. 1.25 0.80 1.10'
  assert.deepEqual(parseClapTimes('1 .5 2.', 3), [1, 0.5, 2])
  assert.equal(parseClapTimes('0x10 1.5', 2), message)
  assert.equal(parseClapTimes('1e2 1.5', 2), message)
  assert.equal(parseClapTimes('+1 1.5', 2), message)
})

const HINT = 'Commas separate the times; use a point for decimals (1.25, not 1,25).'
// the hint for a "digits,digits" group also says how to write it as two whole-second times
const pairHint = (a, b) => `${HINT} If ${a},${b} is two times, put a space after the comma (${a}, ${b}).`

test('decimal commas are named instead of being split into extra times', () => {
  const hint = HINT
  // four videos: "1,5 2,5" would otherwise pass as 1, 5, 2, 5
  assert.equal(parseClapTimes('1,5 2,5', 4), pairHint(1, 5))
  assert.equal(parseClapTimes('1,25', 2), pairHint(1, 25))
  assert.equal(parseClapTimes('1,25;0,80', 4), pairHint(1, 25))
  assert.equal(parseClapTimes('1,5 2.5 3,1', 5), pairHint(1, 5))
  assert.deepEqual(parseClapTimes('1,2,3', 3), [1, 2, 3]) // whole seconds with commas between them
  assert.deepEqual(parseClapTimes('1.25,0.80', 2), [1.25, 0.8])
  assert.equal(parseClapTimes('1,2,3', 2), `Give 2 clap times, one per video in camera order (got 3). ${hint}`)
})

test('a stray comma does not hide a decimal comma, and ",5" is one', () => {
  // each would otherwise split into exactly as many times as videos: 1, 5, 2, 5 / 1, 25 / 5, 5
  assert.equal(parseClapTimes('1,5, 2,5,', 4), pairHint(1, 5))
  assert.equal(parseClapTimes('1,25,', 2), pairHint(1, 25))
  assert.equal(parseClapTimes(',5 ,5', 2), HINT) // no pair to suggest
  assert.equal(parseClapTimes('1,5,, 2,5', 4), pairHint(1, 5))
  // two whole seconds typed with a comma: the hint says how to write them
  assert.equal(parseClapTimes('10,20', 2), pairHint(10, 20))
  assert.equal(parseClapTimes('1,2, 3', 3), pairHint(1, 2))
  // stray commas beside point decimals and whole-second lists are still fine
  assert.deepEqual(parseClapTimes('1.25, 0.80,', 2), [1.25, 0.8])
  assert.deepEqual(parseClapTimes(',1.25 0.80', 2), [1.25, 0.8])
  assert.deepEqual(parseClapTimes('1,2,3,', 3), [1, 2, 3])
  assert.deepEqual(parseClapTimes('1,,5', 2), [1, 5])
  // a stray comma in front, or a point after, does not hide it either
  assert.equal(parseClapTimes(',1,5 ,2,5', 4), pairHint(1, 5))
  assert.equal(parseClapTimes(',1,5', 2), pairHint(1, 5))
  assert.equal(parseClapTimes('1,5. 2,5.', 4), pairHint(1, 5))
  assert.deepEqual(parseClapTimes(',1.25 ,0.80', 2), [1.25, 0.8])
  // half a second written ",5" with a full stop after it is not 5 s; nor with points and commas mixed after
  assert.equal(parseClapTimes(',5. ,8.', 2), HINT)
  assert.equal(parseClapTimes('0 ,5.', 2), HINT)
  assert.equal(parseClapTimes(',25. ,80.', 2), HINT)
  assert.equal(parseClapTimes(',5.,', 1), HINT)
  assert.equal(parseClapTimes('1,5.,', 2), pairHint(1, 5))
  assert.equal(parseClapTimes('1,5..', 2), pairHint(1, 5))
  // whole seconds with a full stop after, and point decimals, still read as before
  assert.deepEqual(parseClapTimes('5. 8.', 2), [5, 8])
  assert.deepEqual(parseClapTimes('1 5.,', 2), [1, 5])
})

test('a number too long to be finite is refused', () => {
  assert.equal(parseClapTimes(`${'9'.repeat(400)} 1.5`, 2), 'Clap times must be numbers of seconds, e.g. 1.25 0.80 1.10')
})

test('the decimal hint on a wrong count only where a comma sits between whole numbers', () => {
  // points already used: the count is the only problem
  assert.equal(parseClapTimes('1.25,0.80', 3), 'Give 3 clap times, one per video in camera order (got 2).')
  assert.equal(parseClapTimes('1.25,0.80,1.10', 2), 'Give 2 clap times, one per video in camera order (got 3).')
  // whole numbers around a comma may be decimal commas: the hint stays
  assert.equal(parseClapTimes('1,25,0,80', 3), `Give 3 clap times, one per video in camera order (got 4). ${HINT}`)
  assert.equal(parseClapTimes('1.25,0,80', 2), `Give 2 clap times, one per video in camera order (got 3). ${HINT}`)
})
