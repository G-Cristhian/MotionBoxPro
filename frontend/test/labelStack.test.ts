// The camera labels in the 3D view covered each other when two cameras stood close (style fix 2026-11-30).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stackLabels } from '../src/features/results/labelStack.ts'
import type { LabelBox } from '../src/features/results/labelStack.ts'

const box = (left: number, top: number, width = 160, height = 50): LabelBox => ({ left, top, width, height })
const bottom = (b: LabelBox, up: number) => b.top - up + b.height
const top = (b: LabelBox, up: number) => b.top - up

test('two camera labels that overlap end up one above the other, with a gap, in the same order', () => {
  // the Arm raise motion: camera 2's label sat just under camera 1's and covered it
  const boxes = [box(497, 248, 158, 66), box(444, 303, 158, 66)]
  const up = stackLabels(boxes, 4)
  // the lower label stays; the upper one moves up until it ends 4 px above it
  assert.equal(up[1], 0)
  assert.equal(bottom(boxes[0], up[0]), top(boxes[1], up[1]) - 4)
})

test('labels that do not touch stay where they are', () => {
  assert.deepEqual(stackLabels([box(0, 100), box(400, 100), box(0, 300)]), [0, 0, 0])
})

test('a third label clears both labels already stacked', () => {
  const boxes = [box(100, 300), box(110, 290), box(120, 280)]
  const up = stackLabels(boxes, 4)
  const placed = boxes.map((b, i) => ({ ...b, top: top(b, up[i]) }))
  for (let i = 0; i < placed.length; i += 1) {
    for (let j = i + 1; j < placed.length; j += 1) {
      const [a, b] = [placed[i], placed[j]]
      const apart = a.top >= b.top + b.height + 4 || b.top >= a.top + a.height + 4
      assert.ok(apart, `labels ${i + 1} and ${j + 1} still overlap`)
    }
  }
})

test('labels move up, away from their cameras, while there is room above', () => {
  for (const up of stackLabels([box(0, 100), box(0, 110), box(0, 500), box(5, 495)], 4, 0)) assert.ok(up >= 0)
})

test('a label with no room above goes just under the label it meets instead of leaving the view', () => {
  const boxes = [box(0, 10), box(0, 30)]
  const up = stackLabels(boxes, 4, 0)
  assert.ok(top(boxes[0], up[0]) >= 0)
  const [a, b] = [top(boxes[0], up[0]), top(boxes[1], up[1])]
  assert.ok(a >= b + 50 + 4 || b >= a + 50 + 4)
})
