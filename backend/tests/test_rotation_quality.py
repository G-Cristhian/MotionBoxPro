"""
Stage 3 rotation quality (docs/specs/rotations/SPEC.md done checks 1 to 7): the angle numbers in the
BVH, the twist of arms and legs, and the new foot, hand and head rotations.
"""
import numpy as np
from scipy.spatial.transform import Rotation

from mocap_pipeline.stage3_rig import rotations


def _matrices(euler_zxy_degrees):
    """(F, J, 3) intrinsic ZXY angles -> (F, J, 3, 3) rotation matrices."""
    e = np.asarray(euler_zxy_degrees, dtype=float)
    return Rotation.from_euler("ZXY", e.reshape(-1, 3), degrees=True).as_matrix().reshape(e.shape[:-1] + (3, 3))


def test_angles_crossing_the_set_switch_do_not_jump():
    # Check 6 (#123 part 2): every rotation has two ZXY angle sets, and SciPy always
    # returns the one with the middle angle in [-90, 90]. A joint whose X angle passes
    # 90 degrees is written by the fixed rule with Z and Y jumping by 180 degrees
    # although the joint barely moved. Joint 0: X from 60.5 to 120.5 degrees in
    # 1-degree steps. Joint 1: the same, the other way, with Z also crossing 180.
    # Joint 2: an ordinary turn that never crosses, which must come out as given.
    F = 61
    x = 60.5 + np.arange(F)
    path = np.zeros((F, 3, 3))
    path[:, 0] = np.column_stack([np.full(F, 30.0), x, np.full(F, 20.0)])
    path[:, 1] = np.column_stack([150.0 + np.arange(F), x[::-1], np.full(F, -40.0)])
    path[:, 2] = np.column_stack([np.linspace(-20, 20, F), np.linspace(-30, 30, F), np.linspace(10, 50, F)])
    local = _matrices(path)

    euler = rotations.to_euler_degrees(local, "ZXY")

    steps = np.abs(np.diff(euler, axis=0))
    assert steps.max() < 90.0, f"largest step {steps.max():.1f} degrees"
    assert steps.max() < 3.0                     # every real step here is at most 1 degree per angle
    # every frame is still the same rotation
    assert np.allclose(_matrices(euler), local, atol=1e-6)
    assert np.allclose(euler[:, 2], path[:, 2], atol=1e-6)


# --- limb roll (checks 5 and 7, the roll setting) ---------------------------------

from mocap_pipeline import metrics, run_pipeline                       # noqa: E402
from mocap_pipeline.joints import RIG_END_SITES, RIG_JOINTS            # noqa: E402
from mocap_pipeline.stage3_rig import skeleton                         # noqa: E402
from tests import bvh_reader                                           # noqa: E402
from tests.synthetic_scene import Routine, Scene                       # noqa: E402

SHORT = Routine(stand_s=1.0, walk_s=2.0, perform_s=1.0)
ROTATING = [n for n in RIG_JOINTS if n not in RIG_END_SITES]
RIG = {n: i for i, n in enumerate(RIG_JOINTS)}
LIMBS = ["RightHip", "RightKnee", "LeftHip", "LeftKnee",
         "LeftShoulder", "LeftElbow", "RightShoulder", "RightElbow"]


def _unit(v):
    return np.asarray(v, dtype=float) / np.linalg.norm(v, axis=-1, keepdims=True)


def _standing(frames):
    """The synthetic performer's first frame as rig positions, repeated, and its body axes."""
    rig = skeleton.rig_joint_positions(Scene(routine=SHORT).truth_pose())[:1]
    rig = np.repeat(rig, frames, axis=0)
    left = _unit(rig[0, RIG["LeftShoulder"]] - rig[0, RIG["RightShoulder"]])
    up = rig[0, RIG["Neck"]] - rig[0, RIG["Thorax"]]
    up = _unit(up - np.dot(up, left) * left)
    return rig, left, up, np.cross(left, up)


def _place_limb(rig, root, mid, end, upper, lower, lengths=(0.28, 0.25)):
    """Put a limb's middle and end joints along per-frame directions from its root."""
    rig[:, RIG[mid]] = rig[:, RIG[root]] + lengths[0] * _unit(upper)
    rig[:, RIG[end]] = rig[:, RIG[mid]] + lengths[1] * _unit(lower)


def _steps(local):
    """Degrees each joint turns between frames: (F - 1, J)."""
    F, J = local.shape[:2]
    r = Rotation.from_matrix(local.reshape(-1, 3, 3))
    a, b = r[J:], r[:-J]
    return np.degrees((a * b.inv()).magnitude()).reshape(F - 1, J)


def _angle_between(local_a, local_b):
    return np.degrees(Rotation.from_matrix(np.swapaxes(local_a, -1, -2) @ local_b).magnitude())


def _sweep_through_vertical():
    """Both arms swung from 30 degrees forward to 30 back through straight down (#88), elbows
    bent 15 degrees; both legs lifted sideways from 60 to 120 degrees, past the hip line
    (#123 part 3), knees bent 10 degrees. One-degree steps, the same frames for all four."""
    angles = np.radians(np.arange(-30, 31))
    rig, left, up, fwd = _standing(len(angles))
    swing = -np.cos(angles)[:, None] * up + np.sin(angles)[:, None] * fwd
    bent = -np.cos(angles + np.radians(15))[:, None] * up + np.sin(angles + np.radians(15))[:, None] * fwd
    for side in ("Left", "Right"):
        _place_limb(rig, side + "Shoulder", side + "Elbow", side + "Wrist", swing, bent)
    lift = np.radians(90) + angles
    for side, out in (("Left", left), ("Right", -left)):
        thigh = -np.cos(lift)[:, None] * up + np.sin(lift)[:, None] * out
        shin = _unit(thigh + np.tan(np.radians(10)) * fwd)
        _place_limb(rig, side + "Hip", side + "Knee", side + "Ankle", thigh, shin, (0.42, 0.40))
    return rig


def test_arm_and_leg_passing_the_old_switch_turn_smoothly():
    # Check 5: the old rule took the arm's twist from body up, and from body forward once
    # the arm was within 11.5 degrees of vertical, so the twist flipped as the arm passed
    # straight down (175 degrees in one frame on the real take). Legs had the same switch
    # at the hip line. Every real step here is 1 degree of swing.
    rig = _sweep_through_vertical()
    for roll in ("smooth", "per-frame"):
        _, local, unsolved, _ = rotations.solve_rotations(rig, None, roll=roll)
        assert not unsolved.any()
        steps = _steps(local)
        for name in LIMBS:
            worst = steps[:, ROTATING.index(name)].max()
            assert worst < 10.0, f"{roll}: {name} turned {worst:.1f} degrees in one frame"


def test_per_frame_roll_ignores_history_and_smooth_roll_settles_on_it():
    # The setting: "per-frame" is the natural roll alone, so the same pose gives the same
    # rotation whatever came before; "smooth" carries the roll forward, and on a pose held
    # still it closes in on the natural roll (15% of the gap a frame).
    rig_a = _sweep_through_vertical()
    rig_b = rig_a.copy()
    _, left, up, fwd = _standing(1)
    # history B: the arms come up sideways and the legs swing forward, then meet history A's last pose
    sideways = np.radians(np.linspace(80, 0, len(rig_b) - 1))
    for side, out in (("Left", left), ("Right", -left)):
        arm = -np.cos(sideways)[:, None] * up + np.sin(sideways)[:, None] * out
        _place_limb(rig_b[:-1], side + "Shoulder", side + "Elbow", side + "Wrist", arm, arm)
        leg = -np.cos(sideways / 2)[:, None] * up + np.sin(sideways / 2)[:, None] * fwd
        _place_limb(rig_b[:-1], side + "Hip", side + "Knee", side + "Ankle", leg, leg, (0.42, 0.40))
    limbs = [ROTATING.index(n) for n in LIMBS]

    _, a, _, _ = rotations.solve_rotations(rig_a, None, roll="per-frame")
    _, b, _, _ = rotations.solve_rotations(rig_b, None, roll="per-frame")
    assert np.allclose(a[-1, limbs], b[-1, limbs], atol=1e-9)

    held = np.concatenate([rig_b, np.repeat(rig_b[-1:], 60, axis=0)])
    _, smooth, _, _ = rotations.solve_rotations(held, None, roll="smooth")
    _, natural, _, _ = rotations.solve_rotations(held, None, roll="per-frame")
    gap = _angle_between(smooth[-1, limbs], natural[-1, limbs])
    assert gap.max() < 1.0, dict(zip(LIMBS, gap.round(2)))


def _export(pose, bvh_path, roll):
    metrics.start(str(bvh_path.with_suffix(".json")))
    try:
        run_pipeline.export_bvh(pose, str(bvh_path), roll=roll)
    finally:
        metrics.finish()
    return metrics.load(str(bvh_path.with_suffix(".json")))["rig"]


def test_limb_directions_survive_both_roll_methods(tmp_path):
    # Check 7: whatever the twist, each limb bone must still point where it was measured.
    pose = Scene(routine=SHORT).truth_pose()
    rig = skeleton.rig_joint_positions(pose)
    bones = [("LeftHip", "LeftKnee"), ("LeftKnee", "LeftAnkle"), ("RightHip", "RightKnee"),
             ("RightKnee", "RightAnkle"), ("LeftShoulder", "LeftElbow"), ("LeftElbow", "LeftWrist"),
             ("RightShoulder", "RightElbow"), ("RightElbow", "RightWrist")]
    for roll in ("smooth", "per-frame"):
        path = tmp_path / f"{roll}.bvh"
        assert _export(pose, path, roll)["roll"] == roll
        fk = bvh_reader.joint_positions(str(path))
        for a, b in bones:
            rebuilt, measured = _unit(fk[b] - fk[a]), _unit(rig[:, RIG[b]] - rig[:, RIG[a]])
            error = np.degrees(np.arccos(np.clip((rebuilt * measured).sum(axis=1), -1, 1)))
            assert error.max() < 0.1, f"{roll}: {a}-{b} off by {error.max():.3f} degrees"


def test_limbs_still_relative_to_a_turning_body_keep_their_twist():
    # Why the smooth roll is carried in the parent's frame, not the world's: a performer
    # spinning half a turn a second (6 degrees a frame at 30 fps) with arms and legs held
    # still relative to the body. Carried in the world, the twist would trail the body by
    # about 34 degrees (6 x 0.85 / 0.15); here the limbs' local rotations do not change.
    rig, left, up, fwd = _standing(1)
    arm = _unit(-up + 0.3 * fwd + 0.2 * left)
    _place_limb(rig, "LeftShoulder", "LeftElbow", "LeftWrist", arm, _unit(arm + 0.5 * fwd))
    _place_limb(rig, "RightShoulder", "RightElbow", "RightWrist", arm - 0.4 * left, _unit(arm + 0.5 * fwd))
    hip = rig[0, RIG["Hip"]]
    turns = Rotation.from_rotvec(np.radians(6.0) * np.arange(90)[:, None] * up).as_matrix()
    spinning = hip + np.einsum("fij,rj->fri", turns, rig[0] - hip)
    _, local, _, _ = rotations.solve_rotations(spinning, None, roll="smooth")
    limbs = [ROTATING.index(n) for n in LIMBS]
    drift = _angle_between(local[:, limbs], local[:1, limbs])
    assert drift.max() < 0.01, dict(zip(LIMBS, drift.max(axis=0).round(3)))


# --- feet (check 1) ---------------------------------------------------------------

from mocap_pipeline.joints import JOINT_INDEX                          # noqa: E402


def _world(local, name):
    """World rotation (F, 3, 3) of a rig joint from the local rotations, root first."""
    from mocap_pipeline.joints import RIG_PARENTS
    chain = []
    while name is not None:
        chain.append(name)
        name = RIG_PARENTS[name]
    world = np.tile(np.eye(3), (len(local), 1, 1))
    for n in reversed(chain):
        world = world @ local[:, ROTATING.index(n)]
    return world


def test_feet_point_and_flex_with_the_heel_and_toe(tmp_path):
    # Check 1: the ankle used to copy the shin, so feet never pointed or flexed. Each
    # frame here puts the left foot at a known angle to the shin, built in the shin's
    # own frame (the knee joint's axes), so the ankle's local rotation must be exactly
    # that angle: pointed down 30 degrees, toes lifted 20, turned out 15.
    rig, _, _, _ = _standing(3)
    _, local, _, _ = rotations.solve_rotations(rig, None)
    knee = _world(local, "LeftKnee")
    poses = [Rotation.from_euler("x", 30, degrees=True), Rotation.from_euler("x", -20, degrees=True),
             Rotation.from_euler("y", 15, degrees=True)]
    ankle = rig[:, RIG["LeftAnkle"]]
    feet = np.stack([knee[f] @ poses[f].as_matrix() @ (0.0, 0.0, 1.0) for f in range(3)])
    shin_up = knee[:, :, 1]
    heel = ankle - 0.07 * shin_up - 0.03 * feet
    details = {"LeftHeel": heel, "LeftToe": heel + 0.22 * feet,
               "RightHeel": np.full((3, 3), np.nan), "RightToe": np.full((3, 3), np.nan)}

    _, local, unsolved, copied = rotations.solve_rotations(rig, None, details=details)

    left, right = ROTATING.index("LeftAnkle"), ROTATING.index("RightAnkle")
    for f, expected in enumerate(poses):
        error = _angle_between(local[f, left], expected.as_matrix())
        assert error < 1.0, f"frame {f}: ankle off by {error:.2f} degrees"
    assert not copied[:, left].any() and copied[:, right].all()
    assert np.allclose(local[:, right], np.eye(3))       # no heel or toe: copies the shin
    assert not unsolved[:, [left, right]].any()


def test_missing_heel_or_toe_copies_the_shin_and_is_counted(tmp_path):
    pose = Scene(routine=SHORT).truth_pose()
    pose.points[10:20, JOINT_INDEX["LEFT_HEEL"]] = np.nan
    pose.points[30:35, JOINT_INDEX["LEFT_FOOT_INDEX"]] = np.nan
    rig = _export(pose, tmp_path / "feet.bvh", "smooth")
    F = len(pose.points)
    assert rig["feet_and_hands"]["LeftAnkle"] == {"measured": F - 15, "copied": 15}
    assert rig["feet_and_hands"]["RightAnkle"] == {"measured": F, "copied": 0}

    _, _, motion = bvh_reader.read_bvh(str(tmp_path / "feet.bvh"))
    columns = 3 + 3 * ROTATING.index("LeftAnkle")
    left_ankle = motion[:, columns:columns + 3]
    assert np.allclose(left_ankle[10:20], 0.0, atol=1e-6) and np.allclose(left_ankle[30:35], 0.0, atol=1e-6)
    assert np.abs(left_ankle[40:]).max() > 1.0           # measured frames really rotate


# --- hands (checks 2 and 3) -------------------------------------------------------

def test_hands_bend_at_the_wrist_and_the_forearm_turns_with_the_palm():
    # Check 2: the wrist used to copy the forearm. Frame 0: each hand bent 40 degrees at the
    # wrist (about the forearm's z axis), palm as the forearm frame E has it. Frame 1: the
    # same forearm direction with the palm turned 90 degrees about it. The forearm (elbow
    # joint) must take its twist from the palm (E, then E turned 90 degrees) and the wrist's
    # local rotation must be the bend alone in both frames, whichever roll method runs.
    rig, _, _, _ = _standing(2)
    bend = Rotation.from_euler("z", 40, degrees=True).as_matrix()
    details, expected = {}, {}
    for side, sign in (("Left", 1.0), ("Right", -1.0)):
        elbow, wrist = rig[0, RIG[side + "Elbow"]], rig[0, RIG[side + "Wrist"]]
        x = sign * _unit(wrist - elbow)                # the forearm frame's x axis (T-pose +X)
        z = _unit(np.cross(x, (0.3, 0.2, 0.9)))
        E = np.column_stack([x, np.cross(z, x), z])
        frames = [E, E @ Rotation.from_euler("x", 90, degrees=True).as_matrix()]
        hand = np.stack([sign * (F @ bend)[:, 0] for F in frames])       # wrist to knuckles
        across = np.stack([(F @ bend)[:, 2] for F in frames])           # pinky to index
        knuckles = wrist + 0.085 * hand
        details[side + "Index"], details[side + "Pinky"] = knuckles + 0.025 * across, knuckles - 0.025 * across
        details[side + "Knuckles"] = knuckles
        expected[side] = np.stack(frames)

    for roll in ("smooth", "per-frame"):
        _, local, unsolved, copied = rotations.solve_rotations(rig, None, roll=roll, details=details)
        assert not unsolved.any()
        for side in ("Left", "Right"):
            forearm = _angle_between(_world(local, side + "Elbow"), expected[side])
            assert forearm.max() < 1.0, f"{roll} {side}: forearm twist off by {forearm.max():.2f} degrees"
            wrist = _angle_between(local[:, ROTATING.index(side + "Wrist")], bend)
            assert wrist.max() < 1.0, f"{roll} {side}: wrist off by {wrist.max():.2f} degrees"
            assert not copied[:, ROTATING.index(side + "Wrist")].any()


def test_without_hand_points_the_hands_follow_the_forearms_and_the_run_says_so(tmp_path, capsys):
    # Check 3: RTMPose's 26-point model has no hand points (stage1 backends.RTMPoseBackend),
    # so its takes have NaN there. The hands copy the forearms as before, and the log and
    # the metrics say why in plain words.
    pose = Scene(routine=SHORT).truth_pose()
    for name in ("LEFT_INDEX", "RIGHT_INDEX", "LEFT_PINKY", "RIGHT_PINKY", "LEFT_THUMB", "RIGHT_THUMB"):
        pose.points[:, JOINT_INDEX[name]] = np.nan
    path = tmp_path / "rtmpose.bvh"
    metrics.start(str(path.with_suffix(".json")))
    try:
        run_pipeline.export_bvh(pose, str(path), pose_model="rtmpose")
    finally:
        metrics.finish()
    rig = metrics.load(str(path.with_suffix(".json")))["rig"]
    F = len(pose.points)

    assert rig["hand_points"] is False
    for side in ("Left", "Right"):
        assert rig["feet_and_hands"][side + "Wrist"] == {"measured": 0, "copied": F}
    out = capsys.readouterr().out
    assert "The rtmpose pose model has no hand points, so the hands follow the forearms" in out
    _, _, motion = bvh_reader.read_bvh(str(path))
    for side in ("Left", "Right"):
        c = 3 + 3 * ROTATING.index(side + "Wrist")
        assert np.allclose(motion[:, c:c + 3], 0.0, atol=1e-6)


# --- head (checks 4 and 8) --------------------------------------------------------

def test_head_turns_and_nods_on_its_own_joint():
    # Check 4: the head was a point on top of the skull with no rotation. It is now a joint
    # at the centre of the ears, its x axis along the ear line (right to left) and its z
    # axis toward the nose. Frames built in the neck's own frame: looking ahead, turned 45
    # degrees to the performer's left, nodded 20 degrees down. The neck must not change.
    rig, _, _, _ = _standing(3)
    _, local, _, _ = rotations.solve_rotations(rig, None)
    neck = _world(local, "Neck")
    turns = [np.eye(3), Rotation.from_euler("y", 45, degrees=True).as_matrix(),
             Rotation.from_euler("x", 20, degrees=True).as_matrix()]
    head = np.stack([neck[f] @ turns[f] for f in range(3)])
    centre = rig[:, RIG["Head"]]
    details = {"LeftEar": centre + 0.09 * head[:, :, 0], "RightEar": centre - 0.09 * head[:, :, 0],
               "Nose": centre + 0.10 * head[:, :, 2]}

    _, local, unsolved, copied = rotations.solve_rotations(rig, None, details=details)

    h, n = ROTATING.index("Head"), ROTATING.index("Neck")
    for f, expected in enumerate(turns):
        error = _angle_between(local[f, h], expected)
        assert error < 1.0, f"frame {f}: head off by {error:.2f} degrees"
    assert _angle_between(local[:, n], local[:1, n]).max() < 1e-6
    assert not unsolved[:, h].any() and not copied[:, h].any()

    # no nose: the head copies the neck, and that is counted
    details["Nose"] = np.full((3, 3), np.nan)
    _, local, _, copied = rotations.solve_rotations(rig, None, details=details)
    assert copied[:, h].all() and np.allclose(local[:, h], np.eye(3))


def test_bvh_has_the_head_as_a_joint_with_the_skull_top_as_its_end(tmp_path):
    # Check 8, file side: the head is a rotating JOINT whose End Site is the top of the skull,
    # forward kinematics puts both where the rig has them, and the metrics count the head.
    pose = Scene(routine=SHORT).truth_pose()
    path = tmp_path / "head.bvh"
    rig_metrics = _export(pose, path, "smooth")
    text = path.read_text()
    assert "JOINT Head" in text
    assert text.index("JOINT Head") > text.index("JOINT Neck")
    assert rig_metrics["head"] == {"measured": len(pose.points), "copied": 0}

    fk = bvh_reader.joint_positions(str(path))
    rig = skeleton.rig_joint_positions(pose)
    assert np.linalg.norm(fk["Head"] - rig[:, RIG["Head"]], axis=1).max() < 0.03
    top = fk["Head_end"]
    assert np.linalg.norm(top - rig[:, RIG["HeadTop"]], axis=1).max() < 0.03
    ears = (pose.points[:, JOINT_INDEX["LEFT_EAR"]] + pose.points[:, JOINT_INDEX["RIGHT_EAR"]]) / 2
    assert np.allclose(rig[:, RIG["Head"]], ears)
