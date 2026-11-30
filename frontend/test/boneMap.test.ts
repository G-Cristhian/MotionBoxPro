// The playground's bone matcher (features/playground/boneMap.ts): a character in any of the common naming
// styles gets its hips, spine, head, arms and legs found, so dropping it on the page just works
// (docs/specs/rig-playground/SPEC.md, done checks 2 and 5).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BVHLoader } from 'three/examples/jsm/loaders/BVHLoader.js'
import { matchBones, missingRequired, nameTokens, sideOf, vrmHumanBones } from '../src/features/playground/boneMap.ts'
import type { BoneLike, BoneMap } from '../src/features/playground/boneMap.ts'

/** A plain bone tree from nested arrays: [name, ...children]. */
type Tree = [string, ...Tree[]]
function build(tree: Tree, parent: BoneLike | null = null, out: BoneLike[] = []): BoneLike[] {
  const [name, ...children] = tree
  const bone: BoneLike = { name, parent }
  out.push(bone)
  for (const c of children) build(c, bone, out)
  return out
}
const names = (map: BoneMap) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v!.name]))

test('names split into words, with the side read from them', () => {
  assert.deepEqual(nameTokens('mixamorig:LeftUpLeg'), ['mixamorig', 'left', 'up', 'leg'])
  assert.deepEqual(nameTokens('J_Bip_L_UpperLeg'), ['j', 'bip', 'l', 'upper', 'leg'])
  assert.deepEqual(nameTokens('Foot.L'), ['foot', 'l'])
  assert.equal(sideOf('thigh_r'), 'right')
  assert.equal(sideOf('mixamorig:LeftArm'), 'left')
  assert.equal(sideOf('J_Bip_C_Hips'), null)
  assert.equal(sideOf('Hip'), null)
})

test("this pipeline's own .bvh (H36M names) has every body part found", () => {
  // the sample predates the Head joint (files made before 14 November 2026 end the neck instead, see
  // features/viewer/motion.ts), so it has no head to match; the newer layout is in test/retarget.test.ts
  const text = readFileSync(new URL('../public/samples/sample_take.bvh', import.meta.url), 'utf8')
  const { skeleton } = new BVHLoader().parse(text)
  const map = matchBones(skeleton.bones)
  assert.deepEqual(names(map), {
    hips: 'Hip',
    spine: 'Spine',
    chest: 'Thorax',
    neck: 'Neck',
    leftUpperLeg: 'LeftHip',
    leftLowerLeg: 'LeftKnee',
    leftFoot: 'LeftAnkle',
    rightUpperLeg: 'RightHip',
    rightLowerLeg: 'RightKnee',
    rightFoot: 'RightAnkle',
    leftUpperArm: 'LeftShoulder',
    leftLowerArm: 'LeftElbow',
    leftHand: 'LeftWrist',
    rightUpperArm: 'RightShoulder',
    rightLowerArm: 'RightElbow',
    rightHand: 'RightWrist',
  })
})

// Mixamo: "LeftShoulder" is the collarbone and "LeftArm" the upper arm, the opposite of the pipeline's names
const arm = (p: string, side: string): Tree => [
  `${p}${side}Shoulder`,
  [`${p}${side}Arm`, [`${p}${side}ForeArm`, [`${p}${side}Hand`, [`${p}${side}HandThumb1`, [`${p}${side}HandThumb2`]], [`${p}${side}HandIndex1`]]]],
]
const leg = (p: string, side: string): Tree => [`${p}${side}UpLeg`, [`${p}${side}Leg`, [`${p}${side}Foot`, [`${p}${side}ToeBase`, [`${p}${side}Toe_End`]]]]]
const mixamo = (p: string): Tree => [
  `${p}Hips`,
  [`${p}Spine`, [`${p}Spine1`, [`${p}Spine2`, [`${p}Neck`, [`${p}Head`, [`${p}HeadTop_End`]]], arm(p, 'Left'), arm(p, 'Right')]]],
  leg(p, 'Left'),
  leg(p, 'Right'),
]

test('a Mixamo character: collarbones are left alone and the upper arm is "Arm"', () => {
  const map = names(matchBones(build(mixamo('mixamorig:'))))
  assert.equal(map.hips, 'mixamorig:Hips')
  assert.equal(map.spine, 'mixamorig:Spine')
  assert.equal(map.chest, 'mixamorig:Spine2')
  assert.equal(map.neck, 'mixamorig:Neck')
  assert.equal(map.head, 'mixamorig:Head')
  assert.equal(map.leftUpperArm, 'mixamorig:LeftArm')
  assert.equal(map.leftLowerArm, 'mixamorig:LeftForeArm')
  assert.equal(map.leftHand, 'mixamorig:LeftHand')
  assert.equal(map.rightUpperLeg, 'mixamorig:RightUpLeg')
  assert.equal(map.rightLowerLeg, 'mixamorig:RightLeg')
  assert.equal(map.rightFoot, 'mixamorig:RightFoot')
  // Ready Player Me and Mixamo exports without the prefix, and numbered prefixes, match the same way
  assert.equal(names(matchBones(build(mixamo('')))).leftUpperArm, 'LeftArm')
  assert.equal(names(matchBones(build(mixamo('mixamorig1:')))).chest, 'mixamorig1:Spine2')
})

test('an Unreal-style character (Quaternius, UE mannequin): pelvis, thigh, calf, twist bones skipped', () => {
  const ueArm = (s: string): Tree => [`clavicle_${s}`, [`upperarm_${s}`, [`upperarm_twist_01_${s}`], [`lowerarm_${s}`, [`lowerarm_twist_01_${s}`], [`hand_${s}`, [`index_01_${s}`, [`index_02_${s}`]]]]]]
  const ueLeg = (s: string): Tree => [`thigh_${s}`, [`thigh_twist_01_${s}`], [`calf_${s}`, [`foot_${s}`, [`ball_${s}`]]]]
  const tree: Tree = ['root', ['pelvis', ['spine_01', ['spine_02', ['spine_03', ['neck_01', ['Head']], ueArm('l'), ueArm('r')]]], ueLeg('l'), ueLeg('r')]]
  const map = names(matchBones(build(tree)))
  assert.deepEqual(map, {
    hips: 'pelvis',
    spine: 'spine_01',
    chest: 'spine_03',
    neck: 'neck_01',
    head: 'Head',
    leftUpperLeg: 'thigh_l',
    leftLowerLeg: 'calf_l',
    leftFoot: 'foot_l',
    rightUpperLeg: 'thigh_r',
    rightLowerLeg: 'calf_r',
    rightFoot: 'foot_r',
    leftUpperArm: 'upperarm_l',
    leftLowerArm: 'lowerarm_l',
    leftHand: 'hand_l',
    rightUpperArm: 'upperarm_r',
    rightLowerArm: 'lowerarm_r',
    rightHand: 'hand_r',
  })
})

test('a VRoid character (J_Bip_ names) without its VRM bone list still matches', () => {
  const vArm = (s: string): Tree => [`J_Bip_${s}_Shoulder`, [`J_Bip_${s}_UpperArm`, [`J_Bip_${s}_LowerArm`, [`J_Bip_${s}_Hand`]]]]
  const vLeg = (s: string): Tree => [`J_Bip_${s}_UpperLeg`, [`J_Bip_${s}_LowerLeg`, [`J_Bip_${s}_Foot`, [`J_Bip_${s}_ToeBase`]]]]
  const tree: Tree = ['Root', ['J_Bip_C_Hips', ['J_Bip_C_Spine', ['J_Bip_C_Chest', ['J_Bip_C_UpperChest', ['J_Bip_C_Neck', ['J_Bip_C_Head']], vArm('L'), vArm('R')]]], vLeg('L'), vLeg('R')]]
  const map = names(matchBones(build(tree)))
  assert.equal(map.hips, 'J_Bip_C_Hips')
  assert.equal(map.spine, 'J_Bip_C_Spine')
  assert.equal(map.chest, 'J_Bip_C_UpperChest')
  assert.equal(map.leftUpperArm, 'J_Bip_L_UpperArm')
  assert.equal(map.rightFoot, 'J_Bip_R_Foot')
})

test('a rig whose legs hang from a body bone, not the hips, is moved from the bone that holds both thighs', () => {
  // three.js's RobotExpressive: legs under "Body", feet as separate control bones under the armature
  const robotArm = (s: string): Tree => [`Shoulder.${s}`, [`UpperArm.${s}`, [`LowerArm.${s}`, [`Palm1.${s}`]]]]
  const tree: Tree = [
    'Bone',
    ['Foot.L'],
    ['Foot.R'],
    ['Body', ['Hips', ['Abdomen', ['Torso', ['Neck', ['Head']], robotArm('L'), robotArm('R')]]], ['UpperLeg.L', ['LowerLeg.L']], ['UpperLeg.R', ['LowerLeg.R']]],
  ]
  const map = names(matchBones(build(tree)))
  assert.equal(map.hips, 'Body')
  assert.equal(map.leftUpperLeg, 'UpperLeg.L')
  assert.equal(map.leftLowerLeg, 'LowerLeg.L')
  assert.equal(map.leftFoot, 'Foot.L')
  assert.equal(map.leftUpperArm, 'UpperArm.L')
  assert.equal(map.leftLowerArm, 'LowerArm.L')
  assert.equal(map.leftHand, undefined)
  assert.equal(map.spine, 'Hips')
  assert.equal(map.chest, 'Torso')
})

test('a skeleton with no recognisable body says what is missing', () => {
  const map = matchBones(build(['Armature', ['Bone', ['Bone.001', ['Bone.002']]]]))
  assert.deepEqual(missingRequired(map), ['hips', 'leftUpperLeg', 'rightUpperLeg'])
})

test('a VRM file names its own bones: VRM 1.0 and 0.x, upper chest preferred for the chest', () => {
  const v1 = { VRMC_vrm: { humanoid: { humanBones: { hips: { node: 3 }, chest: { node: 5 }, upperChest: { node: 6 }, leftHand: { node: 20 }, leftThumbProximal: { node: 21 } } } } }
  assert.deepEqual(vrmHumanBones(v1), { hips: 3, chest: 6, leftHand: 20 })
  const v0 = { VRM: { humanoid: { humanBones: [{ bone: 'hips', node: 1 }, { bone: 'chest', node: 4 }, { bone: 'rightFoot', node: 9 }] } } }
  assert.deepEqual(vrmHumanBones(v0), { hips: 1, chest: 4, rightFoot: 9 })
  assert.equal(vrmHumanBones({}), null)
  assert.equal(vrmHumanBones(undefined), null)
})
