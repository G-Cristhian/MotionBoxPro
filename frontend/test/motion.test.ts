// The skeleton parser the results view plays (features/viewer/motion.ts): every frame must hold the
// pose the .bvh file gives for it, the last one included (check round 1, finding F1).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { motionFromBvh } from '../src/features/viewer/motion.ts'

// a root that moves 10 cm along x each frame, with one child 50 cm above it
const BVH = `HIERARCHY
ROOT Hip
{
  OFFSET 0 0 0
  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation
  JOINT Spine
  {
    OFFSET 0 50 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    End Site
    {
      OFFSET 0 10 0
    }
  }
}
MOTION
Frames: 4
Frame Time: 0.0333333
0 100 0 0 0 0 0 0 0
10 100 0 0 0 0 0 0 0
20 100 0 0 0 0 0 0 0
30 100 0 0 0 0 0 0 0
`

test('every frame, the last one included, holds the pose the file gives for it', () => {
  const m = motionFromBvh(BVH, 'probe')
  const J = m.joints.length
  const hipX = (f: number) => m.positions[(f * J + 0) * 3]
  assert.equal(m.times.length, 4)
  for (let f = 0; f < 4; f++) assert.ok(Math.abs(hipX(f) - f * 0.1) < 1e-6, `frame ${f}: hip x is ${hipX(f)}`)
  // the child follows the root on the last frame too
  const spine = m.joints.indexOf('Spine')
  assert.ok(Math.abs(m.positions[(3 * J + spine) * 3] - 0.3) < 1e-6)
  assert.ok(Math.abs(m.positions[(3 * J + spine) * 3 + 1] - 1.5) < 1e-6)
})
