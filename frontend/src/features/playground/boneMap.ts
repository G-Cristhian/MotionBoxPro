// Which bone of a skeleton plays which part of the body. Both sides of the playground use it: the take
// (.bvh) and the character dropped on the page. Matching is by name first, for the common naming styles
// (this pipeline's H36M names, Mixamo, Unreal and Quaternius, VRoid, Blender's .L / .R), then by shape:
// a hand's parent is the forearm, a foot's parent the shin, and so on. VRM characters name their bones in
// the file itself (VRM 1.0 humanoid.md, "humanBones"), so those skip the guessing. Tested in
// test/boneMap.test.ts.

/** The body parts the playground moves. The pipeline's skeleton has these and no fingers or toes. */
export const SLOTS = [
  'hips',
  'spine',
  'chest',
  'neck',
  'head',
  'leftUpperLeg',
  'leftLowerLeg',
  'leftFoot',
  'rightUpperLeg',
  'rightLowerLeg',
  'rightFoot',
  'leftUpperArm',
  'leftLowerArm',
  'leftHand',
  'rightUpperArm',
  'rightLowerArm',
  'rightHand',
] as const

export type Slot = (typeof SLOTS)[number]

export const SLOT_LABEL: Record<Slot, string> = {
  hips: 'Hips',
  spine: 'Lower spine',
  chest: 'Chest',
  neck: 'Neck',
  head: 'Head',
  leftUpperLeg: 'Left thigh',
  leftLowerLeg: 'Left shin',
  leftFoot: 'Left foot',
  rightUpperLeg: 'Right thigh',
  rightLowerLeg: 'Right shin',
  rightFoot: 'Right foot',
  leftUpperArm: 'Left upper arm',
  leftLowerArm: 'Left forearm',
  leftHand: 'Left hand',
  rightUpperArm: 'Right upper arm',
  rightLowerArm: 'Right forearm',
  rightHand: 'Right hand',
}

/**
 * The slot whose bone the given slot points at: the direction from a bone to this one is the way the
 * limb points. Hips, hands, feet and the head have none (they are only turned, never re-aimed).
 */
export const AIM_AT: Partial<Record<Slot, Slot[]>> = {
  spine: ['chest', 'neck'],
  chest: ['neck', 'head'],
  neck: ['head'],
  leftUpperLeg: ['leftLowerLeg'],
  leftLowerLeg: ['leftFoot'],
  rightUpperLeg: ['rightLowerLeg'],
  rightLowerLeg: ['rightFoot'],
  leftUpperArm: ['leftLowerArm'],
  leftLowerArm: ['leftHand'],
  rightUpperArm: ['rightLowerArm'],
  rightLowerArm: ['rightHand'],
}

/** The slot a slot's bone hangs from in a normal skeleton (used to keep detached bones attached). */
export const SLOT_PARENT: Partial<Record<Slot, Slot>> = {
  spine: 'hips',
  chest: 'spine',
  neck: 'chest',
  head: 'neck',
  leftUpperLeg: 'hips',
  leftLowerLeg: 'leftUpperLeg',
  leftFoot: 'leftLowerLeg',
  rightUpperLeg: 'hips',
  rightLowerLeg: 'rightUpperLeg',
  rightFoot: 'rightLowerLeg',
  leftUpperArm: 'chest',
  leftLowerArm: 'leftUpperArm',
  leftHand: 'leftLowerArm',
  rightUpperArm: 'chest',
  rightLowerArm: 'rightUpperArm',
  rightHand: 'rightLowerArm',
}

/** The least a skeleton needs before the playground will move it. */
export const REQUIRED_SLOTS: Slot[] = ['hips', 'leftUpperLeg', 'rightUpperLeg']

/** What the matcher needs from a bone: three's Bone and Object3D fit, and so do plain test objects. */
export interface BoneLike {
  name: string
  parent: BoneLike | null
}

export type BoneMap<B extends BoneLike = BoneLike> = Partial<Record<Slot, B>>

type Side = 'left' | 'right' | null

// Prefixes that carry no meaning: Mixamo's "mixamorig:", VRoid's "J_Bip_C_", Blender's "DEF-"
const NOISE_TOKENS = new Set(['mixamorig', 'j', 'bip', 'c', 'def', 'org', 'armature', 'bip01', 'b', 'jnt', 'bn', 'sk'])
// Bones that are never one of the slots, whatever else their name says
const SKIP_TOKENS = new Set(['end', 'top', 'leaf', 'tip', 'nub', 'twist', 'roll', 'ik', 'pole', 'target', 'ctrl', 'control', 'helper', 'thumb', 'index', 'middle', 'ring', 'pinky', 'little', 'finger', 'toe', 'toes', 'ball', 'eye', 'jaw', 'tongue', 'hair', 'breast', 'bust'])

/** "mixamorig:LeftUpLeg" -> ["mixamorig", "left", "up", "leg"]; "thigh_l" -> ["thigh", "l"]; "Foot.L" -> ["foot", "l"]. */
export function nameTokens(name: string): string[] {
  return (
    name
      // camelCase, letters-then-digits and digits-then-letters become separate words: LeftForeArm -> Left Fore Arm,
      // Spine1 -> Spine 1, and "mixamorig1Hips" (three's loaders delete the ":" of "mixamorig1:Hips") -> mixamorig 1 Hips
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-zA-Z])(\d)/g, '$1 $2')
      .replace(/(\d)([a-zA-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .flatMap(splitGluedSide)
  )
}

/**
 * A side letter glued to a body word: "thighl" (three's loaders turn Blender's "thigh.l" into it) -> thigh, l;
 * "lfemur" (CMU motion files) -> l, femur. Only when the rest is a word the matcher knows, so "shoulder" stays
 * whole.
 */
function splitGluedSide(token: string): string[] {
  if (token.length > 3 && (token.endsWith('l') || token.endsWith('r')) && BODY_WORDS.has(token.slice(0, -1))) return [token.slice(0, -1), token.slice(-1)]
  if (token.length > 3 && (token.startsWith('l') || token.startsWith('r')) && BODY_WORDS.has(token.slice(1))) return [token[0], token.slice(1)]
  return [token]
}

const SIDE_TOKENS = ['left', 'right', 'l', 'r', 'lf', 'rt']

/** Which side a bone is on, from its name, or null for the middle of the body. */
export function sideOf(name: string): Side {
  const tokens = nameTokens(name)
  if (tokens.includes('left') || tokens.includes('l') || tokens.includes('lf')) return 'left'
  if (tokens.includes('right') || tokens.includes('r') || tokens.includes('rt')) return 'right'
  return null
}

/**
 * The name with side words, noise prefixes and numbers taken out: "mixamorig:LeftUpLeg" -> "upleg". A name
 * the matcher does not know whole drops leading words until it does: "Character1_Hips" and "rig/Hip" -> "hips"
 * and "hip". A name it knows whole is never shortened ("ForeArm" stays "forearm", not "arm").
 */
function core(name: string): string {
  const words = nameTokens(name).filter((t) => !NOISE_TOKENS.has(t) && !SIDE_TOKENS.includes(t) && !/^\d+$/.test(t))
  const whole = words.join('')
  if (KNOWN_CORES.has(whole)) return whole
  for (let i = 1; i < words.length; i++) {
    const rest = words.slice(i).join('')
    if (KNOWN_CORES.has(rest)) return rest
  }
  return whole
}

function skipped(name: string): boolean {
  return nameTokens(name).some((t) => SKIP_TOKENS.has(t))
}

// For each kind of bone, the core names that mean it, best first. Order matters where one name has two
// meanings: "shoulder" is this pipeline's upper arm but Mixamo's collarbone, so "arm" wins when both exist,
// and the shape check below settles the rest.
// CMU's ASF-style names (femur, tibia, humerus, radius, upperneck) are here too.
const KINDS = {
  hips: ['hips', 'pelvis', 'hip'],
  neck: ['neck', 'upperneck', 'lowerneck'],
  head: ['head'],
  upperLeg: ['upleg', 'upperleg', 'thigh', 'legupper', 'hip', 'femur'],
  lowerLeg: ['leg', 'lowerleg', 'calf', 'shin', 'knee', 'leglower', 'tibia'],
  foot: ['foot', 'ankle'],
  upperArm: ['arm', 'upperarm', 'armupper', 'shoulder', 'humerus'],
  lowerArm: ['forearm', 'lowerarm', 'armlower', 'elbow', 'radius'],
  hand: ['hand', 'wrist'],
} as const

const KNOWN_CORES = new Set<string>(Object.values(KINDS).flat())
// single words a side letter may be glued to (see splitGluedSide)
const BODY_WORDS = new Set<string>([...KNOWN_CORES, 'upper', 'lower', 'fore', 'up', 'clavicle', 'collar', 'toe', 'toes', 'finger', 'thumb', 'hipjoint'])

type Kind = keyof typeof KINDS

function depth(bone: BoneLike): number {
  let d = 0
  for (let p = bone.parent; p; p = p.parent) d++
  return d
}

export function isAncestor(ancestor: BoneLike, bone: BoneLike): boolean {
  for (let p = bone.parent; p; p = p.parent) if (p === ancestor) return true
  return false
}

/** Bones whose name means `kind` on this side, best name first, then nearest the root. */
function candidates<B extends BoneLike>(bones: B[], kind: Kind, side: Side): B[] {
  const names = KINDS[kind] as readonly string[]
  return bones
    .filter((b) => !skipped(b.name) && sideOf(b.name) === side && names.includes(core(b.name)))
    .sort((a, b) => names.indexOf(core(a.name)) - names.indexOf(core(b.name)) || depth(a) - depth(b))
}

/** The nearest ancestor of `bone` among `among`, or null. */
function nearestAncestor<B extends BoneLike>(bone: B, among: B[]): B | null {
  for (let p = bone.parent; p; p = p.parent) {
    const hit = among.find((b) => b === p)
    if (hit) return hit
  }
  return null
}

/**
 * The top of a run of bones with the same name and side: Blender Rigify splits each limb in two (DEF-thigh.L,
 * then DEF-thigh.L.001 under it), and the limb starts at the first.
 */
function topOfRun<B extends BoneLike>(bone: B | null, among: B[]): B | null {
  if (!bone) return null
  let top = bone
  for (;;) {
    const up = among.find((b) => b === top.parent)
    if (!up || core(up.name) !== core(top.name) || sideOf(up.name) !== sideOf(top.name)) return top
    top = up
  }
}

/** The nearest bone above `bone` that is not a twist or helper bone, within `bones`. */
function realParent<B extends BoneLike>(bone: B, bones: B[]): B | null {
  const set = new Set<BoneLike>(bones)
  for (let p = bone.parent; p; p = p.parent) if (set.has(p) && !skipped(p.name)) return p as B
  return null
}

function lowestCommonAncestor<B extends BoneLike>(a: B, b: B, bones: B[]): B | null {
  const set = new Set<BoneLike>(bones)
  const above = new Set<BoneLike>()
  for (let p: BoneLike | null = a; p; p = p.parent) above.add(p)
  for (let p: BoneLike | null = b; p; p = p.parent) if (above.has(p) && set.has(p)) return p as B
  return null
}

/** One limb (arm or leg) on one side: matched by name, then filled in and checked by shape. */
function limb<B extends BoneLike>(bones: B[], side: 'left' | 'right', kinds: [Kind, Kind, Kind]): [B | null, B | null, B | null] {
  const [upperKind, lowerKind, endKind] = kinds
  const ends = candidates(bones, endKind, side)
  const lowers = candidates(bones, lowerKind, side)
  const uppers = candidates(bones, upperKind, side)

  // the end (hand or foot): the one nearest the root; a hand bone that a forearm leads to is best
  let end: B | null = ends.find((e) => lowers.some((l) => isAncestor(l, e))) ?? ends[0] ?? null
  // the middle (forearm or shin): the one above the end if any, else the best by name
  // Rigify's shin, shin.001: the shin starts at the first segment, but only when a thigh sits above that run;
  // a leg built as Leg.L then Leg.L.001 (Blender's default extrude names) is thigh then shin, not one long shin
  const nearestLower = (end && nearestAncestor(end, lowers)) ?? lowers[0] ?? null
  const runTop = topOfRun(nearestLower, lowers)
  let lower: B | null = (runTop && uppers.some((u) => isAncestor(u, runTop)) ? runTop : nearestLower) ?? (end ? realParent(end, bones) : null)
  // the top (upper arm or thigh): the one above the middle, nearest first ("arm" over "shoulder")
  let upper: B | null =
    topOfRun((lower && nearestAncestor(lower, uppers)) ?? uppers.find((u) => !lower || !isAncestor(lower, u)) ?? null, uppers) ?? (lower ? realParent(lower, bones) : null)
  // a middle with no name match but a known top and end: whatever sits between them
  if (!lower && end && upper) lower = realParent(end, bones)
  if (upper && lower && upper === lower) upper = realParent(lower, bones)
  if (end && lower && end === lower) end = null
  return [upper, lower, end]
}

/**
 * Matches every slot it can. Bones are any skeleton's bones (each with its parent). Returns the bone for
 * each matched slot; slots it could not match are left out.
 */
export function matchBones<B extends BoneLike>(bones: B[]): BoneMap<B> {
  const map: BoneMap<B> = {}
  const [lUpLeg, lLeg, lFoot] = limb(bones, 'left', ['upperLeg', 'lowerLeg', 'foot'])
  const [rUpLeg, rLeg, rFoot] = limb(bones, 'right', ['upperLeg', 'lowerLeg', 'foot'])
  const [lUpArm, lArm, lHand] = limb(bones, 'left', ['upperArm', 'lowerArm', 'hand'])
  const [rUpArm, rArm, rHand] = limb(bones, 'right', ['upperArm', 'lowerArm', 'hand'])
  const set = (slot: Slot, bone: B | null | undefined) => {
    if (bone) map[slot] = bone
  }
  set('leftUpperLeg', lUpLeg)
  set('leftLowerLeg', lLeg)
  set('leftFoot', lFoot)
  set('rightUpperLeg', rUpLeg)
  set('rightLowerLeg', rLeg)
  set('rightFoot', rFoot)
  set('leftUpperArm', lUpArm)
  set('leftLowerArm', lArm)
  set('leftHand', lHand)
  set('rightUpperArm', rUpArm)
  set('rightLowerArm', rArm)
  set('rightHand', rHand)

  // hips: by name; but whatever moves the whole body must carry both thighs, so when the named bone does not
  // (a rig whose legs hang from a "Body" bone beside its "Hips"), the bone that holds both thighs takes over
  let hips: B | null = candidates(bones, 'hips', null)[0] ?? null
  if (lUpLeg && rUpLeg) {
    const both = lowestCommonAncestor(lUpLeg, rUpLeg, bones)
    if (!hips || !isAncestor(hips, lUpLeg) || !isAncestor(hips, rUpLeg)) hips = both ?? hips
  }
  set('hips', hips)

  const head = candidates(bones, 'head', null)[0] ?? null
  const necks = candidates(bones, 'neck', null)
  // the neck nearest the head (a rig may have neck_01 and neck_02)
  const neck = (head && nearestAncestor(head, necks)) ?? necks[0] ?? (head ? realParent(head, bones) : null)
  set('head', head)
  set('neck', neck)

  // the spine: every bone from just above the hips up to just below the lowest neck bone, whatever its name
  // (a rig with neck_01 and neck_02 keeps both out of the spine, so the chest is the top spine bone)
  let neckBase: B | null = neck
  while (neckBase && necks.some((n) => n === neckBase!.parent)) neckBase = neckBase.parent as B
  const top = neckBase ?? head ?? (lUpArm && rUpArm ? lowestCommonAncestor(lUpArm, rUpArm, bones) : null)
  if (hips && top && isAncestor(hips, top)) {
    const chain: B[] = []
    const set2 = new Set<BoneLike>(bones)
    for (let p = top.parent; p && p !== hips; p = p.parent) if (set2.has(p) && !skipped(p.name)) chain.unshift(p as B)
    // with no neck the top itself is the chest (the bone both arms hang from)
    if (!neck && !head) chain.push(top)
    if (chain.length >= 1) set('spine', chain[0])
    if (chain.length >= 2) set('chest', chain[chain.length - 1])
  }
  return map
}

// VRM's names for the humanoid bones (VRM 1.0 humanoid.md; VRM 0.x uses the same names)
const VRM_SLOT: Record<string, Slot> = {
  hips: 'hips',
  spine: 'spine',
  neck: 'neck',
  head: 'head',
  leftUpperLeg: 'leftUpperLeg',
  leftLowerLeg: 'leftLowerLeg',
  leftFoot: 'leftFoot',
  rightUpperLeg: 'rightUpperLeg',
  rightLowerLeg: 'rightLowerLeg',
  rightFoot: 'rightFoot',
  leftUpperArm: 'leftUpperArm',
  leftLowerArm: 'leftLowerArm',
  leftHand: 'leftHand',
  rightUpperArm: 'rightUpperArm',
  rightLowerArm: 'rightLowerArm',
  rightHand: 'rightHand',
}

/**
 * The bone list a VRM file names, as node indices: VRM 1.0 (`VRMC_vrm.humanoid.humanBones`, an object of
 * { node }) or VRM 0.x (`VRM.humanoid.humanBones`, a list of { bone, node }). The chest slot takes
 * upperChest when there is one, else chest. Null when the file is not VRM.
 */
export function vrmHumanBones(extensions: unknown): Partial<Record<Slot, number>> | null {
  const ext = (extensions ?? {}) as Record<string, unknown>
  const pairs: [string, number][] = []
  const v1 = (ext.VRMC_vrm as { humanoid?: { humanBones?: Record<string, { node?: number }> } } | undefined)?.humanoid?.humanBones
  const v0 = (ext.VRM as { humanoid?: { humanBones?: { bone?: string; node?: number }[] } } | undefined)?.humanoid?.humanBones
  if (v1 && typeof v1 === 'object') {
    for (const [bone, value] of Object.entries(v1)) if (typeof value?.node === 'number') pairs.push([bone, value.node])
  } else if (Array.isArray(v0)) {
    for (const entry of v0) if (typeof entry?.bone === 'string' && typeof entry.node === 'number') pairs.push([entry.bone, entry.node])
  } else {
    return null
  }
  const out: Partial<Record<Slot, number>> = {}
  for (const [bone, node] of pairs) {
    const slot = VRM_SLOT[bone]
    if (slot) out[slot] = node
  }
  const named = new Map(pairs)
  const chest = named.get('upperChest') ?? named.get('chest')
  if (chest !== undefined) out.chest = chest
  return out
}

/** The slots a map is missing, of the ones the playground needs before it can play. */
export function missingRequired(map: BoneMap): Slot[] {
  return REQUIRED_SLOTS.filter((s) => !map[s])
}
