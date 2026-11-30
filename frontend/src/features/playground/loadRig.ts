// Opening a character file dropped on the playground: .glb, .gltf (one file), .vrm or .fbx. Everything
// stays in the browser; nothing is uploaded. The character comes back at rest (its bind pose), standing
// on the floor at the middle of the scene, a person's size if the file's units were off.

import { Box3, Matrix4, Vector3 } from 'three'
import type { Bone, Mesh, Object3D, SkinnedMesh, Texture } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import { vrmHumanBones } from './boneMap.ts'
import type { BoneMap, Slot } from './boneMap.ts'

export const RIG_EXTENSIONS = ['.glb', '.gltf', '.vrm', '.fbx'] as const
/** Bigger than any character the page is meant for; a larger file is likely a whole scene. */
export const MAX_RIG_BYTES = 150 * 1024 * 1024

/** A problem with the file itself, said in plain words for the page to show. */
export class RigError extends Error {}

export interface LoadedRig {
  name: string
  root: Object3D
  bones: Bone[]
  /** the bones a VRM file names itself; null for other files */
  named: BoneMap<Object3D> | null
  /** metres, after any rescale */
  height: number
  /** the file's units looked wrong (a 180 m or 2 cm character), so it was resized to a person's height */
  rescaled: boolean
  /** the bottom of its feet, in the world */
  groundY: number
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot).toLowerCase()
}

export function isRigFile(name: string): boolean {
  return (RIG_EXTENSIONS as readonly string[]).includes(extensionOf(name))
}

let draco: DRACOLoader | null = null
function gltfLoader(): GLTFLoader {
  const loader = new GLTFLoader()
  // Draco-compressed meshes: the decoder ships with the site (public/draco), so this works offline
  if (!draco) draco = new DRACOLoader().setDecoderPath(`${import.meta.env.BASE_URL}draco/`)
  loader.setDRACOLoader(draco)
  loader.setMeshoptDecoder(MeshoptDecoder)
  return loader
}

function parseGltf(data: ArrayBuffer | string): Promise<GLTF> {
  return new Promise((resolve, reject) => gltfLoader().parse(data, '', resolve, reject))
}

/** A .gltf that points at separate .bin or texture files cannot be opened on its own. */
function needsSideFiles(text: string): boolean {
  try {
    const json = JSON.parse(text) as { buffers?: { uri?: string }[]; images?: { uri?: string }[] }
    const external = (uri?: string) => typeof uri === 'string' && !uri.startsWith('data:')
    return (json.buffers ?? []).some((b) => external(b.uri)) || (json.images ?? []).some((i) => external(i.uri))
  } catch {
    throw new RigError('This .gltf file is not valid JSON, so it cannot be opened.')
  }
}

async function vrmBones(gltf: GLTF): Promise<BoneMap<Object3D> | null> {
  const nodes = vrmHumanBones(gltf.parser.json?.extensions)
  if (!nodes) return null
  const out: BoneMap<Object3D> = {}
  for (const [slot, index] of Object.entries(nodes) as [Slot, number][]) {
    out[slot] = (await gltf.parser.getDependency('node', index)) as Object3D
  }
  return out
}

/**
 * The character in a file's bytes. `fileName` decides how it is read (by its extension); `name` is what the
 * page calls it (a sample's title, or the file name). Throws RigError with a message the page can show as it is.
 */
export async function loadRig(fileName: string, data: ArrayBuffer, name = fileName): Promise<LoadedRig> {
  const ext = extensionOf(fileName)
  if (!isRigFile(fileName)) throw new RigError(`${fileName} is not a character file. Use a .glb, .gltf, .vrm or .fbx file.`)
  if (data.byteLength > MAX_RIG_BYTES) throw new RigError(`${name} is ${Math.round(data.byteLength / 1048576)} MB. The playground opens characters up to 150 MB.`)
  if (data.byteLength === 0) throw new RigError(`${name} is empty.`)

  let root: Object3D
  let named: BoneMap<Object3D> | null = null
  try {
    if (ext === '.fbx') {
      root = new FBXLoader().parse(data, '')
    } else {
      let input: ArrayBuffer | string = data
      if (ext === '.gltf') {
        input = new TextDecoder().decode(data)
        if (needsSideFiles(input)) {
          throw new RigError('This .gltf uses separate .bin or texture files, which a dropped file cannot bring along. Export it as one .glb file instead.')
        }
      }
      const gltf = await parseGltf(input)
      root = gltf.scene
      named = await vrmBones(gltf)
    }
  } catch (err) {
    if (err instanceof RigError) throw err
    // the loaders' own error text means nothing to a user
    throw new RigError(`${name} could not be opened. It may be damaged, or saved in a format version this page does not read: try exporting it again as .glb.`)
  }
  return prepare(name, root, named)
}

/**
 * Puts every bone back where the body was built around it (its bind pose). Not three's Skeleton.pose(): for a
 * bone whose parent is not a bone (an "Armature" node, often turned 90 degrees and scaled 0.01 by a Blender
 * export), pose() copies the bone's whole world placement into its own, so the Armature is applied twice and
 * the character comes in lying down. Here each bone is placed relative to its real parent.
 */
export function bindPose(root: Object3D, skinned: SkinnedMesh[]): void {
  root.updateMatrixWorld(true)
  // where each bone was in the world when the body was bound to it
  const bindWorld = new Map<Object3D, Matrix4>()
  for (const mesh of skinned) {
    mesh.skeleton.bones.forEach((bone, i) => {
      const inverse = mesh.skeleton.boneInverses[i]
      if (bone && inverse && !bindWorld.has(bone)) bindWorld.set(bone, inverse.clone().invert())
    })
  }
  const depth = (o: Object3D) => {
    let d = 0
    for (let p = o.parent; p; p = p.parent) d++
    return d
  }
  // parents first, so each bone is placed against its parent's bind placement
  const parentWorld = new Matrix4()
  const local = new Matrix4()
  for (const bone of [...bindWorld.keys()].sort((a, b) => depth(a) - depth(b))) {
    const parent = bone.parent
    if (parent) parentWorld.copy(bindWorld.get(parent) ?? parent.matrixWorld)
    else parentWorld.identity()
    local.copy(parentWorld).invert().multiply(bindWorld.get(bone)!)
    local.decompose(bone.position, bone.quaternion, bone.scale)
  }
  root.updateMatrixWorld(true)
}

/**
 * Frees a character's graphics memory: its meshes, materials, their textures and skeletons. react-three-fiber
 * never frees objects passed to <primitive>, so a replaced character would otherwise stay on the GPU.
 */
export function disposeRig(root: Object3D): void {
  root.traverse((o) => {
    const mesh = o as Mesh & Partial<SkinnedMesh>
    if (!mesh.isMesh) return
    mesh.geometry?.dispose()
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const material of materials) {
      if (!material) continue
      for (const value of Object.values(material)) if ((value as Texture | null)?.isTexture) (value as Texture).dispose()
      material.dispose()
    }
    mesh.skeleton?.dispose()
  })
}

/** Puts a loaded character at rest, on the floor in the middle, at a person's size if its units were off. */
export function prepare(name: string, root: Object3D, named: BoneMap<Object3D> | null): LoadedRig {
  const bones: Bone[] = []
  const skinned: SkinnedMesh[] = []
  root.traverse((o) => {
    if ((o as Bone).isBone) bones.push(o as Bone)
    if ((o as SkinnedMesh).isSkinnedMesh) skinned.push(o as SkinnedMesh)
  })
  if (bones.length === 0 || skinned.length === 0) {
    throw new RigError(
      bones.length === 0
        ? `${name} has no skeleton, so nothing in it can move. Use a rigged character (Mixamo, Ready Player Me and VRoid characters are).`
        : `${name} has a skeleton but no body attached to it, so there is nothing to see move.`,
    )
  }
  // the pose the body was built in; a file saved mid-animation would otherwise start bent
  bindPose(root, skinned)
  // the body moves far from where it was built; the bind-pose bounds would hide it at the edge of view
  for (const mesh of skinned) mesh.frustumCulled = false

  let box = new Box3().setFromObject(root, true)
  let height = box.max.y - box.min.y
  let rescaled = false
  if (!(height > 0.2 && height < 4)) {
    if (!(height > 0) || !Number.isFinite(height)) throw new RigError(`${name} has no visible size, so it cannot be shown.`)
    root.scale.multiplyScalar(1.7 / height)
    rescaled = true
    root.updateMatrixWorld(true)
    box = new Box3().setFromObject(root, true)
    height = box.max.y - box.min.y
  }
  // stand it in the middle of the floor
  const centre = box.getCenter(new Vector3())
  root.position.x -= centre.x
  root.position.z -= centre.z
  root.position.y -= box.min.y
  root.updateMatrixWorld(true)
  return { name, root, bones, named, height, rescaled, groundY: 0 }
}
