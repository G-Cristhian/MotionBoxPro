"""
mocap_pipeline/compare_triangulation.py: the desktop tester's comparison of
today's triangulation with C (D-004) on a finished take's saved files.

- a real pipeline run on the synthetic scene (stage 1 replaced, as in
  test_desktop_tester), then the comparison on its files: today's column must
  be the run's own numbers
- hand-made cases with a known answer for the left-out-phone score
- a phone with moderate errors (under today's 15 px drop limit), where C
  should come out better
- missing, damaged and mismatched files give a plain message
"""
import json
from dataclasses import replace

import numpy as np
import pytest

from mocap_pipeline import compare_triangulation as ct
from mocap_pipeline import config, io, run_pipeline
from mocap_pipeline.schemas import SyncResult
from mocap_pipeline.stage1_keypoints import detect
from mocap_pipeline.stage2_reconstruct.weighted_triangulation import ARMS
from tests.synthetic_scene import PERFORMER_HEIGHT_M, Noise, Routine, Scene

SHORT = Routine(stand_s=2.0, walk_s=6.0, perform_s=3.0)      # 11 s: 330 frames, 11 blocks
REALISTIC = Noise(pixel_sigma=1.5, dropout=0.02, outlier=0.005)


# ---- helpers ---------------------------------------------------------------------------------------

def write_run(directory, keypoints, rig, clap_times, detector="mediapipe", videos=None, status="done"):
    """
    The files a finished run leaves, written directly. Returns (out3d.json path, calibration path).
    videos: the run's video paths for out3d.metrics.json (default: one per camera, named after it);
    pass False to write no metrics file.
    """
    out = directory / "out3d.json"
    ids = [c.camera_id for c in rig.cameras]
    paths = io.stage_paths(str(out), ids)
    if videos is not False:
        videos = videos or [str(directory / f"{cid}.mp4") for cid in ids]
        paths["metrics"].write_text(json.dumps({"run": {"status": status, "videos": videos}}))
    for kp, cid in zip(keypoints, ids):
        io.save_keypoints(kp, str(paths["keypoints"][cid]), fingerprint={"size": 0, "mtime_ns": 0, "detector": detector})
    io.save_sync(SyncResult(clap_time_s=dict(zip(ids, clap_times)), common_timestamps=np.arange(3.0)), str(paths["sync"]))
    calib = directory / "calibration.json"
    io.save_rig(rig, str(calib))
    return out, calib


def with_moderate_errors(keypoints, camera, share=0.15, px=10.0, seed=7):
    """A copy of the keypoints with `share` of one phone's joints moved by `px` in a random direction."""
    rng = np.random.default_rng(seed)
    out = [replace(kp, points=kp.points.copy(), confidence=kp.confidence.copy()) for kp in keypoints]
    pts = out[camera].points
    hit = (rng.random(pts.shape[:2]) < share) & np.isfinite(pts).all(axis=2)
    angle = rng.uniform(0, 2 * np.pi, size=pts.shape[:2])
    pts[..., 0] += np.where(hit, px * np.cos(angle), 0.0)
    pts[..., 1] += np.where(hit, px * np.sin(angle), 0.0)
    return out


# ---- a real run --------------------------------------------------------------------------------------

@pytest.fixture(scope="module")
def finished_run(tmp_path_factory):
    """run_pipeline.run on three stand-in videos whose stage 1 result is the synthetic scene's."""
    tmp = tmp_path_factory.mktemp("take")
    scene = Scene(routine=SHORT, fps=(60.0, 30.0, 30.0), clap_s=(1.0, 0.85, 2.3), noise=REALISTIC)
    recorded = {k.video_path: k for k in scene.recorded_keypoints(str(tmp))}
    for path in recorded:
        open(path, "wb").write(b"stand-in for a phone video")
    out = tmp / "output" / "out3d.json"
    calib = tmp / "output" / "calibration.json"
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(detect, "detect_video", lambda video_path, model_path, detector="mediapipe": recorded[str(video_path)])
        run_pipeline.run(list(recorded), str(out), performer_height_m=PERFORMER_HEIGHT_M, model_path="unused",
                         camera=["webcam"] * 3, fov=[65.0] * 3, clap_times=scene.clap_times(), jobs=1,
                         calibration_path=str(calib))
    metrics = json.loads(out.with_suffix(".metrics.json").read_text())
    return out, calib, metrics


def test_the_kept_run_numbers_are_the_runs_own(finished_run):
    out, calib, metrics = finished_run
    report = ct.compare(str(out), str(calib), "savgol")
    r = report["run_numbers"]
    assert r["jitter_mm"] == pytest.approx(metrics["pose_raw"]["jitter_mm"], rel=1e-4)
    assert r["bone_spread_mm"] == pytest.approx(metrics["rig"]["bone_lengths"]["mean_std_m"] * 1000, rel=1e-4)
    assert r["missing_percent"] == pytest.approx(metrics["pose_raw"]["missing_fraction"] * 100, abs=1e-6)
    assert report["scores"]["missing_percent"]["A"] == pytest.approx(r["missing_percent"])


def test_jitter_is_scored_on_the_joints_both_methods_have(finished_run):
    out, calib, _ = finished_run
    keypoints, rig, detector = ct.load_run(str(out), str(calib))
    counted = [ct.MEDIAPIPE_JOINTS.index(j) for j in ct.joints_provided(detector)]
    v = {m: ct.method_values(keypoints, rig, ARMS[m], counted, "savgol") for m in "AC"}
    common = np.isfinite(v["A"]["jitter"]) & np.isfinite(v["C"]["jitter"])
    s = ct.compare(str(out), str(calib))["scores"]["jitter_mm"]
    assert s["A"] == pytest.approx(v["A"]["jitter"][common].mean())
    assert s["C"] == pytest.approx(v["C"]["jitter"][common].mean())
    assert s["points"] == int(common.sum())


def test_the_command_writes_the_report_and_leaves_the_run_alone(finished_run, capsys):
    out, calib, _ = finished_run
    before = {p.name: p.stat().st_mtime_ns for p in out.parent.iterdir()}
    ct.main(["--out", str(out), "--calibration", str(calib)])
    path = ct.comparison_path(str(out))
    assert path.name == "out3d.triangulation_comparison.json" and path.parent == out.parent
    report = json.loads(path.read_text())
    assert report["schema"] == ct.SCHEMA
    assert report["cameras"] == ["cam0", "cam1", "cam2"]
    assert set(report["scores"]) == set(ct.SCORES)
    assert report["held_out"]["available"] and set(report["held_out"]["per_camera"]) == {"cam0", "cam1", "cam2"}
    assert not report["held_out"]["robust_ran"]                    # 3 phones: two left, nothing to vote with
    assert any("hiding one leaves two" in n for n in report["notes"])
    for key in ("held_out_px", "jitter_mm", "bone_spread_mm"):
        s = report["scores"][key]
        assert s["low"] is not None and s["low"] <= s["high"]
        assert s["verdict"] in ("better", "worse", "slightly_better", "slightly_worse", "unclear")
    missing = report["scores"]["missing_percent"]
    assert missing["info_only"] and missing["verdict"] is None and missing["low"] is None
    assert missing["c_adds"] >= 0 and missing["c_drops"] >= 0
    assert report["notes"][-1].startswith("One take is not enough")
    after = {p.name: p.stat().st_mtime_ns for p in out.parent.iterdir() if p.name in before}
    assert after == before                                         # nothing the run wrote was touched
    printed = capsys.readouterr().out
    assert "Hide one phone (px)" in printed and f"Saved triangulation comparison to {path}" in printed


# ---- the left-out-phone score on hand-made cases -------------------------------------------------

def test_perfect_detections_leave_no_left_out_error():
    scene = Scene(routine=Routine(stand_s=1.0, walk_s=1.0, perform_s=1.0))
    kps, rig = scene.synced_keypoints(), scene.rig()
    for m in ("A", "C"):
        err, skipped = ct.held_out_errors(kps, rig, ARMS[m])
        assert np.nanmax(err) < 1e-6
        assert np.isfinite(err).any(axis=(1, 2)).all()              # every phone was scored
        assert skipped == ([True] * 3 if m == "C" else [False] * 3)


def test_a_shifted_phone_is_off_by_exactly_its_shift_when_left_out():
    scene = Scene(routine=Routine(stand_s=1.0, walk_s=1.0, perform_s=1.0))
    kps, rig = scene.synced_keypoints(), scene.rig()
    kps[2] = replace(kps[2], points=kps[2].points + np.array([3.0, 4.0]))      # 5 px
    err, _ = ct.held_out_errors(kps, rig, ARMS["A"])
    assert np.nanmean(err[2]) == pytest.approx(5.0, abs=1e-6)


def test_a_left_out_detection_under_the_confidence_gate_is_not_scored():
    # four phones, so leaving out another phone still leaves two that see the nose
    scene = Scene(angles_deg=(0.0, -60.0, 60.0, 120.0), routine=Routine(stand_s=1.0, walk_s=1.0, perform_s=1.0))
    kps, rig = scene.synced_keypoints(), scene.rig()
    conf = kps[1].confidence.copy()
    conf[:, 0] = 0.1                                                # the nose, under TRIANGULATION_MIN_CONFIDENCE
    kps[1] = replace(kps[1], confidence=conf)
    err, _ = ct.held_out_errors(kps, rig, ARMS["A"])
    assert np.isnan(err[1][:, 0]).all() and np.isfinite(err[0][:, 0]).any()


# ---- C against today on a phone with moderate errors ------------------------------------------------

def test_c_comes_out_better_when_one_phone_has_moderate_errors(tmp_path):
    scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=1.5), seed=3)
    kps = with_moderate_errors(scene.recorded_keypoints(str(tmp_path)), camera=1)
    out, calib = write_run(tmp_path, kps, scene.rig(), scene.clap_times())
    report = ct.compare(str(out), str(calib))
    s = report["scores"]
    # the direction is the point here; the 3% bar is test_verdicts' job
    assert s["jitter_mm"]["verdict"] in ("better", "slightly_better"), s["jitter_mm"]
    assert s["jitter_mm"]["high"] < 0
    assert not report["methods"]["C"]["robust_skipped"]
    assert report["methods"]["C"]["noise_px"]["cam1"] > report["methods"]["C"]["noise_px"]["cam0"]


def test_with_four_phones_the_left_out_score_tests_the_reweighting_too(tmp_path):
    scene = Scene(angles_deg=(0.0, -60.0, 60.0, 120.0), routine=SHORT, noise=Noise(pixel_sigma=1.5), seed=4)
    kps = with_moderate_errors(scene.recorded_keypoints(str(tmp_path)), camera=2)
    out, calib = write_run(tmp_path, kps, scene.rig(), scene.clap_times())
    report = ct.compare(str(out), str(calib))
    assert report["held_out"]["robust_ran"]
    assert not any("hiding one leaves two" in n for n in report["notes"])
    assert report["scores"]["held_out_px"]["verdict"] in ("better", "slightly_better"), report["scores"]["held_out_px"]
    assert report["scores"]["held_out_px"]["high"] < 0


# ---- small takes and two phones --------------------------------------------------------------------

def test_two_phones_have_no_left_out_score_and_say_why(tmp_path):
    scene = Scene(angles_deg=(0.0, -60.0), routine=SHORT, noise=Noise(pixel_sigma=1.5))
    out, calib = write_run(tmp_path, scene.recorded_keypoints(str(tmp_path)), scene.rig(), scene.clap_times())
    report = ct.compare(str(out), str(calib))
    assert not report["held_out"]["available"]
    assert "needs 3 or more phones" in report["held_out"]["reason"]
    assert report["scores"]["held_out_px"]["A"] is None
    assert report["methods"]["C"]["robust_skipped"]
    assert any("With 2 phones" in n for n in report["notes"])
    assert report["scores"]["jitter_mm"]["A"] is not None


def test_a_take_under_ten_seconds_gets_numbers_but_no_ranges(tmp_path):
    scene = Scene(routine=Routine(stand_s=1.0, walk_s=1.5, perform_s=1.0), noise=Noise(pixel_sigma=1.5))
    out, calib = write_run(tmp_path, scene.recorded_keypoints(str(tmp_path)), scene.rig(), scene.clap_times())
    report = ct.compare(str(out), str(calib))
    assert report["resamples"] == 0
    assert report["scores"]["jitter_mm"]["A"] is not None
    assert all(report["scores"][k]["low"] is None and report["scores"][k]["verdict"] is None for k in ct.SCORES)
    assert report["scores"]["jitter_mm"]["range_reason"] == "short"
    assert any("no ranges" in n for n in report["notes"])


# ---- files that are missing or do not belong together ------------------------------------------------

@pytest.fixture
def written(tmp_path):
    scene = Scene(routine=Routine(stand_s=1.0, walk_s=1.0, perform_s=1.0), noise=Noise(pixel_sigma=1.0))
    return write_run(tmp_path, scene.recorded_keypoints(str(tmp_path)), scene.rig(), scene.clap_times())


def message(out, calib) -> str:
    with pytest.raises(SystemExit) as e:
        ct.compare(str(out), str(calib))
    return str(e.value)


def test_no_calibration(written, tmp_path):
    out, calib = written
    calib.unlink()
    assert message(out, calib).startswith("No calibration at")


def test_unreadable_calibration(written):
    out, calib = written
    calib.write_text("{not json")
    assert message(out, calib).startswith("Could not read the calibration")


def test_missing_joints_file_names_the_camera(written):
    out, calib = written
    io.stage_paths(str(out), ["cam1"])["keypoints"]["cam1"].unlink()
    assert "No saved joints for camera cam1" in message(out, calib)


def test_damaged_joints_file(written):
    out, calib = written
    io.stage_paths(str(out), ["cam0"])["keypoints"]["cam0"].write_bytes(b"not an npz")
    assert "Could not read out3d.keypoints.cam0.npz" in message(out, calib)


def test_missing_clap_times(written):
    out, calib = written
    io.stage_paths(str(out))["sync"].unlink()
    assert "No saved clap times" in message(out, calib)


def test_clap_times_for_other_cameras(written):
    out, calib = written
    sync_path = io.stage_paths(str(out))["sync"]
    io.save_sync(SyncResult(clap_time_s={"x": 1.0, "y": 1.0, "z": 1.0}, common_timestamps=np.arange(3.0)), str(sync_path))
    assert "is for other cameras" in message(out, calib)


def test_joints_from_two_detectors(tmp_path):
    scene = Scene(routine=Routine(stand_s=1.0, walk_s=1.0, perform_s=1.0))
    out, calib = write_run(tmp_path, scene.recorded_keypoints(str(tmp_path)), scene.rig(), scene.clap_times())
    kp_path = io.stage_paths(str(out), ["cam2"])["keypoints"]["cam2"]
    kp = io.load_keypoints(str(kp_path))
    io.save_keypoints(kp, str(kp_path), fingerprint={"size": 0, "mtime_ns": 0, "detector": "rtmpose"})
    assert "different detectors" in message(out, calib)


def test_unknown_smoother():
    with pytest.raises(SystemExit, match="smoother must be one of"):
        ct.compare("unused.json", "unused.json", "median")


# ---- the bootstrap helpers ------------------------------------------------------------------------

def test_block_sums_reproduce_the_plain_statistics():
    rng = np.random.default_rng(0)
    values = rng.normal(size=(95, 4))
    values[rng.random(values.shape) < 0.1] = np.nan
    block_of = ct._blocks(95, 30)
    assert block_of[-1] == 3                                       # 30, 30, 30 and a short last block of 5
    full = np.ones((1, 4))
    assert ct._mean_from(ct._mean_sums(values, block_of, 4), full)[0] == pytest.approx(np.nanmean(values))
    expected = np.mean([np.std(c[np.isfinite(c)]) for c in values.T])
    assert ct._spread_from(ct._spread_sums(values, block_of, 4), full)[0] == pytest.approx(expected)


def test_bootstrap_draws_as_many_blocks_as_the_take_has():
    w = ct._bootstrap_weights(11, 200, seed=1)
    assert w.shape == (200, 11)
    assert (w.sum(axis=1) == 11).all()
    assert np.array_equal(w, ct._bootstrap_weights(11, 200, seed=1))


# ---- the run's record must match the calibration ------------------------------------------------------

def test_a_calibration_with_the_cameras_in_another_order_is_refused(written):
    out, calib = written
    meta = json.loads(io.stage_paths(str(out))["metrics"].read_text())
    meta["run"]["videos"] = list(reversed(meta["run"]["videos"]))
    io.stage_paths(str(out))["metrics"].write_text(json.dumps(meta))
    text = message(out, calib)
    assert "different order" in text and "Recalibrate" in text


def test_a_calibration_for_other_cameras_is_refused(written):
    out, calib = written
    io.stage_paths(str(out))["metrics"].write_text(json.dumps({"run": {"status": "done", "videos": ["a.mp4", "b.mp4", "c.mp4"]}}))
    text = message(out, calib)
    assert "is for other cameras" in text and "Recalibrate" in text


def test_an_unfinished_last_run_is_refused(tmp_path):
    scene = Scene(routine=Routine(stand_s=1.0, walk_s=1.0, perform_s=1.0))
    out, calib = write_run(tmp_path, scene.recorded_keypoints(str(tmp_path)), scene.rig(), scene.clap_times(),
                           status="failed")
    assert "did not finish" in message(out, calib)


def test_no_run_record_is_not_an_error(tmp_path):
    scene = Scene(routine=Routine(stand_s=1.0, walk_s=1.0, perform_s=1.0))
    out, calib = write_run(tmp_path, scene.recorded_keypoints(str(tmp_path)), scene.rig(), scene.clap_times(),
                           videos=False)
    assert ct.compare(str(out), str(calib))["frames"] > 0


def test_sync_for_other_cameras_says_recalibrate(written):
    out, calib = written
    sync_path = io.stage_paths(str(out))["sync"]
    io.save_sync(SyncResult(clap_time_s={"x": 1.0, "y": 1.0, "z": 1.0}, common_timestamps=np.arange(3.0)), str(sync_path))
    assert "Recalibrate" in message(out, calib)


# ---- bone spread leaves out frames drawn across long gaps ------------------------------------------------

def test_bone_spread_leaves_out_frames_with_a_long_gap(tmp_path):
    scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=1.5), seed=5)
    kps = scene.recorded_keypoints(str(tmp_path))
    wrist = ct.MEDIAPIPE_JOINTS.index("LEFT_WRIST")
    for kp in kps:                                                  # 2 s gap in every phone: no 3D there
        gap = (kp.timestamps > 4.0) & (kp.timestamps < 6.0)
        kp.points[gap, wrist] = np.nan
        kp.confidence[gap, wrist] = 0.0
    out, calib = write_run(tmp_path, kps, scene.rig(), scene.clap_times())
    report = ct.compare(str(out), str(calib))
    used = report["scores"]["bone_spread_mm"]["frames"]
    assert 0 < used <= report["frames"] - 2 * 30 + 2 * config.MAX_GAP_FILL_FRAMES
    assert any("Bone length wobble uses the" in n for n in report["notes"])
    # the all-frames number (what the run reports) includes the gap and is larger
    assert report["run_numbers"]["bone_spread_mm"] > report["scores"]["bone_spread_mm"]["A"]


# ---- RTMPose joints ---------------------------------------------------------------------------------------

def test_missing_joints_count_only_the_joints_rtmpose_finds(tmp_path):
    scene = Scene(routine=Routine(stand_s=1.0, walk_s=1.0, perform_s=1.0), noise=Noise(pixel_sigma=1.0))
    kps = scene.recorded_keypoints(str(tmp_path))
    rtm = set(ct.joints_provided("rtmpose"))
    for kp in kps:                                                  # what RTMPose leaves out is never there
        for j, name in enumerate(ct.MEDIAPIPE_JOINTS):
            if name not in rtm:
                kp.points[:, j] = np.nan
                kp.confidence[:, j] = 0.0
    out, calib = write_run(tmp_path, kps, scene.rig(), scene.clap_times(), detector="rtmpose")
    report = ct.compare(str(out), str(calib))
    assert report["detector"] == "rtmpose"
    assert report["scores"]["missing_percent"]["A"] < 5.0           # counting all 33 would give about 36%


# ---- the verdict rule ---------------------------------------------------------------------------------------

def fixed(value):
    return lambda w: np.full(len(w), float(value))


def spread(centre, half):
    """A statistic that is `centre` on the full take and spread evenly over +-half across the resamples."""
    return lambda w: np.full(1, float(centre)) if len(w) == 1 else centre + np.linspace(-half, half, len(w))


@pytest.mark.parametrize("c_centre, half, verdict", [
    (9.0, 0.5, "better"),             # -10%, range below zero
    (9.9, 0.05, "slightly_better"),   # -1%, range below zero, under the 3% bar
    (11.0, 0.5, "worse"),
    (10.1, 0.05, "slightly_worse"),
    (9.9, 0.5, "unclear"),            # range includes zero
])
def test_verdicts(c_centre, half, verdict):
    full, boot = np.ones((1, 12)), np.ones((400, 12))
    s = ct._difference(fixed(10.0), spread(c_centre, half), full, boot)
    assert s["verdict"] == verdict, s
    assert s["low"] <= s["difference"] <= s["high"]


def test_no_resamples_means_short_and_too_few_values_means_sparse():
    full = np.ones((1, 12))
    short = ct._difference(fixed(10.0), fixed(9.0), full, None)
    assert short["verdict"] is None and short["range_reason"] == "short" and short["difference"] == -1.0

    def holes(w):                                                   # missing in a fifth of the resamples
        out = np.full(len(w), 9.0)
        out[::5] = np.nan
        return out
    sparse = ct._difference(fixed(10.0), lambda w: np.full(1, 9.0) if len(w) == 1 else holes(w), full,
                            np.ones((400, 12)))
    assert sparse["verdict"] is None and sparse["range_reason"] == "sparse"


def test_with_no_real_difference_a_coloured_verdict_is_rare():
    """Per-frame noise, the same for A and C on average: better or worse must come up under 5% of the time."""
    rng = np.random.default_rng(11)
    F, block = 660, 30
    block_of = ct._blocks(F, block)
    n_blocks = int(block_of[-1]) + 1
    boot = ct._bootstrap_weights(n_blocks, 300, seed=0)
    full = np.ones((1, n_blocks))
    coloured = ranged = 0
    trials = 300
    for _ in range(trials):
        a = rng.normal(10.0, 2.0, size=(F, 12))
        c = rng.normal(10.0, 2.0, size=(F, 12))
        sa, sc = ct._mean_sums(a, block_of, n_blocks), ct._mean_sums(c, block_of, n_blocks)
        s = ct._difference(lambda w: ct._mean_from(sa, w), lambda w: ct._mean_from(sc, w), full, boot)
        coloured += s["verdict"] in ("better", "worse")
        ranged += s["verdict"] != "unclear"
    assert coloured / trials < 0.05, (coloured, ranged)


# ---- tighter checks added after the rescan of db08a33 -------------------------------------------------------

def test_missing_counts_and_bone_frames_follow_each_method_separately(tmp_path, monkeypatch):
    """c_adds is joint-frames today's method lacks and C has (and c_drops the reverse); bone frames need BOTH."""
    scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=1.0), seed=6)
    out, calib = write_run(tmp_path, scene.recorded_keypoints(str(tmp_path)), scene.rig(), scene.clap_times())
    real = ct.method_values

    def planted(keypoints, rig, options, counted, smoother):
        v = dict(real(keypoints, rig, options, counted, smoother))
        F = len(v["missing"])
        v["missing"] = np.zeros_like(v["missing"])
        v["measured"] = np.ones(F, dtype=bool)
        if options is ARMS["A"]:
            v["missing"][:10, 0] = 1                                # today's method lacks 10 joint-frames
            v["measured"][:40] = False
        else:
            v["missing"][20:23, 1] = 1                              # C lacks 3
            v["measured"][-25:] = False
        return v

    monkeypatch.setattr(ct, "method_values", planted)
    report = ct.compare(str(out), str(calib))
    m = report["scores"]["missing_percent"]
    assert (m["c_adds"], m["c_drops"]) == (10, 3)
    assert report["scores"]["bone_spread_mm"]["frames"] == report["frames"] - 40 - 25


def test_a_short_gap_filled_by_the_pipeline_still_counts_as_measured(tmp_path):
    """Same frames used with and without a 5-frame gap (the take's last frame is unmeasured either way)."""
    def frames_used(with_gap: bool) -> int:
        d = tmp_path / ("gap" if with_gap else "none")
        d.mkdir()
        scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=1.0), seed=7)
        kps = scene.recorded_keypoints(str(d))
        if with_gap:
            wrist = ct.MEDIAPIPE_JOINTS.index("LEFT_WRIST")
            for kp in kps:                                          # about 5 frames, well under MAX_GAP_FILL_FRAMES
                gap = (kp.timestamps > 4.0) & (kp.timestamps < 4.15)
                kp.points[gap, wrist] = np.nan
                kp.confidence[gap, wrist] = 0.0
        out, calib = write_run(d, kps, scene.rig(), scene.clap_times())
        return ct.compare(str(out), str(calib))["scores"]["bone_spread_mm"]["frames"]
    assert frames_used(True) == frames_used(False)


def test_exactly_the_bar_counts_and_a_sign_disagreement_is_unclear():
    full, boot = np.ones((1, 12)), np.ones((400, 12))
    assert ct._difference(fixed(100.0), spread(97.0, 0.5), full, boot)["verdict"] == "better"        # -3.0% exactly
    assert ct._difference(fixed(100.0), spread(97.01, 0.5), full, boot)["verdict"] == "slightly_better"
    assert ct._difference(fixed(100.0), spread(103.0, 0.5), full, boot)["verdict"] == "worse"
    # resamples wholly below zero but the whole take above it: the two disagree, so no verdict either way
    odd = lambda w: np.full(1, 101.0) if len(w) == 1 else 90.0 + np.linspace(-0.5, 0.5, len(w))
    assert ct._difference(fixed(100.0), odd, full, boot)["verdict"] == "unclear"


def test_an_eight_second_take_gets_no_range(tmp_path):
    scene = Scene(routine=Routine(stand_s=2.0, walk_s=4.0, perform_s=2.0), noise=Noise(pixel_sigma=1.5))
    out, calib = write_run(tmp_path, scene.recorded_keypoints(str(tmp_path)), scene.rig(), scene.clap_times())
    report = ct.compare(str(out), str(calib))
    assert report["resamples"] == 0 and report["scores"]["jitter_mm"]["range_reason"] == "short"


def test_with_no_real_difference_the_range_alone_excludes_zero_near_its_stated_rate():
    """Pins the percentile level: about 5 to 7% of ranges exclude zero on such data, never most of them."""
    rng = np.random.default_rng(11)
    F, block = 660, 30
    block_of = ct._blocks(F, block)
    n_blocks = int(block_of[-1]) + 1
    boot = ct._bootstrap_weights(n_blocks, 300, seed=0)
    full = np.ones((1, n_blocks))
    one_sided = 0
    trials = 300
    for _ in range(trials):
        sa = ct._mean_sums(rng.normal(10.0, 2.0, size=(F, 12)), block_of, n_blocks)
        sc = ct._mean_sums(rng.normal(10.0, 2.0, size=(F, 12)), block_of, n_blocks)
        s = ct._difference(lambda w: ct._mean_from(sa, w), lambda w: ct._mean_from(sc, w), full, boot)
        one_sided += s["low"] > 0 or s["high"] < 0
    assert 0.02 < one_sided / trials < 0.15, one_sided


def test_a_run_record_without_a_run_section_is_skipped_not_a_crash(written):
    out, calib = written
    for text in ('{"run": null}', '{"run": []}', '[1, 2]', '"x"'):
        io.stage_paths(str(out))["metrics"].write_text(text)
        assert ct.compare(str(out), str(calib))["frames"] > 0


def test_a_run_record_written_on_windows_reads_the_same(written):
    out, calib = written
    windows = ["C:\\takes\\t1\\cam0.mp4", "C:\\takes\\t1\\cam1.mp4", "C:\\takes\\t1\\cam2.mp4"]
    io.stage_paths(str(out))["metrics"].write_text(json.dumps({"run": {"status": "done", "videos": windows}}))
    assert ct.compare(str(out), str(calib))["frames"] > 0
    io.stage_paths(str(out))["metrics"].write_text(json.dumps({"run": {"status": "done", "videos": windows[::-1]}}))
    assert "different order" in message(out, calib)
