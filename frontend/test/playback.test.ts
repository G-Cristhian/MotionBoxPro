// The playback clock and its keys (SPEC done checks 1 and 9; keys from SPEC "Decided", 10 November 2026).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPlayback, frameAt } from '../src/features/results/playback.ts'
import { playbackKey } from '../src/features/results/playbackKeys.ts'

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`)

// a 10-second take at 30 fps: frames 0 to 300
const take = () => createPlayback({ frames: 301, fps: 30 })

test('frameAt maps 0 s to frame 0 and the end to the last frame, never out of range', () => {
  assert.equal(frameAt(0, 30, 301), 0)
  assert.equal(frameAt(10, 30, 301), 300)
  assert.equal(frameAt(-1, 30, 301), 0)
  assert.equal(frameAt(99, 30, 301), 300)
  assert.equal(frameAt(1 / 30, 30, 301), 1)
  assert.equal(frameAt(0.49 / 30, 30, 301), 0)
  assert.equal(frameAt(0, 30, 0), 0)
})

test('the clock only moves while playing, and loops at the end like the desktop preview', () => {
  const p = take()
  p.advance(1)
  close(p.get().time, 0)
  p.toggle()
  assert.equal(p.get().playing, true)
  p.advance(2.5)
  close(p.get().time, 2.5)
  p.advance(8)
  close(p.get().time, 0.5)
})

test('jumps are clamped to the take', () => {
  const p = take()
  p.jump(-10)
  close(p.get().time, 0)
  p.jump(4)
  close(p.get().time, 4)
  p.jump(10)
  close(p.get().time, 10)
})

test('a frame step lands on the next or previous frame and pauses', () => {
  const p = take()
  p.toggle()
  p.step(1)
  assert.equal(p.get().playing, false)
  close(p.get().time, 1 / 30)
  p.seek(0.5 + 0.2 / 30) // between frames 15 and 16, shown as 15
  p.step(1)
  close(p.get().time, 16 / 30)
  p.step(-1)
  close(p.get().time, 15 / 30)
  p.seek(0)
  p.step(-1)
  close(p.get().time, 0)
  p.seek(10)
  p.step(1)
  close(p.get().time, 10)
})

test('scrubbing the time bar pauses and goes to that time, as the desktop slider does', () => {
  const p = take()
  p.play()
  p.scrub(4.2)
  assert.equal(p.get().playing, false)
  close(p.get().time, 4.2)
  p.scrub(99)
  close(p.get().time, 10)
})

test('listeners hear every change and can stop listening', () => {
  const p = take()
  const heard: number[] = []
  const stop = p.subscribe((s) => heard.push(s.time))
  p.seek(2)
  p.jump(1)
  stop()
  p.seek(5)
  assert.deepEqual(heard, [2, 3])
})

test('a take of one frame or none does not move or divide by zero', () => {
  const p = createPlayback({ frames: 1, fps: 30 })
  p.toggle()
  p.advance(1)
  close(p.get().time, 0)
  p.step(1)
  close(p.get().time, 0)
})

// keys: K or Space play and pause; J and L jump 10 s; Comma and Period step a frame; arrows on the time bar jump 5 s
const key = (
  k: string,
  mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean }> = {},
) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  ...mods,
})

test('K and Space toggle playback, J and L jump 10 s, Comma and Period step one frame', () => {
  assert.deepEqual(playbackKey(key('k'), 'other'), { kind: 'toggle' })
  assert.deepEqual(playbackKey(key('K', { shiftKey: true }), 'other'), { kind: 'toggle' })
  assert.deepEqual(playbackKey(key(' '), 'other'), { kind: 'toggle' })
  assert.deepEqual(playbackKey(key(' '), 'range'), { kind: 'toggle' })
  assert.deepEqual(playbackKey(key('j'), 'other'), { kind: 'jump', seconds: -10 })
  assert.deepEqual(playbackKey(key('l'), 'range'), { kind: 'jump', seconds: 10 })
  assert.deepEqual(playbackKey(key(','), 'other'), { kind: 'step', frames: -1 })
  assert.deepEqual(playbackKey(key('.'), 'range'), { kind: 'step', frames: 1 })
})

test('Space on a button is left to the button, so it is not pressed twice', () => {
  assert.equal(playbackKey(key(' '), 'button'), null)
  assert.deepEqual(playbackKey(key('k'), 'button'), { kind: 'toggle' })
})

test('arrows jump 5 s on the time bar and do nothing elsewhere', () => {
  assert.deepEqual(playbackKey(key('ArrowLeft'), 'range'), { kind: 'jump', seconds: -5 })
  assert.deepEqual(playbackKey(key('ArrowRight'), 'range'), { kind: 'jump', seconds: 5 })
  assert.deepEqual(playbackKey(key('ArrowDown'), 'range'), { kind: 'jump', seconds: -5 })
  assert.deepEqual(playbackKey(key('ArrowUp'), 'range'), { kind: 'jump', seconds: 5 })
  assert.equal(playbackKey(key('ArrowLeft'), 'other'), null)
  assert.equal(playbackKey(key('ArrowRight'), 'button'), null)
})

test('keys with Ctrl, Cmd or Alt are left to the browser and the system', () => {
  assert.equal(playbackKey(key('k', { ctrlKey: true }), 'other'), null)
  assert.equal(playbackKey(key('l', { metaKey: true }), 'other'), null)
  assert.equal(playbackKey(key('ArrowLeft', { altKey: true }), 'range'), null)
  assert.equal(playbackKey(key('x'), 'other'), null)
  // Shift+Comma is "<" (slower on YouTube), not a frame step
  assert.equal(playbackKey(key('<', { shiftKey: true }), 'other'), null)
})

test('holding K or Space toggles once, not on every repeat; holding J, L or the arrows keeps jumping (round 2, 2.7)', () => {
  // swallowed, not passed on: an unhandled Space would scroll the page
  assert.deepEqual(playbackKey(key('k', { repeat: true }), 'other'), { kind: 'swallow' })
  assert.deepEqual(playbackKey(key(' ', { repeat: true }), 'range'), { kind: 'swallow' })
  assert.equal(playbackKey(key(' ', { repeat: true }), 'button'), null)
  assert.deepEqual(playbackKey(key('l', { repeat: true }), 'other'), { kind: 'jump', seconds: 10 })
  assert.deepEqual(playbackKey(key('.', { repeat: true }), 'other'), { kind: 'step', frames: 1 })
})
