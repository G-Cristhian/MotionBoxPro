"""
Per-frame, per-joint quality for the website's results view (docs/specs/take-results/SPEC.md: limb colour from reprojection
error per joint per frame; a joint no camera saw, filled in by the pipeline, is its own state).
mocap_pipeline/quality.py turns what triangulation keeps into out3d.quality.json.
"""
import json
from pathlib import Path

import numpy as np
import pytest

from mocap_pipeline import config, io, quality
from mocap_pipeline.joints import JOINT_INDEX, MEDIAPIPE_JOINTS
from mocap_pipeline.schemas import Pose3D
from mocap_pipeline.stage2_reconstruct import smooth, triangulate
from tests.synthetic_scene import Scene

J = len(MEDIAPIPE_JOINTS)
KNEE = JOINT_INDEX["LEFT_KNEE"]


def raw_pose(frames, cams=2):
    """A triangulated pose of `frames` frames where every joint is measured by every camera at 1.5 px."""
    points = np.zeros((frames, J, 3))
    return Pose3D(fps=30.0, points=points, num_views=np.full((frames, J), cams),
                  view_error_px=np.full((cams, frames, J), 1.5), view_used=np.ones((cams, frames, J), bool))


def test_states_mark_measured_filled_and_untracked_frames():
    raw = raw_pose(6)
    # the knee is lost in frames 2-3 (a short gap, filled) and from frame 5 on (at the end, never filled)
    for f in (2, 3, 5):
        raw.points[f, KNEE] = np.nan
        raw.num_views[f, KNEE] = 0
        raw.view_used[:, f, KNEE] = False
        raw.view_error_px[:, f, KNEE] = np.nan
    final = smooth.fill_gaps(raw)
    q = quality.build(raw, final, ["a", "b"])
    # 1.5 px is good: measured frames read g
    assert q["state"]["LEFT_KNEE"] == "ggffgu"
    assert q["state"]["NOSE"] == "gggggg"


def test_a_long_gap_stays_untracked():
    raw = raw_pose(config.MAX_GAP_FILL_FRAMES + 4)
    gap = range(1, config.MAX_GAP_FILL_FRAMES + 2)   # one longer than fill_gaps fills
    for f in gap:                                     # no camera saw the knee in these frames
        raw.points[f, KNEE] = np.nan
        raw.num_views[f, KNEE] = 0
        raw.view_used[:, f, KNEE] = False
        raw.view_error_px[:, f, KNEE] = np.nan
    q = quality.build(raw, smooth.fill_gaps(raw), ["a", "b"])
    assert q["state"]["LEFT_KNEE"] == "g" + "u" * len(gap) + "gg"


def test_the_file_carries_the_numbers_in_hundredths_of_a_pixel_with_null_for_none():
    raw = raw_pose(3)
    raw.view_error_px[0, 1, KNEE] = 2.04
    raw.view_error_px[1, 1, KNEE] = 23.0
    raw.view_used[1, 1, KNEE] = False          # dropped by the outlier check
    raw.view_error_px[:, 2, KNEE] = np.nan     # no camera saw it
    raw.view_used[:, 2, KNEE] = False
    q = quality.build(raw, raw, ["a", "b"])
    assert q["format"] == 2 and q["frames"] == 3 and q["fps"] == 30.0
    assert q["rebuilt"] is False
    assert q["rig_sources"]["LeftKnee"] == ["LEFT_KNEE"] and sorted(q["rig_sources"]["Head"]) == ["LEFT_EAR", "RIGHT_EAR"]
    assert q["thresholds_px"] == {"good": config.QUALITY_GOOD_PX, "bad": config.QUALITY_BAD_PX}
    assert q["joints"] == MEDIAPIPE_JOINTS and q["cameras"] == ["a", "b"]
    # the joint's error is the mean over the views triangulation kept: the dropped 23 px view is left out
    assert q["error_cpx"]["LEFT_KNEE"] == [150, 204, None]
    assert q["per_camera_cpx"]["b"]["LEFT_KNEE"] == [150, 2300, None]
    assert q["used"]["b"]["LEFT_KNEE"] == "10-"


@pytest.mark.parametrize("error, letter", [(2.96, "g"), (2.999, "g"), (3.0, "s"), (10.0, "s"), (10.04, "b"), (14.9, "b")])
def test_the_class_letter_comes_from_the_exact_error_not_the_rounded_number(error, letter):
    raw = raw_pose(1)
    raw.view_error_px[:, 0, KNEE] = error
    assert quality.build(raw, raw, ["a", "b"])["state"]["LEFT_KNEE"] == letter


def test_a_joint_the_cameras_saw_but_disagreed_on_is_rejected_not_filled_and_keeps_its_number():
    # seen by both cameras, mean 19.7 px: triangulation dropped it (num_views 0, no point), fill_gaps filled it
    raw = raw_pose(3)
    raw.view_error_px[:, 1, KNEE] = 19.7
    raw.points[1, KNEE] = np.nan
    raw.num_views[1, KNEE] = 0
    q = quality.build(raw, smooth.fill_gaps(raw), ["a", "b"])
    assert q["state"]["LEFT_KNEE"] == "grg"
    assert q["error_cpx"]["LEFT_KNEE"][1] == 1970
    # neither view counts in a final position
    assert q["used"]["a"]["LEFT_KNEE"] == "101"
    json.dumps(q)   # plain JSON, no numpy types


def test_triangulation_keeps_each_cameras_error_and_drops_a_bad_view(tmp_path):
    scene = Scene(angles_deg=(0, -60, 60))
    kps = scene.synced_keypoints()
    f = 10
    kps[2].points[f, KNEE] += 60.0     # one camera sees the knee 60 px off
    pose = triangulate.triangulate_sequence(kps, scene.rig())
    assert pose.view_error_px.shape == pose.view_used.shape == (3, len(pose.points), J)
    assert not pose.view_used[2, f, KNEE] and pose.view_used[0, f, KNEE] and pose.view_used[1, f, KNEE]
    assert pose.view_error_px[2, f, KNEE] > config.MAX_REPROJECTION_ERROR_PX
    assert pose.view_error_px[0, f, KNEE] < 0.5
    q = quality.build(pose, pose, [k.camera_id for k in kps])
    assert q["error_cpx"]["LEFT_KNEE"][f] <= 50      # the bad view does not count
    assert q["used"][kps[2].camera_id]["LEFT_KNEE"][f] == "0"


def test_the_saved_pose_keeps_the_new_arrays_and_an_old_file_still_loads(tmp_path):
    raw = raw_pose(4)
    raw.view_error_px[1, 2, KNEE] = np.nan
    io.save_pose3d(raw, str(tmp_path / "new.npz"))
    back = io.load_pose3d(str(tmp_path / "new.npz"))
    assert np.allclose(back.view_error_px, raw.view_error_px, equal_nan=True)
    assert (back.view_used == raw.view_used).all()
    old = Pose3D(fps=30.0, points=raw.points, num_views=raw.num_views)
    io.save_pose3d(old, str(tmp_path / "old.npz"))
    back = io.load_pose3d(str(tmp_path / "old.npz"))
    assert back.view_error_px is None and back.view_used is None


def test_view_errors_rebuild_the_arrays_for_a_pose_saved_before_this_change():
    scene = Scene(angles_deg=(0, -60, 60))
    kps = scene.synced_keypoints()
    pose = triangulate.triangulate_sequence(kps, scene.rig())
    errors, used = quality.view_errors(pose.points, kps, scene.rig())
    assert np.allclose(errors, pose.view_error_px, equal_nan=True, atol=1e-6)
    assert (used == pose.view_used).all()


def test_trimmed_to_the_joints_the_skeleton_uses_a_minute_with_four_cameras_stays_under_1_mb():
    frames, cams = int(60 * config.TARGET_FPS), 4
    rng = np.random.default_rng(0)
    raw = Pose3D(fps=30.0, points=np.zeros((frames, J, 3)), num_views=np.full((frames, J), cams),
                 view_error_px=rng.uniform(0, 30, (cams, frames, J)), view_used=rng.uniform(size=(cams, frames, J)) > 0.1)
    q = quality.build(raw, raw, [f"cam{i}" for i in range(cams)])
    trimmed = quality.trim_joints(q, quality.SKELETON_SOURCE_JOINTS)
    assert set(trimmed["joints"]) == set(quality.SKELETON_SOURCE_JOINTS)
    assert set(trimmed["state"]) == set(trimmed["error_cpx"]) == set(quality.SKELETON_SOURCE_JOINTS)
    size = len(json.dumps(trimmed, separators=(",", ":")))
    print(f"one minute, four cameras, {len(trimmed['joints'])} joints: {size / 1e6:.2f} MB")
    assert size < 1_000_000


def test_build_refuses_a_pose_without_the_arrays():
    raw = Pose3D(fps=30.0, points=np.zeros((2, J, 3)), num_views=np.full((2, J), 2))
    with pytest.raises(ValueError, match="view_errors"):
        quality.build(raw, raw, ["a", "b"])


def test_writing_skips_with_a_reason_when_the_arrays_cannot_be_rebuilt(tmp_path):
    """A quality problem must never cost the skeleton: the run goes on without the file, and a stale one is removed."""
    scene = Scene(angles_deg=(0, -60, 60))
    kps = scene.synced_keypoints()
    pose = triangulate.triangulate_sequence(kps, scene.rig())
    old = Pose3D(fps=pose.fps, points=pose.points[:-5], num_views=pose.num_views[:-5])   # frames do not match
    path = tmp_path / "out3d.quality.json"
    path.write_text("{}")                                                              # stale from an earlier run
    reason = quality.write(str(path), old, old, kps, scene.rig())
    assert reason and "frames" in reason
    assert not path.exists()


def test_writing_never_raises_whatever_goes_wrong(tmp_path):
    scene = Scene(angles_deg=(0, -60, 60))
    kps = scene.synced_keypoints()
    pose = triangulate.triangulate_sequence(kps, scene.rig())
    reason = quality.write(str(tmp_path / "no-such-folder" / "out3d.quality.json"), pose, pose, kps, scene.rig())
    assert reason and "could not be written" in reason


def test_writing_rebuilds_missing_arrays_and_writes_the_file(tmp_path):
    scene = Scene(angles_deg=(0, -60, 60))
    kps = scene.synced_keypoints()
    pose = triangulate.triangulate_sequence(kps, scene.rig())
    old = Pose3D(fps=pose.fps, points=pose.points, num_views=pose.num_views)
    path = tmp_path / "out3d.quality.json"
    assert quality.write(str(path), old, old, kps, scene.rig()) is None
    data = json.loads(path.read_text())
    assert data["frames"] == len(pose.points)
    assert data["rebuilt"] is True        # approximate, and the file says so


# ---- whole-take summary (docs/specs/take-results/PLAN.md 1.3; SPEC done check 14) --------------------------
# tests/data/quality_small.json is a hand-made 8-frame file; the counts below were made by hand
# from its letters. The website's test (frontend/test/summary.test.ts) reads the same file and
# quality_small.summary.json, so the browser's rows and the pipeline's summary cannot drift apart.

DATA = Path(__file__).parent / "data"


def small():
    return json.loads((DATA / "quality_small.json").read_text())


def test_the_summary_counts_each_skeleton_joints_frames_by_state():
    s = quality.summary(small())
    assert s["frames"] == 8
    assert s["thresholds_px"] == {"good": 3.0, "bad": 10.0}
    knee = s["joints"]["LeftKnee"]
    # ggssbrfu: a rejected joint (r) counts as bad, the same rule as the website (quality.ts)
    assert (knee["good"], knee["soso"], knee["bad"], knee["filled"], knee["untracked"], knee["unknown"]) == \
        (2 / 8, 2 / 8, 2 / 8, 1 / 8, 1 / 8, 0)
    assert knee["mean_error_px"] == pytest.approx((1 + 2 + 3 + 5 + 12 + 15) / 6, abs=1e-3)


def test_a_joint_made_of_several_takes_the_worst_measured_source_per_frame():
    head = quality.summary(small())["joints"]["Head"]
    # ears gggggggg and gsgfuggg: frame 1 so-so; frame 3 good (a filled-in source is not measured);
    # frame 4 filled in (a source with no position leaves the skeleton joint without one)
    assert (head["good"], head["soso"], head["bad"], head["filled"], head["untracked"]) == (6 / 8, 1 / 8, 0, 1 / 8, 0)
    # the error per frame is the worst measured source's: 2, 4, 2, 1, -, 2.5, 2.5, 2.5
    assert head["mean_error_px"] == pytest.approx(16.5 / 7, abs=1e-3)


def test_a_never_seen_joint_is_untracked_and_one_with_no_sources_is_unknown():
    joints = quality.summary(small())["joints"]
    assert joints["Hip"]["untracked"] == 1 and joints["Hip"]["mean_error_px"] is None
    assert joints["Spine"]["unknown"] == 1 and joints["Spine"]["mean_error_px"] is None
    assert list(joints) == ["Hip", "Spine", "LeftKnee", "Head"]    # the file's rig order


def test_the_summary_gives_each_cameras_mean_error_and_share_of_views_left_out():
    cameras = quality.summary(small())["cameras"]
    assert cameras["a"] == {"mean_error_px": pytest.approx(1.5), "dropped_share": 0.0}
    assert cameras["b"] == {"mean_error_px": pytest.approx(3.0), "dropped_share": 1.0}


def test_the_shared_expected_summary_matches_the_code():
    """The website's test compares its rows to this file, so it must stay what the code makes."""
    expected = json.loads((DATA / "quality_small.summary.json").read_text())
    assert _close(quality.summary(small()), expected)


def _close(a, b):
    if isinstance(a, dict):
        return isinstance(b, dict) and a.keys() == b.keys() and all(_close(a[k], b[k]) for k in a)
    if isinstance(a, float) or isinstance(b, float):
        return a is not None and b is not None and abs(a - b) < 1e-9
    return a == b


def test_summary_of_a_real_file_matches_its_frames_and_only_uses_skeleton_joints():
    scene = Scene(angles_deg=(0, -60, 60))
    kps = scene.synced_keypoints()
    pose = triangulate.triangulate_sequence(kps, scene.rig())
    s = quality.summary(quality.build(pose, pose, [k.camera_id for k in kps]))
    assert s["frames"] == len(pose.points)
    assert set(s["joints"]) == set(quality.RIG_JOINT_SOURCES)
    for shares in s["joints"].values():
        total = sum(shares[k] for k in ("good", "soso", "bad", "filled", "untracked", "unknown"))
        assert total == pytest.approx(1.0)


def test_summary_from_file_never_raises(tmp_path):
    assert quality.summary_from_file(str(tmp_path / "missing.json")) is None
    (tmp_path / "bad.json").write_text("{not json")
    assert quality.summary_from_file(str(tmp_path / "bad.json")) is None
    assert quality.summary_from_file(str(DATA / "quality_small.json"))["frames"] == 8
