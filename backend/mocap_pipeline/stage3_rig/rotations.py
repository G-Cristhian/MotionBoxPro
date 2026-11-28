# Based on video2bvh (github.com/KevinLTT/video2bvh), bvh_skeleton/h36m_skeleton.py (pose2euler: each joint's
# orientation built from two directions in the pose, local = parent^-1 x global, Euler angles in ZXY order) and
# bvh_skeleton/math3d.py (dcm_from_axis). Changed for our data: Y-up instead of Z-up, the rotation maths done with
# scipy's standard rotations instead of math3d's left-handed quaternions, and vectorised over all frames.
#
# video2bvh is MIT licensed:
#   Copyright (c) 2020 KevinLTT
#   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
#   documentation files (the "Software"), to deal in the Software without restriction, including without limitation
#   the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
#   to permit persons to whom the Software is furnished to do so, subject to the following conditions:
#   The above copyright notice and this permission notice shall be included in all copies or substantial portions
#   of the Software.
#   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
#   THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
#   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
#   CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
#   DEALINGS IN THE SOFTWARE.
"""
Stage 3b: positions -> joint rotations.

Rig files store, per frame, how each joint is ROTATED relative to its parent
plus the root's position. This is the hardest part of stage 3.

Input : rig joint positions (F, R, 3) and the rest pose offsets.
Output: root position (F, 3), local rotations per joint per frame, and which were held.

How (video2bvh's approach): every joint's orientation is built from two
directions measured in the pose, e.g. the hips from the hip line (left/right)
and the spine (up). The T-pose has every joint frame equal to the identity,
so that measured frame IS the joint's world rotation. Joints whose only child
is an End Site would copy their parent's rotation; the ankles and wrists are
measured instead (DETAIL_RULES):

Feet: the ankle's orientation comes from the heel-to-toe direction (its z
axis, forward in the T-pose) and the shin (its y axis, knee above ankle), so
the foot points and flexes.
Hands: the wrist's orientation comes from the wrist-to-knuckles direction
(its x axis, along the arm in the T-pose) and the palm's width, pinky to
index (its z axis: forward in the T-pose, palms down, thumbs forward). The
forearm's twist then comes from the palm too (PALM_RULES), so turning the
palm turns the forearm and the wrist only bends. The wrist is solved like a
limb (HAND_RULES): its direction exactly, its twist from the palm. With the
smooth roll the forearm and the hand follow the palm config.PALM_PULL of the
way each frame rather than at once, and keep its twist through frames with
no usable palm, because MediaPipe's index and pinky points are noisy enough
to flip the forearm and spin the hand between frames; a palm narrower than
config.PALM_MIN_WIDTH of its median width counts as not seen. RTMPose's body model has no
hand points, so its hands keep copying the forearm.
Head: a joint at the centre of the ears, its orientation from the ear line
(x, right to left) and the nose (z, forward), relative to the Neck. No
correction for the nose sitting below the ears: on the real three-iPhone
take of 14 November 2026 (RTMPose) the nose sat a median 5 degrees above the
line square to the neck, so the head reads level when looking ahead.
A frame without the detail points copies the parent's rotation, as before
these joints were measured, fading into it and back out over
config.DETAIL_FADE_FRAMES frames instead of snapping (Gianni, 2026-11-26,
"1a"), and solve_rotations says which frames; a frame
where they are seen but give no direction (on one point, or the foot along
the shin) keeps the previous rotation like any unsolvable joint.

Limbs (upper arms, forearms, thighs, shins) are different: the bone gives
their direction, but the twist (roll) about the bone can't be measured from
joint positions. The old video2bvh rule took it from body up (arms) or the
hip line (legs) and switched to another direction where the bone lined up
with that one, so the twist flipped by up to 180 degrees as an arm passed
straight down (issue #88) or a leg reached the hip line (#123 part 3). Now
the twist comes from one of two methods (the `roll` setting, config.ROLL):
the natural roll ("per-frame": the smallest turn from the T-pose direction,
relative to the parent) or that roll approached smoothly ("smooth": the
previous frame's twist carried forward in world coordinates with the
smallest turn that follows the bone, pulled config.ROLL_PULL of the way
toward the natural roll each frame). Both are still a guess at the real
twist; they only stop the flips. The smooth twist is carried in the world,
not in the parent's frame (Gianni, 2026-11-26, "3 a"): the torso's measured
orientation comes from two shoulder points and jitters, and a twist carried
in its frame passes that jitter into the arms. The cost: an arm held still
on a spinning body trails the body's turn (about 34 degrees at half a turn
a second with a 15% pull); once the spin stops the upper arm catches up
within about half a second and the forearm, read against the upper arm,
within about a second.

A frame where a joint's directions can't define an orientation (a bone of
zero length, or every candidate secondary direction parallel to the primary,
as when a shoulder triangulated metres away drags the shoulder line and the
neck onto one line) keeps that joint's previous rotation, or the rest pose
before its first solvable frame. solve_rotations says which frames.
"""
from __future__ import annotations

from typing import NamedTuple

import numpy as np

from .. import config
from ..joints import RIG_END_SITES, RIG_JOINTS, RIG_PARENTS

AXES = {"x": 0, "y": 1, "z": 2}

# joint -> (primary axis, its direction), (secondary axis, its direction)
# a direction is (to, from): the vector from joint `from` to joint `to`
# (video2bvh's choices, in Y-up: +X performer's left, +Y up)
FRAME_RULES = {
    "Hip":           (("x", ("LeftHip", "RightHip")), ("y", ("Spine", "Hip"))),
    "Spine":         (("y", ("Thorax", "Spine")), ("x", ("LeftHip", "RightHip"))),
    "Thorax":        (("x", ("LeftShoulder", "RightShoulder")), ("y", ("Neck", "Thorax"))),
    "Neck":          (("y", ("Head", "Neck")), ("x", ("LeftShoulder", "RightShoulder"))),
}
# secondary direction to use when the rule's own lines up with the primary. The
# default (body forward for a "y" secondary, body up for an "x" one) is no use for
# these two: the Neck's primary IS body up (Head - Neck and Neck - Thorax are both
# the shoulder centre to ear centre line, joints.RIG_JOINT_SOURCES), and the
# Spine's primary is close to it whenever the performer is upright. The other
# side of the body gives them a left/right direction instead.
FALLBACK_SECONDARY = {
    "Spine": ("LeftShoulder", "RightShoulder"),
    "Neck":  ("LeftHip", "RightHip"),
}
# limb joint -> (bone axis, its direction): the axis that follows the bone, as in
# video2bvh, pointing the way the T-pose has it (+X performer's left, +Y up), so
# the right arm's x axis points from the elbow to the shoulder and each leg's y
# axis from the knee to the hip. The twist about it comes from the roll method.
LIMB_RULES = {
    "RightHip":      ("y", ("RightHip", "RightKnee")),
    "RightKnee":     ("y", ("RightKnee", "RightAnkle")),
    "LeftHip":       ("y", ("LeftHip", "LeftKnee")),
    "LeftKnee":      ("y", ("LeftKnee", "LeftAnkle")),
    "LeftShoulder":  ("x", ("LeftElbow", "LeftShoulder")),
    "LeftElbow":     ("x", ("LeftWrist", "LeftElbow")),
    "RightShoulder": ("x", ("RightShoulder", "RightElbow")),
    "RightElbow":    ("x", ("RightElbow", "RightWrist")),
}
ROLL_METHODS = ("smooth", "per-frame")
# joints measured from detail points (joints.RIG_DETAIL_SOURCES), same form as
# FRAME_RULES; where those points are missing the joint copies its parent.
# Ankle: z (forward in the T-pose) from heel to toe, y from the ankle up the shin.
# Wrist: x along the hand like the forearm (so the right hand's points from the
# knuckles to the wrist), z across the palm from pinky to index.
# Head: x along the ear line, z from the centre of the ears toward the nose.
DETAIL_RULES = {
    "RightAnkle": (("z", ("RightToe", "RightHeel")), ("y", ("RightKnee", "RightAnkle"))),
    "LeftAnkle":  (("z", ("LeftToe", "LeftHeel")), ("y", ("LeftKnee", "LeftAnkle"))),
    "LeftWrist":  (("x", ("LeftKnuckles", "LeftWrist")), ("z", ("LeftIndex", "LeftPinky"))),
    "RightWrist": (("x", ("RightWrist", "RightKnuckles")), ("z", ("RightIndex", "RightPinky"))),
    "Head":       (("x", ("LeftEar", "RightEar")), ("z", ("Nose", "Head"))),
}
FOOT_RULES = {n: DETAIL_RULES[n] for n in ("RightAnkle", "LeftAnkle")}
HAND_RULES = {n: DETAIL_RULES[n] for n in ("LeftWrist", "RightWrist")}
# limb joint -> (axis, direction) that measures its twist where the points are
# seen: the forearm's z axis follows the palm's width, as the wrist's does
PALM_RULES = {
    "LeftElbow":  ("z", ("LeftIndex", "LeftPinky")),
    "RightElbow": ("z", ("RightIndex", "RightPinky")),
}
# below this |sin| between primary and secondary (about 11.5 degrees) the
# secondary is treated as parallel, too unreliable to fix the joint's twist
PARALLEL_SIN = 0.2


def _normalize(v):
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)

def _frame_from_axes(primary_axis, primary, secondary_axis, secondary, fallback):
    """
    Rotation matrices (F, 3, 3) whose columns are the joint's x, y, z axes:
    the primary axis points exactly along `primary`, the secondary axis as
    close to `secondary` as possible (video2bvh's dcm_from_axis). Where the
    two are nearly parallel (e.g. an arm raised straight up), `fallback` is
    used as the secondary direction instead.
    Returns (R, solved): solved (F,) is False where the fallback is no better
    (also parallel, or zero length, or `primary` itself has no length); R on
    those frames is not a rotation and must not be used.
    """
    a = _normalize(primary)

    def usable(direction):
        # a zero-length or NaN direction fails too: its cross product is 0 or NaN
        return np.linalg.norm(np.cross(a, _normalize(direction)), axis=-1) >= PARALLEL_SIN

    own = usable(secondary)
    solved = own | usable(fallback)
    s = np.where(own[:, None], _normalize(secondary), _normalize(fallback))

    i, j = AXES[primary_axis], AXES[secondary_axis]
    k = 3 - i - j

    # third axis from the right-hand rule, then make the secondary exactly perpendicular
    sign = 1.0 if (j - i) % 3 == 1 else -1.0      # x->y, y->z, z->x are the positive order

    c = _normalize(sign * np.cross(a, s))
    b = _normalize(sign * np.cross(c, a))
    R = np.empty(a.shape[:-1] + (3, 3))
    R[..., :, i], R[..., :, j], R[..., :, k] = a, b, c

    return R, solved


def _hold(matrices, solved):
    """
    (F, 3, 3) rotation matrices with every frame that wasn't solved replaced by the
    last solved frame before it, or the identity (rest pose) if there is none.
    """
    frames = np.arange(len(solved))
    last = np.maximum.accumulate(np.where(solved, frames, -1))

    return np.where((last >= 0)[:, None, None], matrices[np.maximum(last, 0)], np.eye(3))


def bone_rotation(rest_direction, current_direction):
    """
    Smallest rotation (3x3) taking one unit vector onto another: axis = cross
    product, angle = arccos of the dot product; handles the parallel and
    opposite cases.
    """
    a = _normalize(np.asarray(rest_direction, dtype=float))
    b = _normalize(np.asarray(current_direction, dtype=float))
    axis = np.cross(a, b)
    s, c = np.linalg.norm(axis), float(np.dot(a, b))

    if s < 1e-9:
        if c > 0:
            return np.eye(3)
        
        # opposite: half a turn about any axis perpendicular to a
        perp = np.cross(a, [1.0, 0.0, 0.0] if abs(a[0]) < 0.9 else [0.0, 1.0, 0.0])
        perp = _normalize(perp)

        return 2 * np.outer(perp, perp) - np.eye(3)
    
    k = axis / s
    K = np.array([[0, -k[2], k[1]], [k[2], 0, -k[0]], [-k[1], k[0], 0]])
    return np.eye(3) + s * K + (1 - c) * K @ K


def _swing(rest_axis, directions):
    """
    bone_rotation for every frame: (F, 3, 3) smallest rotations taking the unit
    axis `rest_axis` onto each of `directions` (F, 3, unit length).
    """
    e = np.asarray(rest_axis, dtype=float)
    d = _normalize(directions)
    axis = np.cross(e, d)
    s = np.linalg.norm(axis, axis=-1)
    c = d @ e
    k = axis / np.maximum(s, 1e-12)[:, None]
    K = np.zeros(d.shape[:-1] + (3, 3))
    K[:, 0, 1], K[:, 0, 2], K[:, 1, 2] = -k[:, 2], k[:, 1], -k[:, 0]
    K[:, 1, 0], K[:, 2, 0], K[:, 2, 1] = k[:, 2], -k[:, 1], k[:, 0]
    R = np.eye(3) + s[:, None, None] * K + (1 - c)[:, None, None] * (K @ K)
    near = s < 1e-9                       # parallel or opposite: the scalar version decides
    for f in np.flatnonzero(near):
        R[f] = bone_rotation(e, d[f])
    return R


def _turn_about(axis, angle):
    """Rotation matrix for `angle` radians about the unit vector `axis` (Rodrigues)."""
    K = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
    return np.eye(3) + np.sin(angle) * K + (1 - np.cos(angle)) * K @ K


def _limb_local(parent_world, bone, bone_axis, roll, pull, twist=None, twist_pull=None):
    """
    Local rotations (F, 3, 3) of one limb joint relative to its parent, and
    solved (F,): False where the bone has no direction (zero length or NaN),
    which keep the previous frame's rotation (the rest pose before the first
    solved frame).

    The bone's direction in the parent's frame fixes the joint's bone axis
    (`bone_axis`, "x" or "y"); `roll` decides the twist about it:
      "per-frame": natural roll, the smallest turn from the T-pose axis onto
                   the bone in the parent's frame (bone_rotation), frame by
                   frame.
      "smooth":    in world coordinates, the previous frame's rotation turned
                   by the smallest turn from the previous bone direction onto
                   this one, then turned about the bone by `pull` of the angle
                   between its twist and the natural one. The first solved
                   frame starts at the natural roll. Carried in the world, so
                   jitter in the parent's measured orientation does not pass
                   into the limb's twist; a limb held still on a turning
                   parent trails it and catches up (module docstring).
    twist, if given, is (axis, directions (F, 3) in world coordinates): on
    frames where that direction is seen and not along the bone, the twist is
    measured (that axis as close to it as the bone allows). "per-frame" uses
    it as it is; "smooth" pulls toward it by `twist_pull` (config.PALM_PULL
    when None) instead of `pull`, so a noisy measurement cannot flip the limb
    between frames. On frames without a measurement after the first one,
    "smooth" pulls by `pull` toward the last measured twist relative to the
    parent, turned onto the bone's current direction, rather than toward the
    natural roll (which would drift away and back) or toward nothing (which
    lets the twist corkscrew while the bone moves in loops); before the first
    measurement, and for limbs never measured, it pulls toward the natural
    roll as usual.
    """
    if twist_pull is None:
        twist_pull = config.PALM_PULL
    i = AXES[bone_axis]
    ref = 1 if i == 0 else 0                  # the axis whose direction measures the twist
    rest = np.eye(3)[i]
    local_bone = np.einsum("fji,fj->fi", parent_world, bone)     # parent^T x bone
    length = np.linalg.norm(local_bone, axis=-1)
    solved = np.isfinite(length) & (length > 1e-9)
    d = np.where(solved[:, None], local_bone, rest) / np.where(solved, length, 1.0)[:, None]
    natural = _swing(rest, d)
    measured = np.zeros(len(d), dtype=bool)
    if twist is not None:
        axis, direction = twist
        local_direction = np.einsum("fji,fj->fi", parent_world, direction)
        nowhere = np.full_like(d, np.nan)
        exact, measured = _frame_from_axes(bone_axis, d, axis, local_direction, nowhere)
        measured &= solved
        natural = np.where(measured[:, None, None], exact, natural)

    if roll == "per-frame":
        return _hold(natural, solved), solved

    target = parent_world @ natural            # what to approach, in world coordinates
    out = np.empty_like(natural)
    previous_local, previous, previous_d = None, None, None
    last_local, last_d = None, None            # the last measured twist, relative to the parent
    for f in range(len(d)):
        if not solved[f]:
            out[f] = np.eye(3) if previous_local is None else previous_local
            if previous is not None:          # the held local rotation turns with the parent:
                previous = parent_world[f] @ out[f]       # carry on from where it is now
                previous_d = previous[:, i]
            continue
        d_world = target[f][:, i]
        if measured[f]:
            goal, step = target[f], twist_pull
            last_local, last_d = natural[f], d[f]
        elif last_local is not None:           # keep the last measured twist, on today's bone
            goal, step = parent_world[f] @ bone_rotation(last_d, d[f]) @ last_local, pull
        else:
            goal, step = target[f], pull
        if previous is None:
            R = goal
        else:
            R = bone_rotation(previous_d, d_world) @ previous
            a, b = R[:, ref], goal[:, ref]
            gap = np.arctan2(np.dot(np.cross(a, b), d_world), np.dot(a, b))
            R = _turn_about(d_world, step * gap) @ R
        previous, previous_d = R, d_world
        out[f] = previous_local = parent_world[f].T @ R
    return out, solved


def _fade_to_parent(local, copied, frames=None):
    """
    Local rotations (F, 3, 3) of a joint measured from detail points, eased
    toward the identity (its parent's rotation) on the frames in `copied`
    (F,) bool, where its points are missing, and back again afterwards: the
    weight moves 1/frames a frame (config.DETAIL_FADE_FRAMES when None), so
    a dropout fades into the copied pose and out of it over about a quarter
    of a second instead of snapping (Gianni, 2026-11-26, "1a"). `local` must
    already hold the last measured rotation across the copied frames.
    """
    if not copied.any():
        return local
    from scipy.spatial.transform import Rotation

    weight = fade_weights(copied, frames)
    out = local.copy()
    fading = weight > 0
    rotvec = Rotation.from_matrix(local[fading]).as_rotvec()
    out[fading] = Rotation.from_rotvec(rotvec * (1.0 - weight[fading])[:, None]).as_matrix()
    return out


def fade_weights(copied, frames=None):
    """
    (F,) how far each frame has faded into the parent's rotation, 0 to 1: up
    1/frames a frame while `copied`, down 1/frames a frame after
    (config.DETAIL_FADE_FRAMES when None). A take that starts copied starts
    at 1. Frames not copied but above 0 are still fading back out.
    """
    step = 1.0 / max(config.DETAIL_FADE_FRAMES if frames is None else frames, 1)
    weight = np.empty(len(copied))
    level = 1.0 if len(copied) and copied[0] else 0.0
    for f, c in enumerate(copied):
        level = min(1.0, level + step) if c else max(0.0, level - step)
        weight[f] = level
    return weight


def palm_mask(width, fraction=None, floor=None):
    """
    (F,) bool: frames whose palm width (index to pinky, metres) is at least
    `fraction` of its median over the take (config.PALM_MIN_WIDTH) and at
    least `floor` metres (config.PALM_MIN_WIDTH_M). Narrower readings come
    from points a few millimetres apart, whose direction is noise; the floor
    covers a take where most readings are that narrow, so the median is too.
    """
    fraction = config.PALM_MIN_WIDTH if fraction is None else fraction
    floor = config.PALM_MIN_WIDTH_M if floor is None else floor
    finite = np.isfinite(width)
    if not finite.any():
        return finite
    typical = float(np.median(width[finite]))
    return finite & (width >= fraction * typical) & (width >= floor)


def solve_rotations(rig_positions, rest_offsets, roll: str | None = None, pull: float | None = None,
                    details: dict | None = None):
    """
      1. Root (Hip): orientation from the hip line and the spine; root
         position = Hip position.
      2. Torso joints: orientation from FRAME_RULES. Limb joints (LIMB_RULES):
         the bone's direction plus the twist from `roll` ("smooth" or
         "per-frame", see _limb_local; `pull` is the smooth method's pull
         toward the natural roll per frame); forearms take their twist from
         the palm where it is seen (PALM_RULES). Ankles and wrists:
         DETAIL_RULES, from the detail points in `details` ({name: (F, 3)},
         skeleton.detail_points; NaN where missing).
      3. Local rotation = inverse(parent world rotation) x world rotation.
      4. Frames where a joint can't be solved keep its previous local
         rotation (the rest pose before its first solved frame); its world
         rotation, which its children are measured against, follows from that.
    Returns (root_positions (F, 3), local_rotations (F, J, 3, 3), unsolved
    (F, J) bool, True where step 4 was used, copied (F, J) bool, True where a
    joint in DETAIL_RULES was missing its detail points and copied its parent)
    with J the rotating joints (RIG_JOINTS minus RIG_END_SITES) in RIG_JOINTS
    order.
    rest_offsets is not needed here: the T-pose frames are all the identity.
    """
    roll = config.ROLL if roll is None else roll          # read when called, so a changed setting counts
    pull = config.ROLL_PULL if pull is None else pull
    if roll not in ROLL_METHODS:
        raise ValueError(f"roll must be one of {ROLL_METHODS}, got {roll!r}")
    index = {name: i for i, name in enumerate(RIG_JOINTS)}
    details = details or {}
    F = len(rig_positions)

    def point(name):
        if name in index:
            return rig_positions[:, index[name]]
        return details.get(name, np.full((F, 3), np.nan))

    def vec(pair):
        to, frm = pair
        return point(to) - point(frm)

    # palm directions from points too close together to trust are treated as unseen
    palm_pairs = {pair for _, pair in PALM_RULES.values()} | {rule[1][1] for rule in HAND_RULES.values()}
    wide = {pair: palm_mask(np.linalg.norm(vec(pair), axis=-1)) for pair in palm_pairs}

    def palm(pair):
        return np.where(wide[pair][:, None], vec(pair), np.nan)

    body_up = vec(("Neck", "Thorax"))
    body_left = vec(("LeftShoulder", "RightShoulder"))
    body_forward = np.cross(body_left, body_up)

    rotating = [n for n in RIG_JOINTS if n not in RIG_END_SITES]
    local = np.empty((len(rig_positions), len(rotating), 3, 3))
    unsolved = np.zeros((len(rig_positions), len(rotating)), dtype=bool)
    copied = np.zeros((len(rig_positions), len(rotating)), dtype=bool)
    world = {}

    # RIG_JOINTS lists parents first, so world[parent] is final when a child needs it
    for r, name in enumerate(rotating):
        parent = RIG_PARENTS[name]
        if name in LIMB_RULES:
            axis, pair = LIMB_RULES[name]
            twist = None
            if name in PALM_RULES:
                twist_axis, twist_pair = PALM_RULES[name]
                twist = (twist_axis, palm(twist_pair))
            local[:, r], solved = _limb_local(world[parent], vec(pair), axis, roll, pull, twist)
            world[name] = world[parent] @ local[:, r]
            unsolved[:, r] = ~solved
            continue
        if name in HAND_RULES:
            # the hand like a limb: its direction (wrist to knuckles) followed exactly, its
            # twist from the palm, eased by config.PALM_PULL a frame with the smooth roll so a
            # noisy palm reading cannot spin the hand; frames without a usable palm carry it
            (pa, pv), (sa, sv) = HAND_RULES[name]
            primary = vec(pv)
            seen = np.isfinite(primary).all(axis=1)
            held, solved = _limb_local(world[parent], primary, pa, roll, pull, twist=(sa, palm(sv)))
            # no hand points: fade into the forearm's rotation and back out
            local[:, r] = _fade_to_parent(held, ~seen)
            world[name] = world[parent] @ local[:, r]
            copied[:, r] = ~seen
            unsolved[:, r] = seen & ~solved
            continue
        if name in DETAIL_RULES:
            (pa, pv), (sa, sv) = DETAIL_RULES[name]
            primary, secondary = vec(pv), vec(sv)
            # points missing (no camera saw them): copy the parent, as before feet were measured
            seen = np.isfinite(primary).all(axis=1) & np.isfinite(secondary).all(axis=1)
            nowhere = np.full((F, 3), np.nan)        # no fallback direction
            measured, ok = _frame_from_axes(pa, primary, sa, secondary, nowhere)
            measured = np.where(ok[:, None, None], measured, np.eye(3))
            relative = np.transpose(world[parent], (0, 2, 1)) @ measured
            # frames with no direction hold the last measured rotation: points seen but
            # giving no direction (a one-frame glitch) stay held, like every other joint;
            # frames without the points fade into the parent's rotation and back out
            local[:, r] = _fade_to_parent(_hold(relative, ok), ~seen)
            world[name] = world[parent] @ local[:, r]
            copied[:, r] = ~seen
            unsolved[:, r] = seen & ~ok
            continue
        if name in FRAME_RULES:
            (pa, pv), (sa, sv) = FRAME_RULES[name]
            # fallback secondary for the rare frames where the two directions line up
            if name in FALLBACK_SECONDARY:
                fallback = vec(FALLBACK_SECONDARY[name])
            else:
                fallback = body_forward if sa == "y" else body_up
            measured, solved = _frame_from_axes(pa, vec(pv), sa, vec(sv), fallback)
        else:
            measured, solved = world[parent], np.ones(len(rig_positions), dtype=bool)

        if parent is None:
            local[:, r] = _hold(measured, solved)
            world[name] = local[:, r]
        else:
            local[:, r] = _hold(np.transpose(world[parent], (0, 2, 1)) @ measured, solved)
            world[name] = world[parent] @ local[:, r]
        unsolved[:, r] = ~solved

    return rig_positions[:, index["Hip"]].copy(), local, unsolved, copied


def world_rotations(local_rotations):
    """
    (F, J, 3, 3) local rotations of the rotating joints (solve_rotations order)
    -> their world rotations, each parent's world rotation times the local one.
    """
    rotating = [n for n in RIG_JOINTS if n not in RIG_END_SITES]
    world = np.empty_like(local_rotations)
    for r, name in enumerate(rotating):
        parent = RIG_PARENTS[name]
        world[:, r] = local_rotations[:, r] if parent is None else world[:, rotating.index(parent)] @ local_rotations[:, r]
    return world


def to_euler_degrees(local_rotations, order: str = "ZXY"):
    """
    Euler angles in the channel order written to the BVH header, using
    scipy.spatial.transform.Rotation (upper case = intrinsic, which is how
    BVH channels compose: R = Rz Rx Ry for ZXY).

    Every rotation has two angle sets, (a, b, c) and (a + 180, 180 - b, c + 180)
    (issue #123 part 2). SciPy always returns the one with the middle angle in
    [-90, 90], so a joint whose middle angle passes 90 degrees would be written
    with the other two angles jumping by 180 degrees between frames while the
    joint barely moved. Here each frame takes, per joint, whichever set is
    closer to the previous frame's angles, each angle also moved by whole turns
    to sit within 180 degrees of the previous one (the old 360-degree unwrap).
    The first frame uses SciPy's set. The rotation itself never changes.

    Close to gimbal lock (middle angle near +-90) the first and last angles are
    not separately defined; SciPy's split there can still change quickly.
    Returns (F, J, 3), angles in `order`.
    """
    from scipy.spatial.transform import Rotation

    F, J = local_rotations.shape[:2]
    euler = Rotation.from_matrix(local_rotations.reshape(-1, 3, 3)).as_euler(order.upper(), degrees=True)
    euler = euler.reshape(F, J, 3)
    other = euler + np.array([180.0, 0.0, 180.0])
    other[..., 1] = 180.0 - euler[..., 1]

    out = np.empty_like(euler)
    if F == 0:
        return out
    out[0] = euler[0]

    for f in range(1, F):
        previous = out[f - 1]
        # each set moved by whole turns to sit nearest the previous frame
        first = euler[f] + 360.0 * np.round((previous - euler[f]) / 360.0)
        second = other[f] + 360.0 * np.round((previous - other[f]) / 360.0)
        take_second = np.abs(second - previous).sum(axis=-1) < np.abs(first - previous).sum(axis=-1)
        out[f] = np.where(take_second[:, None], second, first)

    return out


class Rig(NamedTuple):
    """Everything stage 3 works out from a pose (solve_rig)."""
    positions: np.ndarray       # (F, R, 3) rig joint positions, RIG_JOINTS order
    offsets: dict               # rest offsets for the BVH (skeleton.rest_pose_offsets), metres
    root: np.ndarray            # (F, 3) root position
    local: np.ndarray           # (F, J, 3, 3) local rotations of the rotating joints
    unsolved: np.ndarray        # (F, J) bool, held frames (solve_rotations)
    copied: np.ndarray          # (F, J) bool, frames copying the parent (solve_rotations)


def solve_rig(pose, roll: str | None = None, pull: float | None = None) -> Rig:
    """
    Stage 3 from a Pose3D up to the numbers the BVH needs: rig joint positions
    and detail points (skeleton), bone lengths and rest offsets, rotations
    (solve_rotations), and the skull top's End Site placed where it sits in
    the head's own frame (skeleton.end_site_in_joint_frame), since it turns
    with the head.
    """
    from . import skeleton

    positions = skeleton.rig_joint_positions(pose)
    details = skeleton.detail_points(pose)
    offsets = skeleton.rest_pose_offsets(skeleton.bone_lengths(positions, details))
    root, local, unsolved, copied = solve_rotations(positions, offsets, roll=roll, pull=pull, details=details)

    rotating = [n for n in RIG_JOINTS if n not in RIG_END_SITES]
    world = world_rotations(local)
    head = rotating.index("Head")
    offsets["HeadTop"] = skeleton.end_site_in_joint_frame(
        world[:, head],
        positions[:, RIG_JOINTS.index("HeadTop")] - positions[:, RIG_JOINTS.index("Head")],
        float(np.linalg.norm(offsets["HeadTop"])), frames=~copied[:, head])
    # the foot's End Site at the toe: the toe sits forward of and below the ankle in the
    # ankle's own frame, not straight along the heel-to-toe line from it
    for ankle in ("LeftAnkle", "RightAnkle"):
        toe, a = details.get(ankle.replace("Ankle", "Toe")), rotating.index(ankle)
        if toe is None or ankle + "EndSite" not in offsets:
            continue
        to_toe = toe - positions[:, RIG_JOINTS.index(ankle)]
        if not (np.isfinite(to_toe).all(axis=1) & ~copied[:, a]).any():
            continue
        offsets[ankle + "EndSite"] = skeleton.end_site_in_joint_frame(
            world[:, a], to_toe, float(np.linalg.norm(offsets[ankle + "EndSite"])), frames=~copied[:, a])
    return Rig(positions, offsets, root, local, unsolved, copied)
