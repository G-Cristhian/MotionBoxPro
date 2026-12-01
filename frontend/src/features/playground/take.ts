// A take for the playground: a .bvh parsed into a skeleton that plays, with its body parts matched and its
// floor found. The sample takes ship with the site (public/samples); a user's own come from the server or
// from a dropped file.

import { Group } from 'three'
import type { AnimationClip, Bone } from 'three'
import { BVHLoader } from 'three/examples/jsm/loaders/BVHLoader.js'
import { matchBones, missingRequired } from './boneMap.ts'
import type { BoneMap } from './boneMap.ts'
import { clipSampler, extentIsUsable, snapshotPose, sourceExtent } from './retarget.ts'
import type { PoseSnapshot, SourceExtent } from './retarget.ts'

/** Bigger than an hour of the pipeline's output; a larger .bvh is almost certainly not a take. */
export const MAX_BVH_BYTES = 200 * 1024 * 1024

export class TakeError extends Error {}

export interface Take {
  name: string
  /** holds the skeleton, so the page can place and size it without touching the take itself */
  holder: Group
  root: Bone
  bones: Bone[]
  clip: AnimationClip
  map: BoneMap<Bone>
  extent: SourceExtent
  rest: PoseSnapshot
  fps: number
  frames: number
  /** poses the skeleton at this many seconds from the start */
  setTime(seconds: number): void
  dispose(): void
}

export function parseTake(name: string, text: string): Take {
  if (!/^\s*HIERARCHY/.test(text)) throw new TakeError(`${name} is not a .bvh take: it does not start with HIERARCHY.`)
  let parsed: ReturnType<BVHLoader['parse']>
  try {
    parsed = new BVHLoader().parse(text)
  } catch {
    // the loader's own error text ("Cannot read properties of undefined") means nothing to a user
    throw new TakeError(`${name} could not be read as a .bvh take. It looks cut short or damaged: try exporting it again.`)
  }
  const { skeleton, clip } = parsed
  const bones = skeleton.bones
  const root = bones[0]
  if (!root) throw new TakeError(`${name} has no joints.`)
  const track = clip.tracks[0]
  const times = track ? track.times : new Float32Array([0])
  const frames = times.length
  if (frames < 2) throw new TakeError(`${name} has ${frames === 1 ? 'one frame' : 'no frames'}, so there is no motion to play.`)
  const fps = 1 / (times[1] - times[0])
  if (!Number.isFinite(fps) || fps <= 0) throw new TakeError(`${name} has no usable frame time.`)

  const map = matchBones(bones) as BoneMap<Bone>
  const missing = missingRequired(map)
  if (missing.length) throw new TakeError(`${name} has no hips or thighs the playground can find, so it cannot move a character.`)

  const holder = new Group()
  holder.add(root)
  holder.updateMatrixWorld(true)
  const rest = snapshotPose(bones)
  const extent = sourceExtent(root, bones, clip, map)
  if (!extentIsUsable(extent)) {
    throw new TakeError(`${name} has missing numbers ("nan") where the body should be, so the playground cannot tell where the take stands.`)
  }

  const pose = clipSampler(bones, clip)

  return {
    name,
    holder,
    root,
    bones,
    clip,
    map,
    extent,
    rest,
    fps,
    frames,
    setTime(seconds) {
      pose(seconds)
      holder.updateMatrixWorld(true)
    },
    dispose() {},
  }
}
