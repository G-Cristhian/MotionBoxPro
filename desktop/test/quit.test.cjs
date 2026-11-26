// When the app may exit while a run is going (src/main/quit.ts, wired in main.ts).
const test = require('node:test')
const assert = require('node:assert/strict')
const { createQuitGuard } = require('../dist/main/main/quit.js')

/** A guard over a stand-in run: `finish()` ends the stop, `quits` counts app.quit calls. */
function setup({ running = true } = {}) {
  const state = { running, stops: 0, quits: 0, finish: null, warned: [] }
  const guard = createQuitGuard({
    isRunning: () => state.running,
    stop: () => {
      state.stops++
      return new Promise((resolve) => (state.finish = resolve))
    },
    warn: async (text) => void state.warned.push({ text, quitsBefore: state.quits }),
    quit: () => {
      state.quits++
      // app.quit runs before-quit again, as Electron does
      assert.equal(guard.holdQuit(), false, 'the quit after the stop is let through')
    },
  })
  return { guard, state }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('Quit with no run exits at once', () => {
  const { guard, state } = setup({ running: false })
  assert.equal(guard.holdQuit(), false)
  assert.equal(state.stops, 0)
})

test('Quit during a run waits for the stop, then quits once', async () => {
  const { guard, state } = setup()
  assert.equal(guard.holdQuit(), true)
  assert.equal(state.stops, 1)
  await tick()
  assert.equal(state.quits, 0, 'quit before the stop was over')
  state.finish()
  await tick()
  assert.equal(state.quits, 1)
})

test('a second Quit during the stop waits on the same stop', async () => {
  const { guard, state } = setup()
  guard.holdQuit()
  assert.equal(guard.holdQuit(), true, 'the second Quit went through at once')
  // the run itself has ended, but the stop command is still finishing: keep waiting
  state.running = false
  assert.equal(guard.holdQuit(), true, 'a Quit after the run ended but before the stop was over went through')
  assert.equal(state.stops, 1, 'a second stop was started')
  state.finish()
  await tick()
  assert.equal(state.quits, 1)
})

test('closing the window during a Quit wait starts no second stop', async () => {
  const { guard, state } = setup()
  guard.holdQuit()
  guard.stopThenQuit() // window-all-closed
  assert.equal(state.stops, 1)
  state.finish()
  await tick()
  assert.equal(state.quits, 1)
})

test('closing the window with no run quits', async () => {
  const { guard, state } = setup({ running: false })
  guard.stopThenQuit()
  await tick()
  assert.equal(state.stops, 0)
  assert.equal(state.quits, 1)
})

test('a stop that fails still lets the app exit', async () => {
  const state = { quits: 0 }
  const guard = createQuitGuard({
    isRunning: () => true,
    stop: () => Promise.reject(new Error('taskkill went wrong')),
    warn: async () => assert.fail('warned with no warning'),
    quit: () => state.quits++,
  })
  assert.equal(guard.holdQuit(), true)
  await tick()
  assert.equal(state.quits, 1)
  assert.equal(guard.holdQuit(), false)
})

// ---- fix commit 7 ----------------------------------------------------------------------------------

test('a stop that may have left the workers is shown before the app exits', async () => {
  const { guard, state } = setup()
  guard.holdQuit()
  state.finish('the workers may still be running')
  await tick()
  assert.deepEqual(state.warned, [{ text: 'the workers may still be running', quitsBefore: 0 }])
  assert.equal(state.quits, 1)
})

test('a clean stop shows nothing', async () => {
  const { guard, state } = setup()
  guard.stopThenQuit()
  state.finish(undefined)
  await tick()
  assert.deepEqual(state.warned, [])
  assert.equal(state.quits, 1)
})

test('the app waits for the warning to be read, and a box that fails still lets it exit', async () => {
  let read
  const state = { quits: 0 }
  const guard = createQuitGuard({
    isRunning: () => true,
    stop: async () => 'left',
    warn: () => new Promise((resolve) => (read = resolve)),
    quit: () => state.quits++,
  })
  guard.holdQuit()
  await tick()
  assert.equal(state.quits, 0, 'exited with the box still open')
  read()
  await tick()
  assert.equal(state.quits, 1)

  const failing = createQuitGuard({
    isRunning: () => true,
    stop: async () => 'left',
    warn: () => Promise.reject(new Error('no display')),
    quit: () => state.quits++,
  })
  failing.holdQuit()
  await tick()
  assert.equal(state.quits, 2)
})
