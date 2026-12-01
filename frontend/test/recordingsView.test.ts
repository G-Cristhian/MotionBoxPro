// The Recordings page's placement filter, search, sort and "3 of 13 recordings" count.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  filterRecordings,
  placementCounts,
  recordingCountText,
  sortRecordings,
} from '../src/features/library/recordingsView.ts'
import type { Recording } from '../src/types/index.ts'

const recording = (name: string, inMotion: boolean, createdAt: string, durationS: number | null, sizeBytes: number | null): Recording => ({
  id: name,
  name,
  motions: inMotion ? [{ id: 'm1', name: 'Warm-up' }] : [],
  duration: '',
  camera: 'Upload',
  origin: 'upload',
  createdAt,
  durationS,
  sizeBytes,
})

const list = [
  recording('Side 2', true, '2026-11-02T10:00:00Z', 12, 300),
  recording('front', false, '2026-11-03T10:00:00Z', 30, 100),
  recording('Side 10', true, '2026-11-01T10:00:00Z', null, null),
]

const names = (rs: Recording[]) => rs.map((r) => r.name)

test('name sorts A to Z, numbers in order, any case', () => {
  assert.deepEqual(names(sortRecordings(list, 'name')), ['front', 'Side 2', 'Side 10'])
  assert.deepEqual(names(sortRecordings(list, 'name', 'desc')), ['Side 10', 'Side 2', 'front'])
})

test('date, length and size start largest or newest first; unknowns count as 0', () => {
  assert.deepEqual(names(sortRecordings(list, 'created')), ['front', 'Side 2', 'Side 10'])
  assert.deepEqual(names(sortRecordings(list, 'duration')), ['front', 'Side 2', 'Side 10'])
  assert.deepEqual(names(sortRecordings(list, 'size')), ['Side 2', 'front', 'Side 10'])
  assert.deepEqual(names(sortRecordings(list, 'size', 'asc')), ['Side 10', 'front', 'Side 2'])
})

test('the placement filter and the search work together', () => {
  assert.deepEqual(names(filterRecordings(list, 'in', '')), ['Side 2', 'Side 10'])
  assert.deepEqual(names(filterRecordings(list, 'out', '')), ['front'])
  assert.deepEqual(names(filterRecordings(list, '', 'SIDE 1')), ['Side 10'])
  assert.deepEqual(names(filterRecordings(list, 'out', 'side')), [])
})

test('counts per placement and the count line', () => {
  assert.deepEqual(placementCounts(list), { '': 3, in: 2, out: 1 })
  assert.equal(recordingCountText(3, 3), '3 recordings')
  assert.equal(recordingCountText(1, 3), '1 of 3 recordings')
  assert.equal(recordingCountText(1, 1, ['video', 'videos']), '1 video')
})
