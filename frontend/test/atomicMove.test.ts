// Exercise the client and dialog with the existing Node test runner and TypeScript compiler.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

function load(path: string, dependencies: Record<string, unknown>) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  })
  const exports: Record<string, any> = {}
  runInNewContext(outputText, {
    exports, Error, TypeError,
    require: (name: string) => {
      assert.ok(name in dependencies, `Unexpected import: ${name}`)
      return dependencies[name]
    },
  })
  return exports
}

class ApiError extends Error {
  status: number | undefined
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

function client(djangoJson: (...args: any[]) => Promise<unknown>) {
  return load('../src/lib/motions.ts', { '@/lib/django': { ApiError, DJANGO_URL: '', djangoJson } })
}

test('the client sends one batch request and returns the destination', async () => {
  const requests: any[] = []
  const destination = { uuid: 'destination', recordings: [] }
  const api = client(async (...args) => { requests.push(args); return destination })
  const items = [{ recording: 'front', source: 'source-one' }, { recording: 'back', source: 'source-two' },
    { recording: 'loose', source: null }]
  assert.equal(await api.moveMotionRecordings('destination', items), destination)
  assert.equal(requests.length, 1)
  assert.equal(requests[0][0], '/api/v1/motions/destination/recordings/move/')
  assert.equal(requests[0][1].method, 'POST')
  assert.deepEqual(JSON.parse(requests[0][1].body), { items })
})

test('the client preserves the server reason for the dialog', async () => {
  const reason = new ApiError('Source motion "Original": This motion already has versions, so its recordings are locked.', 400)
  const api = client(async () => { throw reason })
  await assert.rejects(api.moveMotionRecordings('destination', []), (error) => error === reason)
})

test('a lost response says the result could not be confirmed', async () => {
  const api = client(async () => { throw new ApiError('Something went wrong. Try again.') })
  await assert.rejects(api.moveMotionRecordings('destination', []), {
    message: 'Could not confirm the move. Refresh to check where the recordings are, then try again.',
  })
})

test('a network failure while fetching the CSRF cookie also gives a readable message', async () => {
  const api = client(async () => { throw new TypeError('Failed to fetch') })
  await assert.rejects(api.moveMotionRecordings('destination', []), {
    message: 'Could not confirm the move. Refresh to check where the recordings are, then try again.',
  })
})

function dialog(adding: any[], failure?: Error) {
  const calls: any[] = []
  const states: any[] = []
  let hook = 0
  const motion = (id: string) => ({ id, name: id, status: 'draft' })
  const jsx = (type: unknown, props: unknown) => ({ type, props })
  const modules = {
    'react/jsx-runtime': { jsx, jsxs: jsx },
    react: { useState: (initial: unknown) => {
      const index = hook++
      states[index] = index === 0 ? 'destination' : initial
      return [states[index], (value: unknown) => { states[index] = value }]
    } },
    '@/app/StudioProvider': { useStudio: () => ({
      motions: ['source-one', 'source-two', 'destination'].map(motion),
      refreshMotions: async () => { calls.push(['refresh']) },
    }) },
    '@/lib/motions': {
      moveMotionRecordings: async (...args: any[]) => {
        calls.push(['move', ...JSON.parse(JSON.stringify(args))])
        if (failure) throw failure
      },
      setMotionRecordings: async (...args: any[]) => { calls.push(['set', ...JSON.parse(JSON.stringify(args))]) },
    },
    './Icons': {}, './Modal': {}, './NewMotionDialog': {},
  }
  const { AddToMotionDialog } = load('../src/components/ui/AddToMotionDialog.tsx', modules)
  const element = AddToMotionDialog({
    adding, all: adding,
    onDone: () => { calls.push(['done']) },
    onClose: () => { calls.push(['close']) },
  })
  return { calls, states, submit: () => element.props.children.props.onSubmit({ preventDefault() {} }) }
}

const recording = (id: string, source: string | null) => ({ id, name: id, motions: source ? [{ id: source, name: source }] : [] })

test('Move submits every selected recording once, including loose and destination recordings', async () => {
  const view = dialog([recording('front', 'source-one'), recording('back', 'source-two'),
    recording('loose', null), recording('existing', 'destination')])
  await view.submit()
  assert.deepEqual(view.calls, [
    ['move', 'destination', [{ recording: 'front', source: 'source-one' }, { recording: 'back', source: 'source-two' },
      { recording: 'loose', source: null }, { recording: 'existing', source: null }]],
    ['refresh'], ['done'], ['close'],
  ])
})

test('a failed Move shows the reason, refreshes and keeps the dialog open without a second save', async () => {
  const reason = 'Destination motion "Destination": A motion can use at most four cameras.'
  const view = dialog([recording('front', 'source-one'), recording('loose', null)], new Error(reason))
  await view.submit()
  assert.deepEqual(view.calls.map((call) => call[0]), ['move', 'refresh', 'done'])
  assert.ok(view.states.includes(reason))
  assert.equal(view.states[3], false) // saving is cleared so the dialog can be used again
})

test('plain Add retains the existing set-recordings call', async () => {
  const view = dialog([recording('loose', null), recording('existing', 'destination')])
  await view.submit()
  assert.deepEqual(view.calls, [['set', 'destination', ['existing', 'loose']], ['refresh'], ['done'], ['close']])
})
