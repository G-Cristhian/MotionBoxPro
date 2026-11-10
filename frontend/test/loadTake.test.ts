// How the results page loads a take: the motion first, then the version's results/ (check round 1:
// race R, finding F6 and flag C).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadTake } from '../src/features/results/loadTake.ts'

const motion = (status: string) => ({ versions: [{ number: 2, status, error: '' }] })

test('results/ is asked only after the motion has answered, so a finished motion never pairs with an older status', async () => {
  const order: string[] = []
  let finishMotion: () => void = () => {}
  const out = loadTake(
    {
      getMotion: () =>
        new Promise<ReturnType<typeof motion>>((resolve) => {
          order.push('motion asked')
          finishMotion = () => {
            order.push('motion answered')
            resolve(motion('done'))
          }
        }),
      getResults: async () => {
        order.push('results asked')
        return { status: 'done' }
      },
    },
    '2',
  )
  await Promise.resolve()
  assert.deepEqual(order, ['motion asked'])
  finishMotion()
  const result = await out
  assert.deepEqual(order, ['motion asked', 'motion answered', 'results asked'])
  assert.deepEqual(result.results, { status: 'done' })
})

test('a failed motion call skips results/ and carries the error', async () => {
  let asked = false
  const result = await loadTake(
    {
      getMotion: async () => {
        throw new Error('down')
      },
      getResults: async () => {
        asked = true
        return {}
      },
    },
    '2',
  )
  assert.equal(asked, false)
  assert.equal((result.motionError as Error).message, 'down')
})

test('a version the motion does not have, or a bad number, does not ask results/', async () => {
  let asked = 0
  const deps = {
    getMotion: async () => motion('done'),
    getResults: async () => {
      asked += 1
      return {}
    },
  }
  await loadTake(deps, '7')
  await loadTake(deps, 'abc')
  assert.equal(asked, 0)
})

test('a failed results/ call is reported beside a good motion', async () => {
  const result = await loadTake(
    {
      getMotion: async () => motion('done'),
      getResults: async () => {
        throw new Error('HTTP 500')
      },
    },
    '2',
  )
  assert.ok(result.motion)
  assert.equal((result.resultsError as Error).message, 'HTTP 500')
})

test('a slow reply is still applied when nothing newer has been (round 2, 2.5)', async () => {
  const { createReplyGate } = await import('../src/features/results/loadTake.ts')
  const gate = createReplyGate()
  const first = gate.issue()
  const second = gate.issue() // the next poll went out before the first answered
  assert.equal(gate.accept(first), true) // nothing newer applied yet: keep it
  assert.equal(gate.accept(second), true)
})

test('a reply older than one already applied is dropped', async () => {
  const { createReplyGate } = await import('../src/features/results/loadTake.ts')
  const gate = createReplyGate()
  const first = gate.issue()
  const second = gate.issue()
  assert.equal(gate.accept(second), true)
  assert.equal(gate.accept(first), false)
})
