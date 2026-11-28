"""mocap_pipeline.report: the per-frame numbers behind the desktop tester's result panel."""
import json

import numpy as np

from mocap_pipeline import config, io, report
from mocap_pipeline.joints import JOINT_INDEX, NUM_JOINTS
from mocap_pipeline.schemas import Keypoints2D, Pose3D, SyncResult

from .conftest import make_rig

FRAMES = 20
CLAPS = {"cam0": 0.5, "cam1": 1.0, "cam2": 0.25}


def project(cam, X):
    Xc = X @ cam.R.T + cam.t
    return (Xc @ cam.K.T)[..., :2] / Xc[..., 2:3], Xc[..., 2]


def write_run(tmp_path, shift_px=0.0, lose=None):
    """A run's files for 3 cameras seeing a still cloud of points; cam2's 2D is shifted by shift_px."""
    rig = make_rig(("cam0", "cam1", "cam2"))
    rng = np.random.default_rng(3)
    X = np.repeat(rng.uniform(-0.5, 0.5, size=(1, NUM_JOINTS, 3)), FRAMES, axis=0)
    X[:, JOINT_INDEX["LEFT_PINKY"]] = np.nan               # never triangulated
    out = tmp_path / "out3d.json"
    common = np.arange(FRAMES) / config.TARGET_FPS
    for cam in rig.cameras:
        # each video at 30 fps, starting so its clap lands on the shared clock's zero
        uv, _ = project(cam, np.nan_to_num(X))
        if cam.camera_id == "cam2":
            uv = uv + np.array([shift_px, 0.0])
        conf = np.ones((FRAMES, NUM_JOINTS))
        conf[:, JOINT_INDEX["LEFT_PINKY"]] = 0.0            # no camera reports it
        if lose is not None and cam.camera_id == "cam0":
            conf[lose] = 0.0                                # cam0 loses the performer in these frames
        io.save_keypoints(Keypoints2D(
            camera_id=cam.camera_id, video_path=f"{cam.camera_id}.mp4", width=1920, height=1080,
            fps=30.0, timestamps=common + CLAPS[cam.camera_id], points=uv, confidence=conf),
            str(tmp_path / f"out3d.keypoints.{cam.camera_id}.npz"), fingerprint={})
    io.save_sync(SyncResult(clap_time_s=CLAPS, common_timestamps=common), str(tmp_path / "out3d.sync.json"))
    io.save_rig(rig, str(tmp_path / "calibration.json"))
    views = np.where(np.isfinite(X[..., 0]), 3, 0)
    io.save_pose3d(Pose3D(fps=30.0, points=X, num_views=views), str(tmp_path / "out3d.pose.npz"))
    return out, rig, X


def test_exact_detections_have_no_error_and_cameras_sit_where_the_rig_says(tmp_path):
    out, rig, _ = write_run(tmp_path)
    r = report.build(out)
    assert len(r["times"]) == FRAMES
    assert "LEFT_PINKY" not in r["joints"] and "NOSE" in r["joints"]
    for cam, c in zip(rig.cameras, r["cameras"]):
        np.testing.assert_allclose(c["position"], -cam.R.T @ cam.t, atol=1e-3)
        assert c["calibration_error_px"] == 1.5
    for c in r["per_camera"]:
        assert c["mean_error_px"] < 0.01
        assert c["lost_fraction"] == 0
        assert all(n == len(r["joints"]) for n in c["seen"])


def test_a_shifted_camera_shows_its_shift_in_pixels_and_millimetres(tmp_path):
    out, rig, X = write_run(tmp_path, shift_px=4.0)
    r = report.build(out)
    cam2 = r["per_camera"][2]
    assert abs(cam2["mean_error_px"] - 4.0) < 0.05
    # millimetres at the performer: pixels x distance / focal length
    _, z = project(rig.cameras[2], np.nan_to_num(X))
    j = [JOINT_INDEX[n] for n in r["joints"]]
    expected_mm = float(np.mean(4.0 * z[0, j] / 1000.0 * 1000.0))
    assert abs(cam2["mean_error_mm"] - expected_mm) < 0.5
    assert r["per_camera"][0]["mean_error_px"] < 0.01


def test_frames_where_a_camera_lost_the_performer_are_counted(tmp_path):
    out, _, _ = write_run(tmp_path, lose=slice(5, 10))
    r = report.build(out)
    cam0 = r["per_camera"][0]
    assert cam0["seen"][5:10] == [0] * 5 and cam0["seen"][0] == len(r["joints"])
    assert cam0["lost_fraction"] == 5 / FRAMES
    assert cam0["error_px"][6] is None
    assert cam0["points"][6][0] == [None, None]


def test_write_puts_the_report_next_to_the_output(tmp_path):
    out, _, _ = write_run(tmp_path)
    path = report.write(out)
    assert path == tmp_path / "out3d.report.json"
    assert json.loads(path.read_text())["version"] == report.VERSION


# ---- what the website's per-camera 2D view needs (desktop port SPEC done check 13) ----

def test_each_point_keeps_how_sure_the_model_was_and_unsure_points_stay_visible(tmp_path):
    out, _, _ = write_run(tmp_path, lose=slice(5, 10))
    r = report.build(out)
    cam0 = r["per_camera"][0]
    nose = r["joints"].index("NOSE")
    # found but unsure: kept with its confidence, so the page can show it as unsure, not as missing
    assert cam0["confidence"][6][nose] == 0.0
    assert cam0["detected"][6][nose] != [None, None]
    assert cam0["points"][6][nose] == [None, None]          # triangulation did not use it
    assert cam0["confidence"][0][nose] == 1.0


def test_each_camera_carries_its_clap_time_so_its_video_plays_in_step(tmp_path):
    out, _, _ = write_run(tmp_path)
    r = report.build(out)
    assert r["clap_time_s"] == CLAPS
    # a skeleton frame's moment in a camera's own video is the shared clock's time plus that camera's clap
    for c in r["cameras"]:
        video_t = r["times"][7] + r["clap_time_s"][c["id"]]
        assert abs(video_t - (7 / 30.0 + CLAPS[c["id"]])) < 1e-3
        assert c["fps"] == 30.0


# ---- scan of the 2D view, 2026-11-28: F3, F6, F8 (report.for_web) ----

def test_a_joint_never_seen_confidently_is_still_listed_with_its_unsure_points(tmp_path):
    """F3: a joint under the cut in every camera for the whole take vanished from the 2D view."""
    out, rig, _ = write_run(tmp_path)
    for cam in rig.cameras:                                   # every camera reports the left ear at 30% only
        kp = io.load_keypoints(str(tmp_path / f"out3d.keypoints.{cam.camera_id}.npz"))
        kp.confidence[:, JOINT_INDEX["LEFT_EAR"]] = 0.3
        io.save_keypoints(kp, str(tmp_path / f"out3d.keypoints.{cam.camera_id}.npz"), fingerprint={})
    web = report.for_web(out, joints=["NOSE", "LEFT_EAR", "LEFT_PINKY"])
    assert web["joints"] == ["NOSE", "LEFT_EAR", "LEFT_PINKY"]
    ear = web["joints"].index("LEFT_EAR")
    cam = web["cameras"][0]
    assert cam["confidence"][3][ear] == 0.3 and cam["detected"][3][ear] != [None, None]
    # a joint the model placed nowhere is listed too, with nothing placed: the page says "not found"
    pinky = web["joints"].index("LEFT_PINKY")
    assert cam["detected"][3][pinky] == [None, None] or cam["confidence"][3][pinky] == 0.0


def test_a_confidence_just_under_the_cut_stays_under_it(tmp_path):
    """F6: 0.495 was stored as 0.5 and shown as used, though the 3D did not use it."""
    out, rig, _ = write_run(tmp_path)
    kp = io.load_keypoints(str(tmp_path / "out3d.keypoints.cam0.npz"))
    kp.confidence[:, JOINT_INDEX["NOSE"]] = 0.4999
    io.save_keypoints(kp, str(tmp_path / "out3d.keypoints.cam0.npz"), fingerprint={})
    web = report.for_web(out, joints=["NOSE"])
    assert web["cameras"][0]["confidence"][5][0] < config.TRIANGULATION_MIN_CONFIDENCE


def test_the_web_file_holds_only_what_the_page_draws(tmp_path):
    """F8: the whole report was built for all joints and every error series before trimming."""
    out, _, _ = write_run(tmp_path)
    web = report.for_web(out, joints=["NOSE", "LEFT_WRIST"])
    assert set(web["cameras"][0]) == {"id", "width", "height", "fps", "clap_time_s", "detected", "confidence", "reprojected"}
    assert len(web["cameras"][0]["detected"][0]) == 2
