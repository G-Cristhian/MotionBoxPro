// errorText (src/shared/errors.ts): the text of an error shown in the window.
const test = require('node:test')
const assert = require('node:assert/strict')
const { errorText } = require('../dist/main/shared/errors.js')

test("Electron's wrapper around a main-process error is dropped, the original message kept whole", () => {
  const wrapped = new Error("Error invoking remote method 'read-text': Error: ENOENT: no such file or directory, open '/out/out3d.metrics.json'")
  assert.equal(errorText(wrapped), "ENOENT: no such file or directory, open '/out/out3d.metrics.json'")
  // an error type that says something is kept
  const typed = new Error("Error invoking remote method 'run': TypeError: Cannot read properties of undefined (reading 'length')")
  assert.equal(errorText(typed), "TypeError: Cannot read properties of undefined (reading 'length')")
  assert.equal(errorText(new Error("Error invoking remote method 'run': Error: A run is already in progress")), 'A run is already in progress')
})

test('other errors and thrown values are shown as they are', () => {
  assert.equal(errorText(new Error('THREE.WebGLRenderer: Error creating WebGL context.')), 'THREE.WebGLRenderer: Error creating WebGL context.')
  assert.equal(errorText('plain text'), 'plain text')
  // the wrapper is only dropped at the start
  assert.equal(errorText(new Error("x: Error invoking remote method 'a': b")), "x: Error invoking remote method 'a': b")
})
