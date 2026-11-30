// Moving a character with a take (features/playground/retarget.ts): each body part of the character must
// point where the take's part points, whatever the character's resting pose, size or facing
// (docs/specs/rig-playground/SPEC.md, done checks 2 and 3).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AnimationMixer, Bone, Group, LoopOnce, Quaternion, Vector3 } from 'three'
import { BVHLoader } from 'three/examples/jsm/loaders/BVHLoader.js'
import { matchBones } from '../src/features/playground/boneMap.ts'
import type { BoneMap, Slot } from '../src/features/playground/boneMap.ts'
import { createRetarget, snapshotPose, sourceExtent } from '../src/features/playground/retarget.ts'

// A small take in the pipeline's layout and units (centimetres, T-pose at rest, facing +Z, left at +X)
const BVH = `HIERARCHY
ROOT Hip
{
  OFFSET 0 0 0
  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation
  JOINT RightHip
  {
    OFFSET -10 0 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    JOINT RightKnee
    {
      OFFSET 0 -45 0
      CHANNELS 3 Zrotation Xrotation Yrotation
      JOINT RightAnkle
      {
        OFFSET 0 -45 0
        CHANNELS 3 Zrotation Xrotation Yrotation
        End Site
        {
          OFFSET 0 0 15
        }
      }
    }
  }
  JOINT LeftHip
  {
    OFFSET 10 0 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    JOINT LeftKnee
    {
      OFFSET 0 -45 0
      CHANNELS 3 Zrotation Xrotation Yrotation
      JOINT LeftAnkle
      {
        OFFSET 0 -45 0
        CHANNELS 3 Zrotation Xrotation Yrotation
        End Site
        {
          OFFSET 0 0 15
        }
      }
    }
  }
  JOINT Spine
  {
    OFFSET 0 25 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    JOINT Thorax
    {
      OFFSET 0 25 0
      CHANNELS 3 Zrotation Xrotation Yrotation
      JOINT Neck
      {
        OFFSET 0 10 0
        CHANNELS 3 Zrotation Xrotation Yrotation
        JOINT Head
        {
          OFFSET 0 10 0
          CHANNELS 3 Zrotation Xrotation Yrotation
          End Site
          {
            OFFSET 0 15 0
          }
        }
      }
      JOINT LeftShoulder
      {
        OFFSET 18 0 0
        CHANNELS 3 Zrotation Xrotation Yrotation
        JOINT LeftElbow
        {
          OFFSET 28 0 0
          CHANNELS 3 Zrotation Xrotation Yrotation
          JOINT LeftWrist
          {
            OFFSET 25 0 0
            CHANNELS 3 Zrotation Xrotation Yrotation
            End Site
            {
              OFFSET 8 0 0
            }
          }
        }
      }
      JOINT RightShoulder
      {
        OFFSET -18 0 0
        CHANNELS 3 Zrotation Xrotation Yrotation
        JOINT RightElbow
        {
          OFFSET -28 0 0
          CHANNELS 3 Zrotation Xrotation Yrotation
          JOINT RightWrist
          {
            OFFSET -25 0 0
            CHANNELS 3 Zrotation Xrotation Yrotation
            End Site
            {
              OFFSET -8 0 0
            }
          }
        }
      }
    }
  }
}
MOTION
Frames: 2
Frame Time: 0.0333333
0 90 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
100 90 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
`

function take() {
  const { skeleton, clip } = new BVHLoader().parse(BVH)
  const root = skeleton.bones[0]
  const holder = new Group()
  holder.add(root)
  const map = matchBones(skeleton.bones) as BoneMap<Bone>
  return { root, holder, bones: skeleton.bones, clip, map }
}

/**
 * A character in metres, in an A-pose (arms 45 degrees down), with Mixamo names, standing on y = 0. Its
 * bones all rest unturned, the limbs laid out by position, which is how many exported rigs look.
 * `turned` faces it the other way (-Z), as a VRM 0.x character does.
 */
function character({ turned = false } = {}) {
  const root = new Group()
  const bone = (name: string, parent: Bone | Group, x: number, y: number, z = 0) => {
    const b = new Bone()
    b.name = name
    b.position.set(x, y, z)
    parent.add(b)
    return b
  }
  const hips = bone('Hips', root, 0, 1.0)
  const spine = bone('Spine', hips, 0, 0.12)
  const chest = bone('Spine2', spine, 0, 0.25)
  const neck = bone('Neck', chest, 0, 0.2)
  bone('Head', neck, 0, 0.1)
  const a = Math.SQRT1_2
  for (const [side, s] of [['Left', 1], ['Right', -1]] as const) {
    const up = bone(`${side}Arm`, chest, s * 0.18, 0.15)
    const fore = bone(`${side}ForeArm`, up, s * 0.28 * a, -0.28 * a)
    bone(`${side}Hand`, fore, s * 0.25 * a, -0.25 * a)
    const thigh = bone(`${side}UpLeg`, hips, s * 0.1, -0.05)
    const shin = bone(`${side}Leg`, thigh, 0, -0.45)
    bone(`${side}Foot`, shin, 0, -0.45)
  }
  if (turned) root.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI)
  root.updateMatrixWorld(true)
  const bones: Bone[] = []
  root.traverse((o) => {
    if (o instanceof Bone) bones.push(o)
  })
  return { root, bones, map: matchBones(bones) as BoneMap<Bone> }
}

const pos = (o: Bone) => new Vector3().setFromMatrixPosition(o.matrixWorld)
/** The world direction from one bone to another, as a unit vector. */
const dir = (map: BoneMap<Bone>, from: Slot, to: Slot) => pos(map[to]!).sub(pos(map[from]!)).normalize()
const near = (a: Vector3, b: Vector3, tol = 1e-6) => assert.ok(a.distanceTo(b) < tol, `(${a.toArray().map((v) => v.toFixed(4))}) is not (${b.toArray().map((v) => v.toFixed(4))})`)

function setUp(opts?: { turned?: boolean }) {
  const t = take()
  const c = character(opts)
  const extent = sourceExtent(t.root, t.bones, t.clip, t.map)
  const retarget = createRetarget({
    sourceRoot: t.root,
    sourceBones: t.map,
    sourceExtent: extent,
    targetRoot: c.root,
    targetBones: c.map,
    targetGroundY: 0,
  })
  const pose = (fn: () => void) => {
    fn()
    t.root.updateMatrixWorld(true)
    retarget.apply()
    c.root.updateMatrixWorld(true)
  }
  return { t, c, retarget, pose, extent }
}

test('the take finds its own floor and starting point', () => {
  const { extent } = setUp()
  // hips at 90 cm, legs 90 cm long: the ankles touch 0
  assert.ok(Math.abs(extent.groundY - 0) < 1e-6, `ground ${extent.groundY}`)
  near(extent.start, new Vector3(0, 90, 0))
})

test('scale: the character (0.9 m legs) against the take (90 cm legs) is 0.01', () => {
  const { retarget } = setUp()
  assert.ok(Math.abs(retarget.scale - 0.01) < 1e-9, String(retarget.scale))
})

test("at the take's resting pose, an A-pose character is straightened into the take's T-pose", () => {
  const { t, c, pose } = setUp()
  pose(() => t.root.position.set(0, 90, 0))
  // arms straight out to the sides, legs straight down, spine straight up
  near(dir(c.map, 'leftUpperArm', 'leftLowerArm'), new Vector3(1, 0, 0))
  near(dir(c.map, 'leftLowerArm', 'leftHand'), new Vector3(1, 0, 0))
  near(dir(c.map, 'rightUpperArm', 'rightLowerArm'), new Vector3(-1, 0, 0))
  near(dir(c.map, 'leftUpperLeg', 'leftLowerLeg'), new Vector3(0, -1, 0))
  near(dir(c.map, 'spine', 'chest'), new Vector3(0, 1, 0))
})

test('a turned bone in the take turns the same part of the character the same way', () => {
  const { t, c, pose } = setUp()
  // left upper arm down to the side (turn -90 degrees about z), right forearm forward (+z)
  pose(() => {
    t.map.leftUpperArm!.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), -Math.PI / 2)
    t.map.rightLowerArm!.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2)
    // left knee bent 90 degrees, shin pointing back (-z)
    t.map.leftLowerLeg!.quaternion.setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2)
  })
  near(dir(c.map, 'leftUpperArm', 'leftLowerArm'), new Vector3(0, -1, 0))
  // the forearm follows the upper arm it hangs from (still straight down, so the forearm points down too)
  near(dir(c.map, 'leftLowerArm', 'leftHand'), new Vector3(0, -1, 0))
  near(dir(c.map, 'rightLowerArm', 'rightHand'), new Vector3(0, 0, 1))
  near(dir(c.map, 'leftLowerLeg', 'leftFoot'), new Vector3(0, 0, -1))
  // the source's direction, for comparison
  near(dir(t.map as BoneMap<Bone>, 'leftLowerLeg', 'leftFoot'), new Vector3(0, 0, -1))
})

test('the whole body turning (hips turned 90 degrees) turns the character, legs and arms with it', () => {
  const { t, c, pose } = setUp()
  pose(() => t.root.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2))
  // after a quarter turn to the left about up, the character's left (was +x) points along -z
  near(dir(c.map, 'rightUpperLeg', 'leftUpperLeg'), new Vector3(0, 0, -1))
  near(dir(c.map, 'leftUpperArm', 'leftLowerArm'), new Vector3(0, 0, -1))
})

test('a character facing the other way (-Z) moves its own left arm when the take moves its left arm', () => {
  const { t, c, pose } = setUp({ turned: true })
  // at rest its left arm points along its own left, which is world -X for a character facing -Z
  pose(() => {})
  near(dir(c.map, 'leftUpperArm', 'leftLowerArm'), new Vector3(-1, 0, 0))
  // the take points its left arm forward (+Z, its front): the character points its arm to its own front (-Z)
  pose(() => t.map.leftUpperArm!.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), -Math.PI / 2))
  near(dir(t.map as BoneMap<Bone>, 'leftUpperArm', 'leftLowerArm'), new Vector3(0, 0, 1))
  near(dir(c.map, 'leftUpperArm', 'leftLowerArm'), new Vector3(0, 0, -1))
})

test('a take with a Head joint (files since 14 November 2026) moves the head too', () => {
  const { t, c, pose } = setUp()
  assert.equal(t.map.head?.name, 'Head')
  // turning the neck +90 degrees about x tips "up" to "forward" (+z): head bowed fully forward
  pose(() => t.map.neck!.quaternion.setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2))
  near(dir(t.map as BoneMap<Bone>, 'neck', 'head'), new Vector3(0, 0, 1))
  near(dir(c.map, 'neck', 'head'), new Vector3(0, 0, 1))
})

test('the hips move with the take, scaled, and stand on the floor', () => {
  const { t, c, pose } = setUp()
  // first frame: hips at 90 cm, on the spot it started. The take's floor is its ankles; the character's ankles
  // sit 5 cm above its floor (its feet end there), so it stands 5 cm higher than the take's hips (scan F12)
  pose(() => t.root.position.set(0, 90, 0))
  near(pos(c.map.hips!), new Vector3(0, 0.95, 0))
  // a metre to the take's left and 20 cm crouch: the character goes 1 m left and 20 cm down
  pose(() => t.root.position.set(100, 70, 0))
  near(pos(c.map.hips!), new Vector3(1, 0.75, 0))
})

test('the clip plays: frame 2 of the take moves the character 1 m', () => {
  const { t, c, retarget } = setUp()
  // drive the take with its own clip at the last frame
  const mixer = new AnimationMixer(t.root)
  const action = mixer.clipAction(t.clip)
  // play once and hold the end: a repeating action wraps the last frame's time back to the first
  action.setLoop(LoopOnce, 1)
  action.clampWhenFinished = true
  action.play()
  mixer.setTime(t.clip.duration)
  t.root.updateMatrixWorld(true)
  retarget.apply()
  c.root.updateMatrixWorld(true)
  near(pos(c.map.hips!), new Vector3(1, 0.95, 0), 1e-4)
})

test('a foot that is a separate control bone is carried along with its shin', () => {
  const t = take()
  const root = new Group()
  const mk = (name: string, parent: Bone | Group, x: number, y: number) => {
    const b = new Bone()
    b.name = name
    b.position.set(x, y, 0)
    parent.add(b)
    return b
  }
  const ctrl = mk('Bone', root, 0, 0)
  const body = mk('Body', ctrl, 0, 1)
  const hips = mk('Hips', body, 0, 0.05)
  const torso = mk('Torso', hips, 0, 0.3)
  const neck = mk('Neck', torso, 0, 0.2)
  mk('Head', neck, 0, 0.1)
  for (const [s, x] of [['L', 1], ['R', -1]] as const) {
    const up = mk(`UpperLeg.${s}`, body, x * 0.1, 0)
    mk(`LowerLeg.${s}`, up, 0, -0.5)
    mk(`Foot.${s}`, ctrl, x * 0.1, 0)
  }
  root.updateMatrixWorld(true)
  const bones: Bone[] = []
  root.traverse((o) => {
    if (o instanceof Bone) bones.push(o)
  })
  const map = matchBones(bones) as BoneMap<Bone>
  assert.equal(map.leftFoot?.name, 'Foot.L')
  const extent = sourceExtent(t.root, t.bones, t.clip, t.map)
  const retarget = createRetarget({ sourceRoot: t.root, sourceBones: t.map, sourceExtent: extent, targetRoot: root, targetBones: map, targetGroundY: 0 })
  // bend the take's left knee so the shin points back
  t.root.position.set(0, 90, 0)
  t.map.leftLowerLeg!.quaternion.setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2)
  t.root.updateMatrixWorld(true)
  retarget.apply()
  root.updateMatrixWorld(true)
  // the foot sits at the end of the bent shin (0.5 m behind the knee), not where it was
  const knee = pos(map.leftLowerLeg!)
  near(pos(map.leftFoot!), knee.clone().add(new Vector3(0, 0, -0.5)), 1e-6)
})

test("putting a pose back restores every bone's position and turn", () => {
  const b = new Bone()
  b.position.set(1, 2, 3)
  const snap = snapshotPose([b])
  b.position.set(0, 0, 0)
  b.quaternion.copy(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 1))
  snap.restore()
  near(b.position, new Vector3(1, 2, 3))
  assert.ok(b.quaternion.equals(new Quaternion()))
})

test('a paused take re-poses after its skeleton was put back at rest (switching characters while paused)', async () => {
  const { readFileSync } = await import('node:fs')
  const { parseTake } = await import('../src/features/playground/take.ts')
  const t = parseTake('sample', readFileSync(new URL('../public/samples/sample_take.bvh', import.meta.url), 'utf8'))
  const elbow = t.map.leftLowerArm!
  t.setTime(18.3)
  const posed = elbow.quaternion.clone()
  assert.ok(!posed.equals(new Quaternion()), 'the sample has a bent left elbow at 18.3 s')
  // matching a new character restores the rest pose; the same time must pose it again
  t.rest.restore()
  t.setTime(18.3)
  assert.ok(elbow.quaternion.angleTo(posed) < 1e-9, `elbow ${elbow.quaternion.angleTo(posed)} rad off`)
})

// ---- scan fixes (docs/specs/rig-playground/PLAN.md, "Changes during the build") ----

/** The test take with Z up instead of Y up: every offset and the root position turned +90 degrees about x. */
function zUp(text: string): string {
  const [head, motion] = text.split('MOTION')
  const turned = head.replace(/OFFSET (\S+) (\S+) (\S+)/g, (_, x, y, z) => `OFFSET ${x} ${-Number(z)} ${y}`)
  const rows = motion.trim().split('\n')
  const frames = rows.slice(2).map((row) => {
    const v = row.trim().split(/\s+/).map(Number)
    ;[v[1], v[2]] = [-v[2], v[1]]
    return v.join(' ')
  })
  return `${turned}MOTION\n${rows[0]}\n${rows[1]}\n${frames.join('\n')}\n`
}

async function playOn(text: string) {
  const { parseTake } = await import('../src/features/playground/take.ts')
  const t = parseTake('take', text)
  const c = character()
  const retarget = createRetarget({ sourceRoot: t.root, sourceBones: t.map, sourceExtent: t.extent, targetRoot: c.root, targetBones: c.map, targetGroundY: 0 })
  const at = (seconds: number) => {
    t.setTime(seconds)
    retarget.apply()
    c.root.updateMatrixWorld(true)
  }
  return { t, c, at }
}

test('a take saved with Z up stands on the floor like the same take with Y up (scan F2)', async () => {
  const y = await playOn(BVH)
  const z = await playOn(zUp(BVH))
  for (const time of [0, 1 / 30]) {
    y.at(time)
    z.at(time)
    near(pos(z.c.map.hips!), pos(y.c.map.hips!), 1e-6)
    near(pos(z.c.map.leftFoot!), pos(y.c.map.leftFoot!), 1e-6)
  }
  near(pos(z.c.map.hips!), new Vector3(1, 0.95, 0), 1e-6)
})

test('joint names with ":" ("mixamorig:Hips") give the same floor and start as plain names (scan F4)', async () => {
  const plain = await playOn(BVH)
  const colon = await playOn(BVH.replace(/(ROOT|JOINT) (\w+)/g, '$1 mixamorig:$2'))
  assert.equal(colon.t.map.hips?.name, 'mixamorig:Hip')
  assert.ok(Math.abs(colon.t.extent.groundY - plain.t.extent.groundY) < 1e-9, `ground ${colon.t.extent.groundY}`)
  near(colon.t.extent.start, plain.t.extent.start)
  colon.at(0)
  near(pos(colon.c.map.hips!), new Vector3(0, 0.95, 0))
})

test("an A-pose character's hands stay in line with its straightened forearms (scan F5)", () => {
  const { t, c, pose } = setUp()
  pose(() => t.root.position.set(0, 90, 0))
  for (const side of ['left', 'right'] as const) {
    const hand = c.map[`${side}Hand`]!.getWorldQuaternion(new Quaternion())
    const fore = c.map[`${side}LowerArm`]!.getWorldQuaternion(new Quaternion())
    assert.ok(hand.angleTo(fore) < 1e-6, `${side} wrist bent ${((hand.angleTo(fore) * 180) / Math.PI).toFixed(1)} degrees`)
  }
})

test('a take with "nan" where the body should be is refused with a plain message (scan F10)', async () => {
  const { parseTake, TakeError } = await import('../src/features/playground/take.ts')
  const broken = BVH.replace(/\n100 90 0/, '\nnan 90 0')
  assert.throws(() => parseTake('broken.bvh', broken), (err: unknown) => err instanceof TakeError && /nan/.test((err as Error).message))
})

test('a cut-short .bvh gets a plain message, not the loader\'s internal error (scan check flag A)', async () => {
  const { parseTake, TakeError } = await import('../src/features/playground/take.ts')
  const cut = BVH.slice(0, BVH.indexOf('JOINT Spine') + 30)
  assert.throws(
    () => parseTake('cut.bvh', cut),
    (err: unknown) => err instanceof TakeError && /cut short or damaged/.test((err as Error).message) && !/Cannot read|undefined/.test((err as Error).message),
  )
})
