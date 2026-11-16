// runPipeline's Cancel and its handling of a pipeline the system stopped (src/main/pipeline.ts), against
// a stand-in "python3" shell script, so the timing and the process group are real but no model runs.
// The stand-in leaves a background process holding the output pipes, as a detection worker does.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { BACKEND_DIR, runPipeline, stopAndWait } = require('../dist/main/main/pipeline.js')

const hasVenv = ['Scripts/python.exe', 'bin/python'].some((p) => fs.existsSync(path.join(BACKEND_DIR, '.venv', p)))
const skip = process.platform === 'win32' ? 'needs a POSIX shell and process groups' : hasVenv ? 'backend/.venv would be run instead of the stand-in' : false

const FAKE = `#!/bin/sh
# the stand-in pipeline; $SCENARIO picks what it does
case "$SCENARIO" in
  fail)     # a real failure, exit 1, while a worker still holds the pipes
    echo "Calibration from the performer failed (only 40 joints)." >&2
    echo "Record the ChArUco board and rerun." >&2
    sleep 6 &
    exit 1;;
  killed)   # killed by the system (out of memory) while a worker still holds the pipes
    echo "Detecting joints in /takes/cam0.mp4 (mediapipe)"
    sleep 6 &
    kill -9 $$;;
  finished) # a good run, exit 0, while a worker still holds the pipes
    echo "Saved skeleton animation to /out/out3d.bvh"
    sleep 6 &
    exit 0;;
  running)  # still detecting
    echo "Detecting joints in /takes/cam0.mp4 (mediapipe)"
    exec sleep 6;;
  workers)  # still detecting, with a worker of its own holding the pipes
    echo "Detecting joints in /takes/cam0.mp4 (mediapipe)"
    sleep 6 &
    wait;;
  stubborn) # ignores SIGTERM, and so does its worker (an ignored signal stays ignored in children)
    trap '' TERM
    echo "Detecting joints in /takes/cam0.mp4 (mediapipe)"
    sleep 2 &
    wait;;
esac
`
const OPTIONS = {
  videos: ['/takes/cam0.mp4', '/takes/cam1.mp4'],
  heightM: 1.7,
  outDir: '/out',
  detector: 'mediapipe',
  smoother: 'savgol',
  fov: 60,
  clapThreshold: 1,
  clapTimes: null,
  jobs: 0,
  recalibrate: false,
  resume: false,
}

let bin
test.before(() => {
  if (skip) return
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mocap-fake-python-'))
  fs.writeFileSync(path.join(bin, 'python3'), FAKE, { mode: 0o755 })
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`
})
test.after(() => {
  if (bin) fs.rmSync(bin, { recursive: true, force: true })
})

/** Runs a scenario, pressing Cancel after `cancelAfterMs` (if given); resolves with the result and the time it took. */
async function scenario(name, cancelAfterMs) {
  process.env.SCENARIO = name
  const started = Date.now()
  const handle = runPipeline(OPTIONS, () => {}, () => {})
  if (cancelAfterMs !== undefined) setTimeout(() => handle.cancel(), cancelAfterMs)
  const result = await handle.done
  return { result, ms: Date.now() - started }
}

test('Cancel after the pipeline has failed keeps the failure and its message, and frees the window (F1, F2)', { skip }, async () => {
  const { result, ms } = await scenario('fail', 500)
  assert.equal(result.cancelled, undefined)
  assert.equal(result.ok, false)
  assert.equal(result.exitCode, 1)
  assert.equal(result.error, 'Calibration from the performer failed (only 40 joints).\nRecord the ChArUco board and rerun.')
  assert.ok(ms < 3000, `Cancel stopped the worker holding the pipes (took ${ms} ms)`)
})

test('a pipeline killed by the system reports the signal and the memory advice without waiting for Cancel (F1)', { skip }, async () => {
  const { result, ms } = await scenario('killed')
  assert.equal(result.cancelled, undefined)
  assert.equal(result.exitCode, null)
  const lines = result.error.split('\n')
  assert.equal(lines[0], 'The pipeline was stopped by signal SIGKILL.')
  assert.match(lines[lines.length - 1], /usually means the computer ran out of memory/)
  assert.ok(ms < 3000, `the leftover worker was stopped (took ${ms} ms)`)
})

test('Cancel after the take has finished keeps the good result (F1)', { skip }, async () => {
  const { result, ms } = await scenario('finished', 500)
  assert.equal(result.cancelled, undefined)
  assert.equal(result.ok, true)
  assert.equal(result.bvhPath, '/out/out3d.bvh')
  assert.ok(ms < 3000, `took ${ms} ms`)
})

test('Cancel while the pipeline is still running is a cancel', { skip }, async () => {
  const { result, ms } = await scenario('running', 500)
  assert.equal(result.cancelled, true)
  assert.equal(result.error, 'Cancelled')
  assert.ok(ms < 3000, `took ${ms} ms`)
})

// ---- fix commit 5 of the PR #133 fixes: the app waits for a run to stop before it exits ----------------

/** Starts a scenario and resolves once its first line is out, so the stop comes while it is running. */
function started(name) {
  process.env.SCENARIO = name
  return new Promise((resolve) => {
    const handle = runPipeline(OPTIONS, (line) => { if (line.startsWith('Detecting')) resolve(handle) }, () => {})
  })
}

test('stopping before the app exits waits until the pipeline and its worker are gone', { skip }, async () => {
  const handle = await started('workers')
  let result = null
  handle.done.then((r) => (result = r))
  const t0 = Date.now()
  await stopAndWait(handle, 5000)
  const ms = Date.now() - t0
  // the run had ended by the time the wait returned: 'close' came, so no process holds the pipes any
  // more, the worker included
  assert.notEqual(result, null, 'the wait returned before the run had ended')
  assert.equal(result.cancelled, true)
  assert.ok(ms < 3000, `the wait ended when the run did, not at the timeout (took ${ms} ms)`)
})

test('stopping before the app exits gives up after the timeout when the run will not stop', { skip }, async () => {
  const handle = await started('stubborn')
  const t0 = Date.now()
  await stopAndWait(handle, 300)
  const ms = Date.now() - t0
  assert.ok(ms >= 290 && ms < 1500, `waited for the timeout only (took ${ms} ms)`)
  await handle.done // the stand-in ends by itself after 2 s
})
