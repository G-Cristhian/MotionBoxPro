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

// Names as three's loaders hand them over: GLTFLoader and FBXLoader delete [ ] . : / from every node name
// (PropertyBinding.sanitizeNodeName), so "mixamorig1:Hips" arrives as "mixamorig1Hips" and "thigh.l" as "thighl".
const sanitize = (tree: Tree): Tree => {
  const [name, ...children] = tree
  return [name.replace(/[[\].:/]/g, ''), ...children.map(sanitize)]
}

test('Mixamo files with a numbered prefix ("mixamorig1:") still match all 17 parts after the loader renames them (scan F11)', () => {
  for (const prefix of ['mixamorig1:', 'mixamorig2:', 'mixamorig:']) {
    const map = names(matchBones(build(sanitize(mixamo(prefix)))))
    assert.equal(Object.keys(map).length, 17, `${prefix}: ${JSON.stringify(map)}`)
    assert.equal(map.leftUpperArm, `${prefix.replace(':', '')}LeftArm`)
  }
})

test('lowercase Blender side endings (".l", ".r") are read as sides after the loader renames them (scan F11)', () => {
  const side = (s: string): Tree[] => [[`upper_arm.${s}`, [`forearm.${s}`, [`hand.${s}`]]], [`thigh.${s}`, [`shin.${s}`, [`foot.${s}`]]]]
  const tree: Tree = ['hips', ['spine', ['chest', ['neck', ['head']], ...side('l').slice(0, 1), ...side('r').slice(0, 1)]], ...side('l').slice(1), ...side('r').slice(1)]
  const map = names(matchBones(build(sanitize(tree))))
  assert.equal(Object.keys(map).length, 17, JSON.stringify(map))
  assert.equal(map.leftUpperLeg, 'thighl')
  assert.equal(map.rightLowerArm, 'forearmr')
})

test('Blender Rigify: each limb is two segments, and the limb starts at the first one, not the ".001" half (scan F3)', () => {
  const seg = (name: string, s: string, child: Tree[]): Tree => [`DEF-${name}.${s}`, [`DEF-${name}.${s}.001`, ...child]]
  const leg = (s: string): Tree => seg('thigh', s, [seg('shin', s, [[`DEF-foot.${s}`, [`DEF-toe.${s}`]]])])
  const arm = (s: string): Tree => [`DEF-shoulder.${s}`, seg('upper_arm', s, [seg('forearm', s, [[`DEF-hand.${s}`]])])]
  const tree: Tree = ['DEF-spine', ['DEF-spine.001', ['DEF-spine.002', ['DEF-spine.003', arm('L'), arm('R')]]], leg('L'), leg('R')]
  for (const t of [tree, sanitize(tree)]) {
    const map = names(matchBones(build(t)))
    const dots = t === tree ? '.' : ''
    assert.equal(map.leftUpperLeg, `DEF-thigh${dots}L`)
    assert.equal(map.leftLowerLeg, `DEF-shin${dots}L`)
    assert.equal(map.leftFoot, `DEF-foot${dots}L`)
    assert.equal(map.rightUpperArm, `DEF-upper_arm${dots}R`)
    assert.equal(map.rightLowerArm, `DEF-forearm${dots}R`)
    assert.equal(map.rightHand, `DEF-hand${dots}R`)
  }
})

test('two neck bones (UE5 mannequin, CMU takes): the chest is the top spine bone, not the lower neck (scan F6)', () => {
  const ue5Arm = (s: string): Tree => [`clavicle_${s}`, [`upperarm_${s}`, [`lowerarm_${s}`, [`hand_${s}`]]]]
  const ue5Leg = (s: string): Tree => [`thigh_${s}`, [`calf_${s}`, [`foot_${s}`]]]
  const ue5: Tree = ['root', ['pelvis', ['spine_01', ['spine_02', ['spine_03', ['spine_04', ['spine_05', ['neck_01', ['neck_02', ['head']]], ue5Arm('l'), ue5Arm('r')]]]]], ue5Leg('l'), ue5Leg('r')]]
  const a = names(matchBones(build(ue5)))
  assert.equal(a.spine, 'spine_01')
  assert.equal(a.chest, 'spine_05')
  assert.equal(a.neck, 'neck_02')
  const cmuArm = (s: string): Tree => [`${s}Shoulder`, [`${s}Arm`, [`${s}ForeArm`, [`${s}Hand`]]]]
  const cmuLeg = (s: string): Tree => [`${s}UpLeg`, [`${s}Leg`, [`${s}Foot`]]]
  const cmu: Tree = ['Hips', ['LowerBack', ['Spine', ['Spine1', ['Neck', ['Neck1', ['Head']]], cmuArm('Left'), cmuArm('Right')]]], cmuLeg('Left'), cmuLeg('Right')]
  const b = names(matchBones(build(cmu)))
  assert.equal(b.spine, 'LowerBack')
  assert.equal(b.chest, 'Spine1')
})

test("CMU's ASF-style joint names (lfemur, ltibia, lhumerus) are understood (scan F9)", () => {
  const leg = (s: string): Tree => [`${s}hipjoint`, [`${s}femur`, [`${s}tibia`, [`${s}foot`, [`${s}toes`]]]]]
  const arm = (s: string): Tree => [`${s}clavicle`, [`${s}humerus`, [`${s}radius`, [`${s}wrist`, [`${s}hand`]]]]]
  const tree: Tree = ['root', leg('l'), leg('r'), ['lowerback', ['upperback', ['thorax', ['lowerneck', ['upperneck', ['head']]], arm('l'), arm('r')]]]]
  const map = names(matchBones(build(tree)))
  assert.equal(map.hips, 'root')
  assert.equal(map.leftUpperLeg, 'lfemur')
  assert.equal(map.leftLowerLeg, 'ltibia')
  assert.equal(map.leftFoot, 'lfoot')
  assert.equal(map.rightUpperArm, 'rhumerus')
  assert.equal(map.rightLowerArm, 'rradius')
  assert.equal(map.neck, 'upperneck')
  assert.equal(map.chest, 'thorax')
})

test('an unknown prefix word ("Character1_", "rig/") is skipped, a known whole name is not shortened (scan F9)', () => {
  const arm = (p: string, s: string): Tree => [`${p}${s}Arm`, [`${p}${s}ForeArm`, [`${p}${s}Hand`]]]
  const leg = (p: string, s: string): Tree => [`${p}${s}UpLeg`, [`${p}${s}Leg`, [`${p}${s}Foot`]]]
  for (const p of ['Character1_', 'rig/', 'Armature_Skel_']) {
    const tree: Tree = [`${p}Hips`, [`${p}Spine`, [`${p}Chest`, [`${p}Neck`, [`${p}Head`]], arm(p, 'Left'), arm(p, 'Right')]], leg(p, 'Left'), leg(p, 'Right')]
    const map = names(matchBones(build(tree)))
    assert.equal(Object.keys(map).length, 17, `${p}: ${JSON.stringify(map)}`)
    assert.equal(map.leftUpperArm, `${p}LeftArm`, p)
    assert.equal(map.leftLowerArm, `${p}LeftForeArm`, p)
  }
})

test('a leg of two same-named bones (Blender extrude: Leg.L, then Leg.L.001) is thigh then shin (fix check R1)', () => {
  const leg = (s: string): Tree => [`Leg.${s}`, [`Leg.${s}.001`, [`Foot.${s}`]]]
  const tree: Tree = ['Hips', ['Spine', ['Chest', ['Neck', ['Head']]]], leg('L'), leg('R')]
  for (const t of [tree, sanitize(tree)]) {
    const map = names(matchBones(build(t)))
    const dot = t === tree ? '.' : ''
    assert.equal(map.leftUpperLeg, `Leg${dot}L`)
    assert.equal(map.leftLowerLeg, `Leg${dot}L${dot}001`)
    assert.equal(map.hips, 'Hips')
  }
})
