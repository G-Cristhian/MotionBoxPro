// runPipeline's Cancel and its handling of a pipeline the system stopped (src/main/pipeline.ts), against
// a stand-in "python3" shell script, so the timing and the process group are real but no model runs.
// The stand-in leaves a background process holding the output pipes, as a detection worker does.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { BACKEND_DIR, runPipeline, stopAndWait, STOP_RESULT_WAIT_MS, taskkillFailed, WORKERS_MAY_BE_LEFT } = require('../dist/main/main/pipeline.js')

const hasVenv = ['Scripts/python.exe', 'bin/python'].some((p) => fs.existsSync(path.join(BACKEND_DIR, '.venv', p)))
const skip = process.platform === 'win32' ? 'needs a POSIX shell and process groups' : hasVenv ? 'backend/.venv would be run instead of the stand-in' : false

const FAKE = `#!/bin/sh
# the stand-in pipeline; $SCENARIO picks what it does
case "$SCENARIO" in
  fail)     # a real failure, exit 1, while a worker still holds the pipes
    echo "/takes/cam1.mp4: no clear clap in the first 10 s." >&2
    echo "--sync takes one clap time per video in seconds." >&2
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
  fs.writeFileSync(path.join(bin, 'python'), FAKE, { mode: 0o755 }) // the name used on Windows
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
  assert.equal(result.error, '/takes/cam1.mp4: no clear clap in the first 10 s.\n--sync takes one clap time per video in seconds.')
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

// ---- fix commit 7: Cancel on Windows, with a stand-in taskkill ------------------------------------------
// The platform is reported as win32 for these, so runPipeline takes its Windows path (no process group,
// taskkill). The full-path taskkill (C:\\Windows\\...) does not exist here, so the one on the PATH is used.

/** Runs `fn` with process.platform reading 'win32', and `taskkill` on the PATH doing `script` (or none). */
async function asWindows(script, fn) {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')
  const killer = path.join(bin, 'taskkill')
  if (script) fs.writeFileSync(killer, script, { mode: 0o755 })
  Object.defineProperty(process, 'platform', { ...real, value: 'win32' })
  try {
    return await fn()
  } finally {
    Object.defineProperty(process, 'platform', real)
    fs.rmSync(killer, { force: true })
  }
}

// ends the pipeline (args: /pid N /T /F) after a pause, so a stop that does not wait for it shows
const SLOW_TASKKILL = '#!/bin/sh\nsleep 0.4\nkill -9 "$2"\nexit 0\n'

test('on Windows, Cancel resolves only once taskkill has exited', { skip }, async () => {
  await asWindows(SLOW_TASKKILL, async () => {
    const handle = await started('running')
    const t0 = Date.now()
    const warning = await handle.cancel()
    const ms = Date.now() - t0
    assert.ok(ms >= 350, `Cancel resolved before taskkill had exited (${ms} ms)`)
    assert.equal(warning, undefined)
    const result = await handle.done
    assert.equal(result.cancelled, true)
    assert.equal(result.stopWarning, undefined)
  })
})

test('on Windows, when taskkill cannot start, the run is still stopped and the result says the workers may be left', { skip }, async () => {
  await asWindows(null, async () => {
    const lines = []
    process.env.SCENARIO = 'running'
    const handle = await new Promise((resolve) => {
      const h = runPipeline(OPTIONS, (line) => { lines.push(line); if (line.startsWith('Detecting')) resolve(h) }, () => {})
    })
    const t0 = Date.now()
    assert.equal(await handle.cancel(), WORKERS_MAY_BE_LEFT)
    const result = await handle.done
    assert.ok(Date.now() - t0 < 3000, 'the pipeline itself was not stopped')
    assert.equal(result.cancelled, true)
    assert.equal(result.stopWarning, WORKERS_MAY_BE_LEFT)
    assert.ok(lines.some((l) => l.startsWith('Could not start taskkill')), 'the log has no line with the system error')
  })
})

// ---- fix commit 8 ----------------------------------------------------------------------------------

test('on Windows, a second Cancel (or a Quit after a Cancel) runs no second taskkill', { skip }, async () => {
  const count = path.join(bin, 'taskkill-calls')
  fs.rmSync(count, { force: true })
  await asWindows(`#!/bin/sh\necho x >> "${count}"\nsleep 0.3\nkill -9 "$2"\nexit 0\n`, async () => {
    const handle = await started('running')
    const first = handle.cancel()
    assert.equal(handle.cancel(), first, 'a second Cancel started a second stop')
    await stopAndWait(handle, 5000)
    await handle.done
  })
  assert.equal(fs.readFileSync(count, 'utf8').trim().split('\n').length, 1)
})

test('on Windows, when taskkill is refused, the pipeline itself is still stopped and the result says the workers may be left', { skip }, async () => {
  const said = 'ERROR: The process with PID 7 could not be terminated. Reason: Access is denied.'
  await asWindows(`#!/bin/sh\necho "${said}" >&2\nexit 1\n`, async () => {
    const lines = []
    process.env.SCENARIO = 'running'
    const handle = await new Promise((resolve) => {
      const h = runPipeline(OPTIONS, (line) => { lines.push(line); if (line.startsWith('Detecting')) resolve(h) }, () => {})
    })
    const t0 = Date.now()
    assert.equal(await handle.cancel(), taskkillFailed(1, said))
    const result = await handle.done
    assert.ok(Date.now() - t0 < 3000, 'the pipeline itself was not stopped')
    assert.equal(result.cancelled, true)
    assert.equal(result.stopWarning, taskkillFailed(1, said))
    assert.ok(lines.includes(`taskkill ended with exit code 1: ${said}`), 'the log has no line with what taskkill said')
  })
})

// ---- fix commit 9 ----------------------------------------------------------------------------------

test('on Windows, taskkill that ends the pipeline and then is refused on a worker still warns the run', { skip }, async () => {
  // as taskkill /T /F does: the parent goes first, the error for a worker comes when taskkill exits
  const said = 'ERROR: The process with PID 9 (child process of PID 7) could not be terminated. Reason: Access is denied.'
  await asWindows(`#!/bin/sh\nkill -9 "$2"\nsleep 0.4\necho "${said}" >&2\nexit 1\n`, async () => {
    const lines = []
    process.env.SCENARIO = 'running'
    const handle = await new Promise((resolve) => {
      const h = runPipeline(OPTIONS, (line) => { lines.push(line); if (line.startsWith('Detecting')) resolve(h) }, () => {})
    })
    void handle.cancel()
    const result = await handle.done
    assert.equal(result.cancelled, true)
    assert.equal(result.stopWarning, taskkillFailed(1, said), 'the result went out before taskkill reported')
    // the log line came before the result, while the window still listens
    assert.ok(lines.includes(`taskkill ended with exit code 1: ${said}`))
  })
})

test('on Windows, a taskkill that never exits holds the result back only for a while', { skip }, async () => {
  await asWindows('#!/bin/sh\nkill -9 "$2"\nexec sleep 20\n', async () => {
    const handle = await started('running')
    void handle.cancel()
    const t0 = Date.now()
    const result = await handle.done
    const ms = Date.now() - t0
    assert.equal(result.cancelled, true)
    assert.ok(ms >= STOP_RESULT_WAIT_MS - 200 && ms < STOP_RESULT_WAIT_MS + 2000, `waited ${ms} ms`)
  })
})
