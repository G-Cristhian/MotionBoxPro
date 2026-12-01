// Motion page review, 2026-11-30: on a motion that has not been rendered, Start rendering is the next step, so it is
// the only purple button; the header's Export take turns purple once there is a finished version to export.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { headerExportStyle } from '../src/features/motions/headerExport.ts'

test('an unrendered motion: Export take is plain, so Start rendering is the only purple button', () => {
  assert.equal(headerExportStyle([]), 'btn--ghost')
  assert.equal(headerExportStyle([{ status: 'queued' }]), 'btn--ghost')
  assert.equal(headerExportStyle([{ status: 'running' }]), 'btn--ghost')
  assert.equal(headerExportStyle([{ status: 'failed' }, { status: 'cancelled' }]), 'btn--ghost')
})

test('a motion with a finished version: Export take is purple', () => {
  assert.equal(headerExportStyle([{ status: 'done' }]), 'btn--primary')
  assert.equal(headerExportStyle([{ status: 'failed' }, { status: 'done' }, { status: 'running' }]), 'btn--primary')
})
