// How a run is stopped on Windows (taskkillTree) and how long the app waits for it (stopAndWait), in
// src/main/pipeline.ts. Stand-ins for taskkill and the run, so this runs on every platform.
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { stopAndWait, taskkillPath, taskkillTree } = require('../dist/main/main/pipeline.js')

const ENV = { SystemRoot: 'C:\\Windows' }

/** A stand-in spawn: `plan` says, per call, 'start' (runs and exits after `ms`) or 'fail' (cannot start). */
function fakeSpawn(plan, ms = 50) {
  const calls = []
  const spawn = (command, args) => {
    const kind = plan[calls.length]
    calls.push({ command, args })
    const child = new EventEmitter()
    if (kind === 'fail') setImmediate(() => child.emit('error', Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' })))
    else setTimeout(() => child.emit('exit', 0, null), ms)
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
  await taskkillTree(7, () => (parentKilled = true), (l) => lines.push(l), spawn, ENV)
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
