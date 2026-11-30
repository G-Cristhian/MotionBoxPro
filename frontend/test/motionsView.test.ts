// The Motions page's status filter, search, sort and "3 of 13 motions" count.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { countText, filterMotions, sortMotions, statusCounts } from '../src/features/motions/motionsView.ts'
import type { Motion } from '../src/types/index.ts'

const motion = (name: string, status: string, createdAt: string, lastEdited: string): Motion => ({
  id: name,
  name,
  projects: [],
  duration: '',
  source: 'ai',
  accent: 'purple',
  pose: 'stand',
  status,
  createdAt,
  lastEdited,
})

const list = [
  motion('Wall run test', 'done', '2026-11-01T00:00:00Z', '2026-11-20T00:00:00Z'),
  motion('Jump and land', 'draft', '2026-11-03T00:00:00Z', '2026-11-04T00:00:00Z'),
  motion('Slice serve – Sam', 'failed', '2026-11-02T00:00:00Z', '2026-11-25T00:00:00Z'),
  motion('jump 10', 'done', '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z'),
  motion('jump 9', 'running', '2026-11-04T00:00:00Z', '2026-11-06T00:00:00Z'),
]
const names = (ms: Motion[]) => ms.map((m) => m.name)

test('sorts by name A–Z, ignoring case and reading numbers as numbers', () => {
  assert.deepEqual(names(sortMotions(list, 'name')), ['jump 9', 'jump 10', 'Jump and land', 'Slice serve – Sam', 'Wall run test'])
})

test('sorts by last updated and date created, newest first', () => {
  assert.equal(sortMotions(list, 'updated')[0].name, 'Slice serve – Sam')
  assert.equal(sortMotions(list, 'created')[0].name, 'jump 10')
})

test('sorts by status in the filter order, then by name', () => {
  assert.deepEqual(names(sortMotions(list, 'status')), ['Jump and land', 'jump 9', 'jump 10', 'Wall run test', 'Slice serve – Sam'])
})

test('a direction turns the order round, ties still going by name A–Z', () => {
  assert.deepEqual(names(sortMotions(list, 'name', 'desc')), ['Wall run test', 'Slice serve – Sam', 'Jump and land', 'jump 10', 'jump 9'])
  assert.equal(sortMotions(list, 'updated', 'asc')[0].name, 'Jump and land')
  assert.equal(sortMotions(list, 'created', 'asc')[0].name, 'Wall run test')
  assert.deepEqual(names(sortMotions(list, 'status', 'desc')), ['Slice serve – Sam', 'jump 10', 'Wall run test', 'jump 9', 'Jump and land'])
})

test('counts the motions of each status, and all of them under ""', () => {
  assert.deepEqual(statusCounts(list), { '': 5, done: 2, draft: 1, failed: 1, running: 1 })
})

test('sorting leaves the given list as it was', () => {
  const before = names(list)
  sortMotions(list, 'name')
  assert.deepEqual(names(list), before)
})

test('filters by status and by name together', () => {
  assert.deepEqual(names(filterMotions(list, 'done', '')), ['Wall run test', 'jump 10'])
  assert.deepEqual(names(filterMotions(list, 'done', '  JUMP ')), ['jump 10'])
  assert.equal(filterMotions(list, '', '').length, list.length)
})

test('counts the shown motions out of all of them only while some are hidden', () => {
  assert.equal(countText(13, 13), '13 motions')
  assert.equal(countText(1, 1), '1 motion')
  assert.equal(countText(3, 13), '3 of 13 motions')
  assert.equal(countText(0, 1), '0 of 1 motion')
})
