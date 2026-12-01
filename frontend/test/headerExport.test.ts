// Motion page review, 2026-11-30: when the version on screen has nothing to export (no version yet, or it is waiting,
// running, failed or cancelled), Start rendering is the next step, so it is the only purple button; the header's
// Export take turns purple when the version on screen is finished.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { headerExportStyle } from '../src/features/motions/headerExport.ts'

test('an unrendered motion: Export take is plain, so Start rendering is the only purple button', () => {
  assert.equal(headerExportStyle(null), 'btn--ghost')
  assert.equal(headerExportStyle(undefined), 'btn--ghost')
  assert.equal(headerExportStyle({ status: 'queued' }), 'btn--ghost')
  assert.equal(headerExportStyle({ status: 'running' }), 'btn--ghost')
})

test('the newest version failed or was cancelled after an older one finished: Export take is plain while it is shown', () => {
  assert.equal(headerExportStyle({ status: 'failed' }), 'btn--ghost')
  assert.equal(headerExportStyle({ status: 'cancelled' }), 'btn--ghost')
})

test('the version on screen is finished: Export take is purple', () => {
  assert.equal(headerExportStyle({ status: 'done' }), 'btn--primary')
})
