import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shortcutGroups } from '../src/components/layout/shortcuts.ts'

// Gianni, 2026-11-29: the help button showed one shortcut, for the Streaming page, on every page.

test('on a page with no shortcuts of its own, no group claims to be this page', () => {
  const groups = shortcutGroups('/projects')
  assert.equal(groups.some((g) => g.here), false)
  assert.deepEqual(groups.map((g) => g.id), ['streaming', 'player', 'chart', 'everywhere'])
})

test('on the Streaming page its group comes first and is marked as this page', () => {
  const [first] = shortcutGroups('/streaming')
  assert.equal(first.id, 'streaming')
  assert.equal(first.here, true)
})

test('a motion page and its results page put the take player first', () => {
  for (const path of ['/motions/9b5b48da', '/motions/9b5b48da/versions/2/results']) {
    const [first] = shortcutGroups(path)
    assert.equal(first.id, 'player', path)
    assert.equal(first.here, true)
  }
  // the motions list has no player
  assert.equal(shortcutGroups('/motions')[0].here, false)
})

test('the playground puts the take player first: it plays takes with the same keys', () => {
  const [first] = shortcutGroups('/playground')
  assert.equal(first.id, 'player')
  assert.equal(first.here, true)
  assert.match(first.when ?? '', /Playground/)
})

test('the list names every key the handlers use', () => {
  const keys = shortcutGroups('/').flatMap((g) => g.shortcuts.map((s) => s.keys)).join(' ')
  for (const k of ['R', 'K', 'Space', 'J', 'L', ',', '.', 'Escape']) assert.ok(keys.includes(k), k)
})

test('the joint quality chart keys are listed (scan 3, A-F4)', () => {
  const chart = shortcutGroups('/motions/x').find((g) => g.id === 'chart')
  const keys = chart?.shortcuts.map((s) => s.keys).join(' ') ?? ''
  for (const k of ['Left', 'Up', 'Page Up', 'Home', 'End', 'Enter']) assert.ok(keys.includes(k), k)
})
