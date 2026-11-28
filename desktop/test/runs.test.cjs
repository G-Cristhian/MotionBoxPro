// The run going now and the stops still finishing (src/main/runs.ts, wired in main.ts).
const test = require('node:test')
const assert = require('node:assert/strict')
const { createRunKeeper, ALREADY_RUNNING, CANCELLED_BEFORE_START, CLOSING } = require('../dist/main/main/runs.js')
const { createQuitGuard } = require('../dist/main/main/quit.js')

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

// ---- fix commit 9: a run is reserved while its output folder is made ------------------------------------

/** A stand-in for making the output folder: `ready()` ends it, `fail(e)` makes it fail. */
function folder() {
  const f = {}
  f.made = new Promise((resolve, reject) => ((f.ready = resolve), (f.fail = reject)))
  return f
}

test('Cancel while the output folder is being made: the run never starts and reads as cancelled', async () => {
  const runs = createRunKeeper(5000)
  const f = folder()
  const result = runs.track(() => assert.fail('the run started after its Cancel'), () => f.made)
  assert.equal(runs.busy(), true)
  runs.cancel()
  f.ready()
  assert.deepEqual(await result, CANCELLED_BEFORE_START)
  assert.equal(runs.busy(), false)
})

test('a second run or a check while the first one is making its folder is refused', async () => {
  const runs = createRunKeeper(5000)
  const f = folder()
  const a = fakeRun('a')
  const result = runs.track(() => a, () => f.made)
  assert.throws(() => runs.refuseNewWork(), { message: ALREADY_RUNNING })
  f.ready()
  await tick()
  a.end()
  await result
})

test('a folder that cannot be made frees the reservation and reports its own error', async () => {
  const runs = createRunKeeper(5000)
  const f = folder()
  const result = runs.track(() => assert.fail('started without a folder'), () => f.made)
  f.fail(new Error('EACCES: permission denied'))
  await assert.rejects(result, { message: 'EACCES: permission denied' })
  assert.equal(runs.busy(), false)
  runs.refuseNewWork()
})

test('Quit while a run is making its folder waits for nothing, quits, and the run never starts', async () => {
  const runs = createRunKeeper(5000)
  let quits = 0
  const guard = createQuitGuard({
    isRunning: () => runs.busy(),
    stop: () => runs.stopForQuit(),
    warn: async () => assert.fail('warned with no warning'),
    quit: () => quits++,
  })
  const f = folder()
  const result = runs.track(() => assert.fail('the run started after Quit'), () => f.made)
  assert.equal(guard.holdQuit(), true, 'Quit went through without closing the door')
  await tick()
  assert.equal(quits, 1)
  f.ready()
  assert.deepEqual(await result, CANCELLED_BEFORE_START)
  assert.throws(() => runs.refuseNewWork(), { message: CLOSING })
})

test('the keeper and the quit guard together: a Quit after a Cancel waits for its taskkill', async () => {
  const runs = createRunKeeper(5000)
  let quits = 0
  const warned = []
  const guard = createQuitGuard({
    isRunning: () => runs.busy(),
    stop: () => runs.stopForQuit(),
    warn: async (text) => void warned.push(text),
    quit: () => quits++,
  })
  const a = fakeRun('a')
  void runs.track(() => a)
  runs.cancel()
  a.end()
  await tick()
  assert.equal(guard.holdQuit(), true)
  await tick()
  assert.equal(quits, 0, 'quit before the taskkill was over')
  a.stopped('left')
  await tick()
  await tick()
  assert.deepEqual(warned, ['left'])
  assert.equal(quits, 1)
})

// ---- fix commit 10 ---------------------------------------------------------------------------------

test('Cancel, then a folder that cannot be made: the run reads as cancelled, not failed', async () => {
  const runs = createRunKeeper(5000)
  const f = folder()
  const result = runs.track(() => assert.fail('started without a folder'), () => f.made)
  runs.cancel()
  f.fail(new Error('EACCES: permission denied'))
  const r = await result
  assert.deepEqual(r, CANCELLED_BEFORE_START)
  assert.equal(r.notStarted, true)
  assert.notEqual(r, CANCELLED_BEFORE_START, 'the shared object was handed out')
  assert.equal(runs.busy(), false)
})

// ---- D-004: a triangulation comparison is kept like a run ----------------------------------------------

/** A stand-in comparison: as fakeRun, with a comparison's result. */
function fakeComparison() {
  const c = fakeRun('comparison')
  c.done = new Promise((resolve) => (c.end = (result = { ok: false, error: 'Cancelled' }) => resolve(result)))
  return c
}

test('during a comparison a run or a check is refused, and a comparison during a run', async () => {
  const runs = createRunKeeper(5000)
  const c = fakeComparison()
  const compared = runs.track(() => c)
  assert.throws(() => runs.refuseNewWork(), { message: ALREADY_RUNNING })
  await assert.rejects(runs.track(() => assert.fail('a run started beside the comparison')), { message: ALREADY_RUNNING })
  c.end({ ok: true, report: {} })
  assert.deepEqual(await compared, { ok: true, report: {} }, "the comparison's own result is given back")

  const a = fakeRun('a')
  void runs.track(() => a)
  await assert.rejects(runs.track(() => assert.fail('a comparison started beside the run')), { message: ALREADY_RUNNING })
})

test("closing the window during a comparison waits for its stop, and shows the stop's warning", async () => {
  const runs = createRunKeeper(5000)
  const c = fakeComparison()
  void runs.track(() => c)
  let quitted = false
  const warned = []
  const guard = createQuitGuard({
    isRunning: () => runs.busy(),
    stop: () => runs.stopForQuit(),
    warn: async (text) => void warned.push(text),
    quit: () => (quitted = true),
  })
  guard.stopThenQuit()
  assert.equal(c.cancels, 1, 'the comparison was not stopped')
  c.end()
  await tick()
  assert.equal(quitted, false, "the app exited before the comparison's taskkill had finished")
  c.stopped('the comparison may still be running')
  await tick()
  await tick()
  assert.deepEqual(warned, ['the comparison may still be running'])
  assert.equal(quitted, true)
})

test('Cancel comparison reaches the comparison and keeps its stop until it has finished', async () => {
  const runs = createRunKeeper(5000)
  const c = fakeComparison()
  const compared = runs.track(() => c)
  runs.cancel()
  runs.cancel() // a second press: the same stop
  assert.equal(c.cancels, 2)
  c.end()
  assert.deepEqual(await compared, { ok: false, error: 'Cancelled' })
  assert.equal(runs.busy(), true, 'the app could exit while the stop was still finishing')
  c.stopped(undefined)
  await tick()
  assert.equal(runs.busy(), false)
})
