// How a run is stopped on Windows (taskkillTree) and how long the app waits for it (stopAndWait), in
// src/main/pipeline.ts. Stand-ins for taskkill and the run, so this runs on every platform.
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readTaskkillErrors, stopAndWait, taskkillFailed, taskkillPath, taskkillTree, WORKERS_MAY_BE_LEFT } = require('../dist/main/main/pipeline.js')

const ENV = { SystemRoot: 'C:\\Windows' }

/**
 * A stand-in spawn: `plan` says, per call, 'start' (runs and exits after `ms`), 'fail' (cannot start:
 * an 'error' event) or 'throw' (spawn itself throws, as Node does for some system errors); a started one
 * exits with `code` after printing `said`. With `closeAfter`, 'exit' comes first and the output and
 * 'close' that many ms later, as a real process's pipes can drain after it has exited.
 */
function fakeSpawn(plan, ms = 50, { code = 0, said = '', closeAfter = 0 } = {}) {
  const calls = []
  const spawn = (command, args) => {
    const kind = plan[calls.length]
    calls.push({ command, args })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    if (kind === 'throw') throw Object.assign(new Error(`spawn ${command} ENOMEM`), { code: 'ENOMEM' })
    if (kind === 'fail') {
      setImmediate(() => {
        child.emit('error', Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' }))
        child.emit('close', -2, null) // Node closes a child that never started too
      })
    } else if (closeAfter) {
      setTimeout(() => child.emit('exit', code, null), ms)
      setTimeout(() => {
        if (said) child.stderr.emit('data', Buffer.from(said))
        child.emit('close', code, null)
      }, ms + closeAfter)
    } else {
      setTimeout(() => {
        if (said) child.stderr.emit('data', Buffer.from(said))
        child.emit('exit', code, null)
        child.emit('close', code, null)
      }, ms)
    }
    return child
  }
  return { spawn, calls }
}

test('taskkill is run by its full path with the whole tree, forced', async () => {
  const { spawn, calls } = fakeSpawn(['start'])
  await taskkillTree(1234, () => assert.fail('the parent alone was killed'), () => {}, spawn, ENV)
  assert.deepEqual(calls, [{ command: 'C:\\Windows\\System32\\taskkill.exe', args: ['/pid', '1234', '/T', '/F'] }])
})

test('the stop is over only when taskkill has exited', async () => {
  const { spawn } = fakeSpawn(['start'], 200)
  const t0 = Date.now()
  await taskkillTree(1, () => {}, () => {}, spawn, ENV)
  const ms = Date.now() - t0
  assert.ok(ms >= 190, `resolved before taskkill exited (${ms} ms)`)
})

test('taskkill not found by its full path is tried from the PATH', async () => {
  const { spawn, calls } = fakeSpawn(['fail', 'start'])
  const lines = []
  let parentKilled = false
  await taskkillTree(7, () => (parentKilled = true), (l) => lines.push(l), spawn, ENV)
  assert.deepEqual(calls.map((c) => c.command), ['C:\\Windows\\System32\\taskkill.exe', 'taskkill'])
  assert.equal(parentKilled, false)
  assert.deepEqual(lines, [])
})

test('when taskkill cannot start at all, the parent is stopped and the log says the workers may be left', async () => {
  const { spawn } = fakeSpawn(['fail', 'fail'])
  const lines = []
  let parentKilled = false
  const left = await taskkillTree(7, () => (parentKilled = true), (l) => lines.push(l), spawn, ENV)
  assert.equal(left, WORKERS_MAY_BE_LEFT, 'the caller was not told the workers may be left')
  assert.equal(parentKilled, true)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^Could not start taskkill to stop the detection workers: spawn taskkill ENOENT\./)
  assert.match(lines[0], /workers may still be running/)
  assert.match(lines[0], /python\.exe shows in Task Manager/)
})

test('taskkill is found without SystemRoot too', () => {
  assert.equal(taskkillPath({ windir: 'D:\\Win' }), 'D:\\Win\\System32\\taskkill.exe')
  assert.equal(taskkillPath({}), 'C:\\Windows\\System32\\taskkill.exe')
})

test('stopping before the app exits waits for the stop command as well as the run', async () => {
  // Windows: the run's 'close' can come at the parent's exit, while taskkill is still ending the workers
  let stopped = false
  const run = {
    done: Promise.resolve({ ok: false, cancelled: true }),
    cancel: () => new Promise((resolve) => setTimeout(() => ((stopped = true), resolve()), 200)),
  }
  await stopAndWait(run, 5000)
  assert.equal(stopped, true, 'the wait ended before the stop command had finished')
})

test('stopping before the app exits still gives up at the timeout when the stop command hangs', async () => {
  const run = { done: Promise.resolve({ ok: false, cancelled: true }), cancel: () => new Promise(() => {}) }
  const t0 = Date.now()
  await stopAndWait(run, 150)
  const ms = Date.now() - t0
  assert.ok(ms >= 140 && ms < 1500, `waited ${ms} ms`)
})

test('a stop command that fails does not end the wait early or throw', async () => {
  let finished = false
  const run = {
    done: new Promise((resolve) => setTimeout(() => ((finished = true), resolve({ ok: false, cancelled: true })), 150)),
    cancel: () => Promise.reject(new Error('no taskkill')),
  }
  await stopAndWait(run, 5000)
  assert.equal(finished, true)
})

// ---- fix commit 7: the person hears when the workers may be left; Quit waits on a Cancel's stop -------

test('a taskkill that ran reports no leftover workers', async () => {
  const { spawn } = fakeSpawn(['start'])
  assert.equal(await taskkillTree(1, () => {}, () => {}, spawn, ENV), undefined)
  const { spawn: spawn2 } = fakeSpawn(['fail', 'start'])
  assert.equal(await taskkillTree(1, () => {}, () => {}, spawn2, ENV), undefined)
})

const DENIED = 'ERROR: The process with PID 7 could not be terminated.\r\nReason: Access is denied.\r\n'
const DENIED_FLAT = 'ERROR: The process with PID 7 could not be terminated. Reason: Access is denied.'

test('a taskkill that ran but failed gets a log line with its exit code and what it printed', async () => {
  const { spawn } = fakeSpawn(['start'], 20, { code: 1, said: DENIED })
  const lines = []
  await taskkillTree(7, () => {}, (l) => lines.push(l), spawn, ENV)
  assert.deepEqual(lines, [`taskkill ended with exit code 1: ${DENIED_FLAT}`])
})

test('taskkill finding no process (the pipeline had just ended) is not reported', async () => {
  for (const opts of [{ code: 128, said: 'ERROR: The process "7" not found.' }, { code: 128 }, { code: 0 }]) {
    const { spawn } = fakeSpawn(['start'], 10, opts)
    const lines = []
    await taskkillTree(7, () => {}, (l) => lines.push(l), spawn, ENV)
    assert.deepEqual(lines, [], `logged for ${JSON.stringify(opts)}`)
  }
})

test('the wait passes on the stop warning', async () => {
  const run = { done: Promise.resolve({ ok: false, cancelled: true }), cancel: async () => WORKERS_MAY_BE_LEFT }
  assert.equal(await stopAndWait(run, 5000), WORKERS_MAY_BE_LEFT)
  const quiet = { done: Promise.resolve({ ok: false, cancelled: true }), cancel: async () => undefined }
  assert.equal(await stopAndWait(quiet, 5000), undefined)
})

test('a stop already under way (a Cancel) is waited on', async () => {
  let finished = false
  const inFlight = new Promise((resolve) => setTimeout(() => ((finished = true), resolve(WORKERS_MAY_BE_LEFT)), 150))
  // the run's own cancel() gives back its stop when it was cancelled already (RunHandle.cancel)
  const run = { done: Promise.resolve({ ok: false, cancelled: true }), cancel: () => inFlight }
  assert.equal(await stopAndWait(run, 5000, [inFlight]), WORKERS_MAY_BE_LEFT)
  assert.equal(finished, true, 'the wait ended before the Cancel\'s stop had finished')
})

test('a Cancel\'s stop is waited on after the run itself has ended', async () => {
  let finished = false
  const inFlight = new Promise((resolve) => setTimeout(() => ((finished = true), resolve(undefined)), 150))
  assert.equal(await stopAndWait(null, 5000, [inFlight]), undefined)
  assert.equal(finished, true)
  const t0 = Date.now()
  await stopAndWait(null, 100, [new Promise(() => {})])
  assert.ok(Date.now() - t0 < 1500, 'a hung Cancel stop held the app past the timeout')
})

// ---- fix commit 8 ----------------------------------------------------------------------------------

test('a taskkill that ran but failed (access denied) warns the person and stops the pipeline itself too', async () => {
  const { spawn } = fakeSpawn(['start'], 20, { code: 1, said: DENIED })
  let parentKilled = false
  const left = await taskkillTree(7, () => (parentKilled = true), () => {}, spawn, ENV)
  assert.equal(left, taskkillFailed(1, DENIED_FLAT))
  assert.match(left, /^The detection workers may still be running: taskkill, the command that stops them, ended with exit code 1 and said: ERROR: .*Access is denied\.\. If python\.exe shows in Task Manager/)
  assert.equal(parentKilled, true, 'the pipeline itself was left running')
})

test('the failed-taskkill warning keeps its words short and says when taskkill was itself stopped', () => {
  assert.equal(taskkillFailed(5, '').startsWith('The detection workers may still be running: taskkill, the command that stops them, ended with exit code 5. If'), true)
  assert.match(taskkillFailed(null, ''), /taskkill, the command that stops them, was stopped before it finished\. If/)
  assert.ok(taskkillFailed(1, 'x'.repeat(2000)).length < 600)
})

test('a parent that cannot be killed (already gone) does not lose the warning', async () => {
  const { spawn } = fakeSpawn(['fail', 'fail'])
  const left = await taskkillTree(7, () => { throw new Error('ESRCH') }, () => {}, spawn, ENV)
  assert.equal(left, WORKERS_MAY_BE_LEFT)
})

test('a taskkill launch that throws at once is tried from the PATH, then warns, never throws', async () => {
  const lines = []
  const { spawn, calls } = fakeSpawn(['throw', 'start'])
  assert.equal(await taskkillTree(7, () => assert.fail('the parent alone was killed'), (l) => lines.push(l), spawn, ENV), undefined)
  assert.equal(calls.length, 2)
  assert.deepEqual(lines, [])

  const { spawn: both } = fakeSpawn(['throw', 'throw'])
  let parentKilled = false
  const left = await taskkillTree(7, () => (parentKilled = true), (l) => lines.push(l), both, ENV)
  assert.equal(left, WORKERS_MAY_BE_LEFT)
  assert.equal(parentKilled, true)
  assert.match(lines[0], /^Could not start taskkill to stop the detection workers: spawn taskkill ENOMEM\./)
})

test("the stop waits for taskkill's 'close', after its output, not its 'exit'", async () => {
  // 'exit' can come before the output has been read: a stop that ended there would miss what taskkill
  // said, and would let the app exit before taskkill is over
  const { spawn } = fakeSpawn(['start'], 20, { code: 1, said: DENIED, closeAfter: 200 })
  const lines = []
  const t0 = Date.now()
  const left = await taskkillTree(7, () => {}, (l) => lines.push(l), spawn, ENV)
  const ms = Date.now() - t0
  assert.ok(ms >= 200, `resolved at taskkill's exit, before its close (${ms} ms)`)
  assert.equal(left, taskkillFailed(1, DENIED_FLAT))
  assert.deepEqual(lines, [`taskkill ended with exit code 1: ${DENIED_FLAT}`])
})

test('the wait covers every unfinished stop as well as the run going now, and gives the first warning', async () => {
  const done = []
  const later = (ms, value, name) => new Promise((resolve) => setTimeout(() => (done.push(name), resolve(value)), ms))
  const run = { done: later(50, { ok: false, cancelled: true }, 'run'), cancel: () => later(100, undefined, 'this stop') }
  const warning = await stopAndWait(run, 5000, [later(200, undefined, 'old stop 1'), later(150, WORKERS_MAY_BE_LEFT, 'old stop 2')])
  assert.deepEqual(done.sort(), ['old stop 1', 'old stop 2', 'run', 'this stop'])
  assert.equal(warning, WORKERS_MAY_BE_LEFT)
})

test('a cancel that throws at once, or an old stop that fails, still lets the wait finish', async () => {
  const run = { done: Promise.resolve({ ok: false }), cancel: () => { throw new Error('no handle') } }
  assert.equal(await stopAndWait(run, 5000, [Promise.reject(new Error('x'))]), undefined)
})

// ---- fix commit 9 ----------------------------------------------------------------------------------

const NO_INSTANCE = 'ERROR: The process with PID 9 (child process of PID 7) could not be terminated.\r\nReason: There is no running instance of the task.\r\n'

test('taskkill errors are read one by one: gone, harmless, or a real failure', () => {
  assert.equal(readTaskkillErrors('ERROR: The process "7" not found.\r\n'), 'gone')
  assert.equal(readTaskkillErrors(NO_INSTANCE), 'harmless')
  assert.equal(readTaskkillErrors(`SUCCESS: The process with PID 8 has been terminated.\r\n${NO_INSTANCE}`), 'harmless')
  assert.equal(readTaskkillErrors(DENIED), 'failed')
  // one real failure among harmless ones is a failure; so is a "not found" beside an access denied
  assert.equal(readTaskkillErrors(NO_INSTANCE + DENIED), 'failed')
  assert.equal(readTaskkillErrors('ERROR: The process "8" not found.\r\n' + DENIED), 'failed')
  // output it cannot read (another language, or nothing): the person is told
  assert.equal(readTaskkillErrors('FEHLER: Der Prozess mit PID 7 konnte nicht beendet werden.\r\nGrund: Zugriff verweigert.'), 'failed')
  assert.equal(readTaskkillErrors(''), 'failed')
})

test('a worker that ended by itself while taskkill worked gets a log line but no warning', async () => {
  const { spawn } = fakeSpawn(['start'], 10, { code: 1, said: NO_INSTANCE })
  const lines = []
  let parentKilled = false
  assert.equal(await taskkillTree(7, () => (parentKilled = true), (l) => lines.push(l), spawn, ENV), undefined)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^taskkill ended with exit code 1: .*no running instance/)
  assert.equal(parentKilled, false)
})

test('an access denied beside a "not found" is still reported', async () => {
  const { spawn } = fakeSpawn(['start'], 10, { code: 1, said: 'ERROR: The process "8" not found.\r\n' + DENIED })
  assert.match(await taskkillTree(7, () => {}, () => {}, spawn, ENV), /^The detection workers may still be running/)
})

test('"not found" with an exit code other than 128 is still nothing to report', async () => {
  const { spawn } = fakeSpawn(['start'], 10, { code: 1, said: 'ERROR: The process "7" not found.\r\n' })
  const lines = []
  assert.equal(await taskkillTree(7, () => assert.fail('the parent was killed for nothing'), (l) => lines.push(l), spawn, ENV), undefined)
  assert.deepEqual(lines, [])
})
