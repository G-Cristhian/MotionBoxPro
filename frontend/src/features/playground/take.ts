// A take for the playground: a .bvh parsed into a skeleton that plays, with its body parts matched and its
// floor found. The sample takes ship with the site (public/samples); a user's own come from the server or
// from a dropped file.

import { Group } from 'three'
import type { AnimationClip, Bone, Interpolant, KeyframeTrack } from 'three'
import { BVHLoader } from 'three/examples/jsm/loaders/BVHLoader.js'
import { matchBones, missingRequired } from './boneMap.ts'
import type { BoneMap } from './boneMap.ts'
import { snapshotPose, sourceExtent } from './retarget.ts'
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
  } catch (err) {
    const detail = err instanceof Error && err.message ? ` (${err.message})` : ''
    throw new TakeError(`${name} could not be read as a .bvh take${detail}.`)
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
  const extent = sourceExtent(root, bones, clip, map.hips!)

  // Each frame is read straight from the clip's tracks and written to the bones. Not an AnimationMixer: a
  // mixer only writes a bone when its value differs from the one it wrote last, so after the skeleton is put
  // back at rest (to match a new character) a paused take would stay in its resting pose.
  const byName = new Map(bones.map((b) => [b.name, b]))
  const samplers: { bone: Bone; property: 'position' | 'quaternion'; interpolant: Interpolant }[] = []
  for (const track of clip.tracks) {
    const dot = track.name.lastIndexOf('.')
    const bone = byName.get(track.name.slice(0, dot))
    const property = track.name.slice(dot + 1)
    if (bone && (property === 'position' || property === 'quaternion')) samplers.push({ bone, property, interpolant: (track as KeyframeTrack & { createInterpolant(): Interpolant }).createInterpolant() })
  }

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
      const t = Math.min(Math.max(seconds, 0), clip.duration)
      for (const { bone, property, interpolant } of samplers) {
        const v = interpolant.evaluate(t)
        if (property === 'position') bone.position.set(v[0], v[1], v[2])
        else bone.quaternion.set(v[0], v[1], v[2], v[3])
      }
      holder.updateMatrixWorld(true)
    },
    dispose() {
      samplers.length = 0
    },
  }
}
