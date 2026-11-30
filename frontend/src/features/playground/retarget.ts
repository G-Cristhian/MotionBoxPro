// Moving a character with a take: "retargeting". The take's skeleton (from the .bvh) and the character's
// skeleton have different bone names, sizes and resting poses, so each matched body part copies how far
// the take's bone has turned from its resting pose, not the raw numbers. Tested in test/retarget.test.ts.
//
// How it works, once, when a character and a take meet:
// 1. Which way each skeleton faces: left-to-right across the thighs, and up from the hips to the neck. A
//    glTF character faces +Z with -X as its right (glTF 2.0, section 3.4); the pipeline's .bvh does the
//    same, but a VRM 0.x or a converted FBX may not, so the turn between the two is worked out, not assumed.
// 2. Straighten the character into the take's resting pose: each limb of the character is aimed the way
//    the same limb points in the take's rest (the pipeline's .bvh rests in a T-pose, arms out). A character
//    built in an A-pose, arms angled down, would otherwise keep its arms 45 degrees low all the time.
// 3. Scale: the take's leg length against the character's, so a child-sized character walks child-sized
//    steps and the feet stay on the floor.
// Then on every frame, each matched part of the character turns by the same amount (in the world, about the
// same axis) as the take's part has turned from rest, and the hips move with the take's hips.

import { AnimationMixer, LoopOnce, Matrix4, Quaternion, Vector3 } from 'three'
import type { AnimationClip, Object3D } from 'three'
import { AIM_AT, SLOT_PARENT, SLOTS, isAncestor } from './boneMap.ts'
import type { BoneMap, Slot } from './boneMap.ts'

/** Every bone's resting position, turn and size, so a skeleton can be put back before matching again. */
export interface PoseSnapshot {
  restore(): void
}

export function snapshotPose(objects: Object3D[]): PoseSnapshot {
  const saved = objects.map((o) => ({ o, p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() }))
  return {
    restore() {
      for (const { o, p, q, s } of saved) {
        o.position.copy(p)
        o.quaternion.copy(q)
        o.scale.copy(s)
      }
    },
  }
}

/** Where the take stands: the floor height (its lowest joint over the take) and the hips at the first frame. */
export interface SourceExtent {
  groundY: number
  start: Vector3
}

/**
 * Plays the take through once to find its floor and starting point, in the units of the .bvh, relative to
 * the root's parent. Leaves the skeleton at rest afterwards.
 */
export function sourceExtent(root: Object3D, bones: Object3D[], clip: AnimationClip, hips: Object3D): SourceExtent {
  const rest = snapshotPose(bones)
  const mixer = new AnimationMixer(root)
  const action = mixer.clipAction(clip)
  action.setLoop(LoopOnce, 1)
  action.clampWhenFinished = true
  action.play()
  const space = new Matrix4()
  const p = new Vector3()
  const start = new Vector3()
  let groundY = Infinity
  const steps = Math.max(2, Math.min(600, Math.round(clip.duration * 30)))
  for (let i = 0; i <= steps; i++) {
    mixer.setTime((clip.duration * i) / steps)
    root.updateMatrixWorld(true)
    space.copy(root.parent ? root.parent.matrixWorld : new Matrix4()).invert()
    for (const b of bones) {
      p.setFromMatrixPosition(b.matrixWorld).applyMatrix4(space)
      if (Number.isFinite(p.y)) groundY = Math.min(groundY, p.y)
    }
    if (i === 0) start.setFromMatrixPosition(hips.matrixWorld).applyMatrix4(space)
  }
  mixer.stopAllAction()
  mixer.uncacheRoot(root)
  rest.restore()
  root.updateMatrixWorld(true)
  return { groundY: Number.isFinite(groundY) ? groundY : 0, start }
}

const UP = new Vector3(0, 1, 0)

/** A turn that takes a skeleton's own left, up and forward onto the world's x, y and z; null if it has no thighs. */
function facingOf(get: (slot: Slot) => Vector3 | null): Quaternion | null {
  const hips = get('hips')
  const left = get('leftUpperLeg') ?? get('leftUpperArm')
  const right = get('rightUpperLeg') ?? get('rightUpperArm')
  if (!hips || !left || !right) return null
  const x = left.clone().sub(right)
  if (x.lengthSq() < 1e-12) return null
  x.normalize()
  const top = get('neck') ?? get('chest') ?? get('head') ?? get('spine')
  const up = top ? top.clone().sub(hips) : UP.clone()
  const y = up.sub(x.clone().multiplyScalar(x.dot(up)))
  if (y.lengthSq() < 1e-12) y.copy(UP)
  y.normalize()
  const z = new Vector3().crossVectors(x, y).normalize()
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z))
}

export interface RetargetInput {
  /** the take's skeleton, at rest (as parsed, before any frame is applied) */
  sourceRoot: Object3D
  sourceBones: BoneMap<Object3D>
  sourceExtent: SourceExtent
  /** the character, at rest (its bind pose) */
  targetRoot: Object3D
  targetBones: BoneMap<Object3D>
  /** the character's floor height in the world, at rest (the bottom of its feet) */
  targetGroundY: number
}

export interface Retarget {
  /** character size / take size: multiply a take distance by this to get a character distance */
  readonly scale: number
  /** the slots that move the character */
  readonly slots: Slot[]
  /** the turn from the take's facing to the character's (identity when both face +Z) */
  readonly facing: Quaternion
  /** the character's bone that carries the whole body, or null when there is none to move */
  readonly hipsBone: Object3D | null
  /** poses the character as the take is posed now (the take's matrices must be up to date) */
  apply(): void
}

export function createRetarget(input: RetargetInput): Retarget {
  const { sourceRoot, sourceBones, targetRoot, targetBones, sourceExtent: extent, targetGroundY } = input
  sourceRoot.updateMatrixWorld(true)
  targetRoot.updateMatrixWorld(true)

  // the take is read relative to its root's parent, so moving or scaling it on screen changes nothing here
  const sourceSpace = () => (sourceRoot.parent ? sourceRoot.parent.matrixWorld.clone().invert() : new Matrix4())
  const sourceSpaceTurn = () => (sourceRoot.parent ? sourceRoot.parent.getWorldQuaternion(new Quaternion()).invert() : new Quaternion())

  const srcPos = (slot: Slot) => {
    const b = sourceBones[slot]
    return b ? new Vector3().setFromMatrixPosition(b.matrixWorld).applyMatrix4(sourceSpace()) : null
  }
  const tgtPos = (slot: Slot) => {
    const b = targetBones[slot]
    return b ? new Vector3().setFromMatrixPosition(b.matrixWorld) : null
  }

  // 1. facing: A turns a direction in the take's space into the same body direction for the character
  const facingS = facingOf(srcPos) ?? new Quaternion()
  const facingT = facingOf(tgtPos) ?? new Quaternion()
  const A = facingT.clone().multiply(facingS.clone().invert())
  const Ainv = A.clone().invert()

  // 3. scale, from leg length (both legs where there are both), else from hips-to-head height
  const length = (pos: (s: Slot) => Vector3 | null, chain: Slot[]) => {
    let sum = 0
    for (let i = 1; i < chain.length; i++) {
      const a = pos(chain[i - 1])
      const b = pos(chain[i])
      if (!a || !b) return 0
      sum += a.distanceTo(b)
    }
    return sum
  }
  const legs = (pos: (s: Slot) => Vector3 | null) =>
    Math.max(length(pos, ['leftUpperLeg', 'leftLowerLeg', 'leftFoot']), length(pos, ['rightUpperLeg', 'rightLowerLeg', 'rightFoot']))
  const tall = (pos: (s: Slot) => Vector3 | null) => length(pos, ['hips', 'head']) || length(pos, ['hips', 'neck'])
  const legS = legs(srcPos)
  const legT = legs(tgtPos)
  const scale = legS > 1e-9 && legT > 1e-9 ? legT / legS : tall(srcPos) > 1e-9 && tall(tgtPos) > 1e-9 ? tall(tgtPos) / tall(srcPos) : 1

  // the slots both sides have, parents before children (a bone's world turn depends on its parents')
  const depth = (o: Object3D) => {
    let d = 0
    for (let p = o.parent; p; p = p.parent) d++
    return d
  }
  const slots = SLOTS.filter((s) => sourceBones[s] && targetBones[s]).sort((a, b) => depth(targetBones[a]!) - depth(targetBones[b]!))

  const sourceRestInv = new Map<Slot, Quaternion>()
  const targetRest = new Map<Slot, Quaternion>()
  const spaceTurn = sourceSpaceTurn()
  for (const slot of slots) {
    const qs = sourceBones[slot]!.getWorldQuaternion(new Quaternion()).premultiply(spaceTurn)
    sourceRestInv.set(slot, qs.invert())
    const qt = targetBones[slot]!.getWorldQuaternion(new Quaternion())
    // 2. straighten: aim the character's limb where the take's limb points at rest
    const aims = AIM_AT[slot] ?? []
    const aim = aims.find((a) => sourceBones[a] && targetBones[a])
    if (aim) {
      const ds = srcPos(aim)!.sub(srcPos(slot)!).applyQuaternion(A)
      const dt = tgtPos(aim)!.sub(tgtPos(slot)!)
      if (ds.lengthSq() > 1e-12 && dt.lengthSq() > 1e-12) qt.premultiply(new Quaternion().setFromUnitVectors(dt.normalize(), ds.normalize()))
    }
    targetRest.set(slot, qt)
  }

  // bones that should hang from their body part but do not (a rig whose feet are separate control bones):
  // they are carried along at the same spot relative to the part they belong to
  const carried: { slot: Slot; holder: Object3D; offset: Vector3 }[] = []
  for (const slot of slots) {
    const holderSlot = SLOT_PARENT[slot]
    const holder = holderSlot ? targetBones[holderSlot] : undefined
    const bone = targetBones[slot]!
    if (holder && !isAncestor(holder, bone) && !isAncestor(bone, holder)) {
      carried.push({ slot, holder, offset: holder.worldToLocal(new Vector3().setFromMatrixPosition(bone.matrixWorld)) })
    }
  }

  // where the character's hips stand at rest, on its floor
  const hipsT = tgtPos('hips') ?? new Vector3()
  const floorT = new Vector3(hipsT.x, targetGroundY, hipsT.z)
  const startS = new Vector3(extent.start.x, extent.groundY, extent.start.z)

  const qs = new Quaternion()
  const delta = new Quaternion()
  const parentTurn = new Quaternion()
  const p = new Vector3()

  return {
    scale,
    slots,
    facing: A.clone(),
    hipsBone: slots.includes('hips') ? targetBones.hips! : null,
    apply() {
      const space = sourceSpace()
      const turn = sourceSpaceTurn()
      for (const slot of slots) {
        const sb = sourceBones[slot]!
        const tb = targetBones[slot]!
        sb.getWorldQuaternion(qs).premultiply(turn)
        // how far the take's bone has turned from rest, as seen from the character's side
        delta.copy(qs).multiply(sourceRestInv.get(slot)!)
        delta.premultiply(A).multiply(Ainv)
        const world = delta.multiply(targetRest.get(slot)!)
        if (tb.parent) tb.parent.getWorldQuaternion(parentTurn)
        else parentTurn.identity()
        tb.quaternion.copy(parentTurn.invert().multiply(world))

        if (slot === 'hips') {
          p.setFromMatrixPosition(sb.matrixWorld).applyMatrix4(space).sub(startS).multiplyScalar(scale).applyQuaternion(A).add(floorT)
          if (tb.parent) {
            tb.parent.updateWorldMatrix(true, false)
            tb.parent.worldToLocal(p)
          }
          tb.position.copy(p)
        }
        tb.updateWorldMatrix(false, false)
      }
      for (const { slot, holder, offset } of carried) {
        const bone = targetBones[slot]!
        holder.updateWorldMatrix(true, false)
        p.copy(offset)
        holder.localToWorld(p)
        if (bone.parent) {
          bone.parent.updateWorldMatrix(true, false)
          bone.parent.worldToLocal(p)
        }
        bone.position.copy(p)
        bone.updateWorldMatrix(false, false)
      }
    },
  }
}
