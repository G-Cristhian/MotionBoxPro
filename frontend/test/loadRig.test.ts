// Opening a character (features/playground/loadRig.ts): it must come in standing, at its real size, whatever
// node its skeleton hangs under (docs/specs/rig-playground/SPEC.md, done check 2; scan F1).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Bone, BoxGeometry, Float32BufferAttribute, Group, MeshBasicMaterial, Object3D, Quaternion, Skeleton, SkinnedMesh, Uint16BufferAttribute, Vector3 } from 'three'
import { prepare } from '../src/features/playground/loadRig.ts'

/**
 * A 1.7 m person as a Blender export without applied transforms leaves it: the bones hang under an "Armature"
 * node turned -90 degrees about x and scaled 0.01, so they are laid out Z-up in centimetres. The body is a box
 * bound to the hips bone. Then the file is "saved mid-animation": the hips are left turned and moved.
 */
function blenderExport({ turn, scale }: { turn: number; scale: number }) {
  const root = new Group()
  const armature = new Object3D()
  armature.name = 'Armature'
  armature.quaternion.setFromAxisAngle(new Vector3(1, 0, 0), turn)
  armature.scale.setScalar(scale)
  root.add(armature)
  const u = 1 / scale
  // undo the armature's turn for positions, so the bones end up Y-up in the world
  const local = (x: number, y: number, z: number) => new Vector3(x, y, z).applyQuaternion(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -turn)).multiplyScalar(u)
  const hips = new Bone()
  hips.name = 'Hips'
  hips.position.copy(local(0, 0.95, 0))
  armature.add(hips)
  const head = new Bone()
  head.name = 'Head'
  // hips' frame is the armature's (turned): "up" in the world is +z in the bone's own frame when turned -90
  head.position.copy(new Vector3(0, 0.6, 0).applyQuaternion(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -turn)).multiplyScalar(u))
  hips.add(head)
  root.updateMatrixWorld(true)

  const geometry = new BoxGeometry(0.4, 1.7, 0.3).translate(0, 0.85, 0)
  const count = geometry.attributes.position.count
  geometry.setAttribute('skinIndex', new Uint16BufferAttribute(new Array(count * 4).fill(0), 4))
  geometry.setAttribute('skinWeight', new Float32BufferAttribute(new Array(count).fill([1, 0, 0, 0]).flat(), 4))
  const mesh = new SkinnedMesh(geometry, new MeshBasicMaterial())
  root.add(mesh)
  root.updateMatrixWorld(true)
  mesh.bind(new Skeleton([hips, head]))
  // saved mid-animation
  hips.quaternion.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), 0.7))
  hips.position.add(new Vector3(30, 0, 0))
  root.updateMatrixWorld(true)
  return { root, hips, head }
}

for (const [label, turn, scale] of [
  ['an Armature with no turn or scale', 0, 1],
  ['an Armature turned -90 degrees about x', -Math.PI / 2, 1],
  ['an Armature turned -90 degrees and scaled 0.01', -Math.PI / 2, 0.01],
] as const) {
  test(`a character under ${label} comes in standing at 1.7 m, not lying down (scan F1)`, () => {
    const { root, hips, head } = blenderExport({ turn, scale })
    const rig = prepare('person.glb', root, null)
    assert.ok(Math.abs(rig.height - 1.7) < 1e-3, `height ${rig.height}`)
    assert.equal(rig.rescaled, false)
    const up = new Vector3().setFromMatrixPosition(head.matrixWorld).sub(new Vector3().setFromMatrixPosition(hips.matrixWorld))
    assert.ok(Math.abs(up.x) < 1e-6 && Math.abs(up.z) < 1e-6 && Math.abs(up.y - 0.6) < 1e-6, `head is not straight above the hips: ${up.toArray()}`)
  })
}
