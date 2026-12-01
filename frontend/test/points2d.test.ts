// The per-camera 2D view (desktop port SPEC done check 13): points classed by how sure the model was, missing
// joints listed, and each camera's video put at the right moment from its clap.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  checkPoints2dFile, containFit, jointLabel, nearestPoint, pointClass, pointsAt, pointText, videoTime,
} from '../src/features/results/points2d.ts'
import type { CameraPoints, Points2dFile } from '../src/features/results/points2d.ts'

const cam = (id: string, clap: number): CameraPoints => ({
  id, width: 1080, height: 1920, fps: 120, clap_time_s: clap,
  detected: [[[100, 200], [null, null], [300, 400]], [[110, 210], [150, 250], [310, 410]]],
  confidence: [[0.95, null, 0.3], [0.6, 0.9, 0.8]],
  reprojected: [[[103, 204], [null, null], [null, null]], [[110, 210], [150, 250], [310, 410]]],
})
const file: Points2dFile = {
  format: 1, fps: 30, times: [0.2, 0.2333], joints: ['LEFT_WRIST', 'RIGHT_WRIST', 'NOSE'], min_confidence: 0.5,
  cameras: [cam('IMG_5624', 4.736), cam('IMG_3511', 1.49)],
}

test('each camera plays at the right moment of its own video, from its clap', () => {
  // the real take of 2026-11-28: claps at 4.736 s and 1.490 s; the shared clock starts 0.2 s after the clap
  assert.equal(videoTime(file, file.cameras[0], 0).toFixed(3), '4.936')
  assert.equal(videoTime(file, file.cameras[1], 10).toFixed(3), '11.690')
})

test('points are classed by how sure the model was, at the pipeline cut and at 0.8', () => {
  assert.equal(pointClass(0.95, 0.5), 'sure')
  assert.equal(pointClass(0.8, 0.5), 'sure')
  assert.equal(pointClass(0.6, 0.5), 'used')
  assert.equal(pointClass(0.5, 0.5), 'used')
  assert.equal(pointClass(0.3, 0.5), 'unsure')
})

test('a joint the model placed nowhere is listed as missing, not drawn', () => {
  const { points, missing } = pointsAt(file, file.cameras[0], 0)
  assert.deepEqual(missing, ['RIGHT_WRIST'])
  assert.deepEqual(points.map((p) => [p.joint, p.cls]), [['LEFT_WRIST', 'sure'], ['NOSE', 'unsure']])
  assert.equal(points[0].gap, 5)
  assert.equal(points[1].gap, null)
})

test('a point reads out in words, so colour is never the only signal', () => {
  const { points } = pointsAt(file, file.cameras[0], 0)
  assert.equal(pointText(points[0]), 'Left wrist: 95% sure, the 3D joint lands 5 px away')
  assert.equal(pointText(points[1]), 'Nose: 30% sure, too unsure to be used, no 3D position')
  assert.equal(jointLabel('RIGHT_ANKLE'), 'Right ankle')
})

test('a portrait video sits centred in a landscape box, and points scale with it', () => {
  const fit = containFit(1080, 1920, 400, 300)
  assert.equal(fit.scale, 300 / 1920)
  assert.equal(fit.dy, 0)
  assert.ok(Math.abs(fit.dx - (400 - 1080 * fit.scale) / 2) < 1e-9)
})

test('the point under the pointer is the nearest within reach', () => {
  const { points } = pointsAt(file, file.cameras[0], 1)
  assert.equal(nearestPoint(points, 152, 252, 10)?.joint, 'RIGHT_WRIST')
  assert.equal(nearestPoint(points, 600, 600, 10), null)
})

test('a file for another skeleton, or of another layout, is refused with words', () => {
  assert.equal(checkPoints2dFile(file, 2), null)
  assert.equal(checkPoints2dFile(file, 3), 'the camera points cover 2 frames but the skeleton has 3')
  assert.equal(checkPoints2dFile({ format: 2 }, 2), 'the camera points file has an unknown layout')
})

// ---- scan of the 2D view, 2026-11-28: F2 and flag A (syncAction) ----
import { syncAction } from '../src/features/results/points2d.ts'

const base = { playing: true, seeking: false, current: 10, target: 10, fps: 120, seekDelay: 0, rate: 1 }

test('no new jump while one is under way, so a slow video settles (F2)', () => {
  assert.deepEqual(syncAction({ ...base, seeking: true, target: 12 }), { kind: 'none' })
})

test('a playing video far off jumps ahead by its last jump time, to land where the player will be (F2)', () => {
  assert.deepEqual(syncAction({ ...base, target: 12, seekDelay: 0.3 }), { kind: 'seek', time: 12.3 })
})

test('a playing video a little behind catches up by playing faster, not left 0.15 s off (flag A)', () => {
  const a = syncAction({ ...base, target: 10.1 })
  assert.equal(a.kind, 'rate')
  assert.ok(a.kind === 'rate' && a.rate > 1 && a.rate <= 2)
  const ahead = syncAction({ ...base, target: 9.9 })
  assert.ok(ahead.kind === 'rate' && ahead.rate < 1 && ahead.rate >= 0.5)
})

test('within half a frame it plays at normal speed, and says nothing when already there', () => {
  assert.deepEqual(syncAction({ ...base, target: 10.003, rate: 1.4 }), { kind: 'rate', rate: 1 })
  assert.deepEqual(syncAction({ ...base, target: 10.003, rate: 1 }), { kind: 'none' })
})

test('a paused video goes to the exact moment (F1 uses this once the video has loaded)', () => {
  assert.deepEqual(syncAction({ ...base, playing: false, current: 0, target: 4.746 }), { kind: 'seek', time: 4.746 })
  assert.deepEqual(syncAction({ ...base, playing: false, current: 4.746, target: 4.748 }), { kind: 'none' })
})

test('a video whose jumps take 2.5 s still lands ahead and settles (fix check: the lead was capped at 1 s)', () => {
  // a model video: a jump to T takes `delay` s, during which the player moves on
  const delay = 2.5
  let video = 0
  let player = 10
  let jumps = 0
  for (let step = 0; step < 40; step++) {
    const a = syncAction({ ...base, current: video, target: player, seekDelay: jumps ? delay : 0 })
    if (a.kind === 'seek') {
      jumps++
      player += delay
      video = a.time
    } else {
      player += 0.5
      video += 0.5 * (a.kind === 'rate' ? a.rate : 1)
    }
  }
  assert.ok(jumps <= 3, `${jumps} jumps`)
  assert.ok(Math.abs(player - video) < 1, `ended ${(player - video).toFixed(2)} s off`)
})

// ---- Big view scan, 2026-11-30, item 1: jumping to the same moment twice left the videos behind ----
// Reported as: "Jump to worst moment", play a few seconds, pause, "Jump to worst moment" again: the points were
// drawn for the worst moment while every camera's video stayed seconds later.
import { seekToSend } from '../src/features/results/points2d.ts'

/** One camera's video driven through the same steps as CameraTiles' draw(), at 30 fps, clap 1.5 s. */
function videoThrough(steps: { playing: boolean; player: number; videoMovedTo?: number }[]) {
  let current = 0
  let lastSeek: number | null = null
  for (const step of steps) {
    if (step.videoMovedTo !== undefined) current = step.videoMovedTo
    const action = syncAction({
      playing: step.playing, seeking: false, current, target: step.player + 1.5, fps: 30, seekDelay: 0, rate: 1,
    })
    const seek = seekToSend(action, { playing: step.playing, lastSeek, end: 100 })
    lastSeek = seek.lastSeek
    if (seek.send !== null) current = seek.send
  }
  return current
}

test('jumping back to the same moment after playing puts every camera video back on that moment', () => {
  const at = videoThrough([
    { playing: false, player: 0 }, // jump to the worst moment (0 s): the video goes to 1.5 s
    { playing: true, player: 0.1 }, // play: in step, so no jump, the video just runs
    { playing: true, player: 5.1, videoMovedTo: 6.6 },
    { playing: false, player: 5.1 }, // pause
    { playing: false, player: 0 }, // the same jump again
  ])
  assert.equal(at, 1.5)
})

test('a paused video is still not sent again to the moment it was just sent to', () => {
  // the browser reports a time a little off the one asked for: no second jump, no endless re-seeking
  let lastSeek: number | null = null
  const action = { kind: 'seek', time: 2.5 } as const
  const first = seekToSend(action, { playing: false, lastSeek, end: 100 })
  lastSeek = first.lastSeek
  assert.equal(first.send, 2.5)
  assert.equal(seekToSend(action, { playing: false, lastSeek, end: 100 }).send, null)
  assert.equal(seekToSend({ kind: 'seek', time: 99.99 }, { playing: false, lastSeek: null, end: 99.95 }).send, null)
})
