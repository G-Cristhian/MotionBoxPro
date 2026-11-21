// The run going now and the stops still finishing (src/main/runs.ts, wired in main.ts).
const test = require('node:test')
const assert = require('node:assert/strict')
const { createRunKeeper, ALREADY_RUNNING, CLOSING } = require('../dist/main/main/runs.js')

const tick = () => new Promise((resolve) => setImmediate(resolve))

/**
 * A stand-in run: `end()` ends it, `stopped(warning)` ends its stop (taskkill finishing), `cancels`
 * counts cancel() calls. cancel() gives back the same stop on a second call, as runPipeline's does.
 */
function fakeRun(name) {
  const run = { name, cancels: 0 }
  run.done = new Promise((resolve) => (run.end = () => resolve({ ok: false, cancelled: true })))
  run.stop = new Promise((resolve) => (run.stopped = resolve))
  run.cancel = () => {
    run.cancels++
    return run.stop
  }
  return run
}

test("a new run's Cancel works while an earlier run's stop is still finishing", async () => {
  const runs = createRunKeeper(5000)
  const a = fakeRun('a')
  void runs.track(() => a)
  runs.cancel()
  a.end() // the run has ended, its taskkill has not
  await tick()
  assert.equal(runs.busy(), true, "the old stop is no longer waited on")

  const b = fakeRun('b')
  void runs.track(() => b)
  runs.cancel()
  assert.equal(b.cancels, 1, "the new run's Cancel was ignored")
})

test("Quit then waits on the old stop and stops the new run too", async () => {
  const runs = createRunKeeper(5000)
  const a = fakeRun('a')
  void runs.track(() => a)
  runs.cancel()
  a.end()
  await tick()
  const b = fakeRun('b')
  void runs.track(() => b)

  let over = false
  const quit = runs.stopForQuit().then((w) => ((over = true), w))
  assert.equal(b.cancels, 1, 'Quit left the new run going')
  b.stopped(undefined)
  b.end()
  await tick()
  assert.equal(over, false, "Quit did not wait for the old run's stop")
  a.stopped('the workers may still be running')
  assert.equal(await quit, 'the workers may still be running')
})

test('a stop is forgotten once it has finished, and the keeper is idle again', async () => {
  const runs = createRunKeeper(5000)
  const a = fakeRun('a')
  const result = runs.track(() => a)
  assert.equal(runs.busy(), true)
  runs.cancel()
  runs.cancel() // a second press: the same stop
  a.end()
  await result
  a.stopped(undefined)
  await tick()
  assert.equal(runs.busy(), false)
})

test('a second run or a check is refused while one is going, and allowed after it', async () => {
  const runs = createRunKeeper(5000)
  const a = fakeRun('a')
  const result = runs.track(() => a)
  assert.throws(() => runs.refuseNewWork(), { message: ALREADY_RUNNING })
  await assert.rejects(runs.track(() => assert.fail('a second run was started')), { message: ALREADY_RUNNING })
  a.end()
  await result
  runs.refuseNewWork()
})

test('once the app has started to quit, no new run or check starts', async () => {
  const runs = createRunKeeper(5000)
  const a = fakeRun('a')
  void runs.track(() => a)
  const quit = runs.stopForQuit()
  a.stopped(undefined)
  a.end()
  await quit
  // the wait is over, but the app may still be showing the warning box: the window is still there
  assert.throws(() => runs.refuseNewWork(), { message: CLOSING })
  await assert.rejects(runs.track(() => assert.fail('a run started while the app was quitting')), { message: CLOSING })
})

test("a cancel that throws at once does not break Cancel or Quit", async () => {
  const runs = createRunKeeper(200)
  const broken = { done: new Promise(() => {}), cancel: () => { throw new Error('no handle') } }
  void runs.track(() => broken)
  runs.cancel()
  await tick()
  const t0 = Date.now()
  await runs.stopForQuit() // the run never ends: the wait gives up at its timeout
  assert.ok(Date.now() - t0 < 1500)
})

test('Cancel with no run does nothing', () => {
  const runs = createRunKeeper(5000)
  runs.cancel()
  assert.equal(runs.busy(), false)
})
