"""
run_pipeline.run() with --resume, --stop-after and --detector, with stage 1,
sync's audio search and triangulation replaced by fakes that count their calls.
Calibration is skipped by pre-writing a calibration.json, as a second run would.
"""
import os
from pathlib import Path

import numpy as np
import pytest

from mocap_pipeline import io, run_pipeline
from mocap_pipeline.stage1_keypoints import detect
from mocap_pipeline.stage2_reconstruct import smooth, sync, triangulate
from tests.conftest import make_keypoints, make_pose, make_rig, make_sync


class Calls:
    def __init__(self):
        self.detect = []
        self.detectors = []
        self.options = []
        self.sync_clap_times = []
        self.sync_thresholds = []
        self.triangulate = 0


@pytest.fixture
def fakes(monkeypatch, fake_videos):
    calls = Calls()

    def fake_detect(video_path, model_path, detector="mediapipe", options=None):
        calls.detect.append(os.path.basename(video_path))
        calls.detectors.append(detector)
        calls.options.append(options)
        return make_keypoints(camera_id=Path(video_path).stem, video_path=video_path)

    def fake_synchronise(video_paths, keypoints, clap_times=None, clap_threshold=1.0, signal="clap"):
        calls.sync_clap_times.append(clap_times)
        calls.sync_thresholds.append(clap_threshold)
        if clap_times is None:
            clap_times = [1.0, 1.25]          # "found in the audio"
        ids = [kp.camera_id for kp in keypoints]
        return make_sync(ids), keypoints

    def fake_triangulate(keypoints, rig):
        calls.triangulate += 1
        return make_pose()

    monkeypatch.setattr(detect, "detect_video", fake_detect)
    monkeypatch.setattr(sync, "synchronise", fake_synchronise)
    monkeypatch.setattr(triangulate, "triangulate_sequence", fake_triangulate)
    monkeypatch.setattr(run_pipeline, "camera_types", lambda videos, choices: ["webcam"] * len(videos))
    # detection is faked, so RTMPose's models are not needed: never download them or lock the real cache
    monkeypatch.setattr(run_pipeline, "prefetch_rtmpose_models", lambda mode: [])
    return calls


def run(fake_videos, tmp_path, **kw):
    out = tmp_path / "output" / "out3d.json"
    calib = tmp_path / "output" / "calibration.json"
    if not calib.exists():
        io.save_rig(make_rig(["cam0", "cam1"]), str(calib))
    kw.setdefault("jobs", 1)    # the fakes patch detect_video in this process
    run_pipeline.run(fake_videos, str(out), model_path="unused.task", calibration_path=str(calib),
                     smoothing=False, bvh=False, **kw)
    return out


def bump_mtime(path, seconds=5):
    st = os.stat(path)
    os.utime(path, ns=(st.st_atime_ns + seconds * 10**9, st.st_mtime_ns + seconds * 10**9))


def test_first_run_writes_every_stage_file(fakes, fake_videos, tmp_path):
    out = run(fake_videos, tmp_path)
    paths = io.stage_paths(str(out), ["cam0", "cam1"])
    assert out.exists()
    assert paths["sync"].exists() and paths["pose"].exists()
    assert all(p.exists() for p in paths["keypoints"].values())
    assert fakes.detect == ["cam0.mp4", "cam1.mp4"]
    assert fakes.triangulate == 1
    assert fakes.sync_clap_times == [None]           # audio search ran


def test_resume_skips_detection_sync_and_triangulation(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path)
    run(fake_videos, tmp_path, resume=True)
    assert fakes.detect == ["cam0.mp4", "cam1.mp4"]  # no new detections
    assert fakes.triangulate == 1
    assert fakes.sync_clap_times[-1] == [1.0, 1.25]  # saved clap times reused


def test_without_resume_everything_reruns(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path)
    run(fake_videos, tmp_path)
    assert fakes.detect == ["cam0.mp4", "cam1.mp4"] * 2
    assert fakes.triangulate == 2


def test_changed_video_is_detected_again(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path)
    bump_mtime(fake_videos[1])
    run(fake_videos, tmp_path, resume=True)
    assert fakes.detect == ["cam0.mp4", "cam1.mp4", "cam1.mp4"]
    assert fakes.triangulate == 2                    # a new keypoints file makes the pose stale


def a_different_rig():
    rig = make_rig(["cam0", "cam1"])
    rig.cameras[1].t = rig.cameras[1].t + 1.0
    return rig


def test_new_calibration_retriangulates(fakes, fake_videos, tmp_path, capsys):
    run(fake_videos, tmp_path)
    io.save_rig(a_different_rig(), str(tmp_path / "output" / "calibration.json"))
    run(fake_videos, tmp_path, resume=True)
    assert len(fakes.detect) == 2
    assert fakes.triangulate == 2
    assert "the calibration changed since out3d.pose.npz was saved, triangulating again" in capsys.readouterr().out


def test_explicit_sync_overrides_saved(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path)
    run(fake_videos, tmp_path, resume=True, clap_times=[2.0, 2.5])
    assert fakes.sync_clap_times[-1] == [2.0, 2.5]
    assert io.load_sync(str(tmp_path / "output" / "out3d.sync.json")).clap_time_s["cam0"] == 1.0  # fake ignores input, file rewritten


def test_detector_reaches_stage_1(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path, detector="rtmpose")
    assert fakes.detectors == ["rtmpose", "rtmpose"]


def test_switching_detector_detects_again(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path)
    run(fake_videos, tmp_path, resume=True, detector="rtmpose")
    assert fakes.detectors == ["mediapipe"] * 2 + ["rtmpose"] * 2
    assert fakes.triangulate == 2                    # new joints make the pose stale


def test_same_detector_resumes(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path, detector="rtmpose")
    run(fake_videos, tmp_path, resume=True, detector="rtmpose")
    assert fakes.detectors == ["rtmpose"] * 2


def test_saved_joints_without_a_detector_count_as_mediapipe(fakes, fake_videos, tmp_path):
    out = run(fake_videos, tmp_path)
    for cid, kp_path in io.stage_paths(str(out), ["cam0", "cam1"])["keypoints"].items():
        kp = io.load_keypoints(str(kp_path))            # rewrite as saved before --detector existed
        io.save_keypoints(kp, str(kp_path), io.video_fingerprint(str(tmp_path / f"{cid}.mp4")))
    run(fake_videos, tmp_path, resume=True)
    assert len(fakes.detect) == 2                       # still reused
    run(fake_videos, tmp_path, resume=True, detector="rtmpose")
    assert fakes.detectors[-2:] == ["rtmpose", "rtmpose"]


def test_clap_threshold_reaches_the_clap_search(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path, clap_threshold=0.5)
    assert fakes.sync_thresholds == [0.5]
    with pytest.raises(ValueError, match="clap_threshold"):
        run(fake_videos, tmp_path, clap_threshold=0)


def test_unknown_detector_is_rejected(fakes, fake_videos, tmp_path):
    with pytest.raises(ValueError, match="detector"):
        run(fake_videos, tmp_path, detector="openpose")


def test_unknown_smoother_is_rejected(fakes, fake_videos, tmp_path):
    with pytest.raises(ValueError, match="smoother"):
        run(fake_videos, tmp_path, smoother="kalman")


def test_smoother_reaches_stage_2c_on_every_run(fakes, fake_videos, tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(smooth, "smooth", lambda pose, method=None: seen.append(method) or pose)
    out = tmp_path / "output" / "out3d.json"
    calib = tmp_path / "output" / "calibration.json"
    io.save_rig(make_rig(["cam0", "cam1"]), str(calib))
    for kw in ({}, {"resume": True, "smoother": "butterworth"}, {"resume": True, "smoother": "savgol"}):
        run_pipeline.run(fake_videos, str(out), model_path="unused.task", calibration_path=str(calib),
                         bvh=False, jobs=1, **kw)
    assert seen == ["savgol", "butterworth", "savgol"]   # smoothing reruns under --resume, with the chosen filter
    assert fakes.triangulate == 1                        # on the same triangulation


def test_stop_after_keypoints(fakes, fake_videos, tmp_path):
    out = tmp_path / "output" / "out3d.json"
    run_pipeline.run(fake_videos, str(out), model_path="unused.task", stop_after="keypoints", jobs=1)
    paths = io.stage_paths(str(out), ["cam0", "cam1"])
    assert all(p.exists() for p in paths["keypoints"].values())
    assert not paths["sync"].exists() and not out.exists()
    assert fakes.sync_clap_times == []


def test_stop_after_rejects_unknown_stage(fakes, fake_videos, tmp_path):
    with pytest.raises(ValueError):
        run_pipeline.run(fake_videos, str(tmp_path / "o.json"), stop_after="smooth")


def test_five_videos_run_and_one_is_rejected(fakes, tmp_path):
    """No maximum camera count (D-024); the minimum of 2 stays (D-002)."""
    videos = []
    for c in range(5):
        p = tmp_path / f"cam{c}.mp4"
        p.write_bytes(b"not really a video " + p.name.encode())
        videos.append(str(p))
    calib = tmp_path / "output" / "calibration.json"
    io.save_rig(make_rig([f"cam{c}" for c in range(5)]), str(calib))
    run_pipeline.run(videos, str(tmp_path / "output" / "out3d.json"), model_path="unused.task",
                     calibration_path=str(calib), smoothing=False, bvh=False, jobs=1)
    assert fakes.detect == [f"cam{c}.mp4" for c in range(5)]

    with pytest.raises(ValueError, match="at least 2"):
        run_pipeline.run(videos[:1], str(tmp_path / "output" / "one.json"), model_path="unused.task")


def test_duplicate_video_stems_get_unique_ids(tmp_path):
    a = tmp_path / "a" / "IMG_0001.MOV"
    b = tmp_path / "b" / "IMG_0001.MOV"
    assert run_pipeline.camera_ids_for([str(a), str(b)]) == ["cam0_IMG_0001", "cam1_IMG_0001"]
    assert run_pipeline.camera_ids_for(["x/cam0.mp4", "y/cam1.mp4"]) == ["cam0", "cam1"]


def test_rtmpose_mode_reaches_stage_1(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path, detector="rtmpose", rtmpose_mode="lightweight")
    assert fakes.options == [{"mode": "lightweight", "device": "cpu", "detect_every": 1}] * 2
    run(fake_videos, tmp_path)                            # MediaPipe gets no options
    assert fakes.options[-2:] == [None, None]


def test_changing_rtmpose_mode_detects_again(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path, detector="rtmpose")
    run(fake_videos, tmp_path, resume=True, detector="rtmpose", rtmpose_mode="lightweight")
    assert len(fakes.detect) == 4
    run(fake_videos, tmp_path, resume=True, detector="rtmpose", rtmpose_mode="lightweight")
    assert len(fakes.detect) == 4                         # same settings: reused


def test_rtmpose_joints_saved_before_the_mode_option_count_as_balanced(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path, detector="rtmpose")       # default mode adds nothing to the fingerprint
    for kp_path in io.stage_paths(str(tmp_path / "output" / "out3d.json"), ["cam0", "cam1"])["keypoints"].values():
        _, fingerprint = io.load_keypoints(str(kp_path), with_fingerprint=True)
        assert "detector_settings" not in fingerprint
    run(fake_videos, tmp_path, resume=True, detector="rtmpose", rtmpose_mode="balanced")
    assert len(fakes.detect) == 2


def test_unknown_rtmpose_mode_is_rejected(fakes, fake_videos, tmp_path):
    with pytest.raises(ValueError, match="rtmpose_mode must be one of"):
        run(fake_videos, tmp_path, detector="rtmpose", rtmpose_mode="turbo")


def test_device_is_not_a_different_setting_for_resume(fakes, fake_videos, tmp_path, monkeypatch):
    run(fake_videos, tmp_path, detector="rtmpose")
    monkeypatch.setattr(run_pipeline, "check_rtmpose_device", lambda device: None)   # pretend a GPU
    run(fake_videos, tmp_path, resume=True, detector="rtmpose", rtmpose_device="cuda")
    assert len(fakes.detect) == 2                         # same joints, only faster to make


def test_missing_gpu_stops_before_any_detection(fakes, fake_videos, tmp_path, monkeypatch):
    def no_gpu(device):
        raise RuntimeError("RTMPose on the GPU needs onnxruntime-gpu")
    monkeypatch.setattr(run_pipeline, "check_rtmpose_device", no_gpu)
    with pytest.raises(RuntimeError, match="onnxruntime-gpu"):
        run(fake_videos, tmp_path, detector="rtmpose", rtmpose_device="cuda")
    assert fakes.detect == []


def test_changing_detect_every_detects_again(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path, detector="rtmpose")
    run(fake_videos, tmp_path, resume=True, detector="rtmpose", rtmpose_detect_every=5)
    assert len(fakes.detect) == 4
    assert fakes.options[-1]["detect_every"] == 5


def test_detect_every_must_be_positive(fakes, fake_videos, tmp_path):
    with pytest.raises(ValueError, match="rtmpose_detect_every must be 1 or more"):
        run(fake_videos, tmp_path, detector="rtmpose", rtmpose_detect_every=0)


# ---- damaged stage files are redone, not a crash (#86 part 2) ----

def cut_in_half(path):
    data = Path(path).read_bytes()
    Path(path).write_bytes(data[: len(data) // 2])


def test_cut_short_keypoints_are_detected_again(fakes, fake_videos, tmp_path, capsys):
    out = run(fake_videos, tmp_path)
    cut_in_half(out.parent / "out3d.keypoints.cam1.npz")
    run(fake_videos, tmp_path, resume=True)
    assert fakes.detect == ["cam0.mp4", "cam1.mp4", "cam1.mp4"]
    assert "out3d.keypoints.cam1.npz is damaged" in capsys.readouterr().out
    io.load_keypoints(str(out.parent / "out3d.keypoints.cam1.npz"))       # and readable again


def test_cut_short_sync_file_searches_for_the_clap_again(fakes, fake_videos, tmp_path, capsys):
    out = run(fake_videos, tmp_path)
    cut_in_half(out.parent / "out3d.sync.json")
    run(fake_videos, tmp_path, resume=True)
    assert fakes.sync_clap_times[-1] is None                 # searched in the audio again
    assert "out3d.sync.json is damaged" in capsys.readouterr().out
    io.load_sync(str(out.parent / "out3d.sync.json"))


def test_cut_short_3d_joints_are_triangulated_again(fakes, fake_videos, tmp_path, capsys):
    out = run(fake_videos, tmp_path)
    cut_in_half(out.parent / "out3d.pose.npz")
    run(fake_videos, tmp_path, resume=True)
    assert fakes.triangulate == 2
    assert "out3d.pose.npz is damaged" in capsys.readouterr().out


# ---- the saved 3D joints are reused only if every input is the same file content (#86 part 1, #134) ----

def test_touched_but_unchanged_calibration_does_not_retriangulate(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path)
    bump_mtime(tmp_path / "output" / "calibration.json")
    run(fake_videos, tmp_path, resume=True)
    assert fakes.triangulate == 1


def test_older_calibration_file_retriangulates(fakes, fake_videos, tmp_path, capsys):
    # #134: a different calibration file that is older than the saved joints
    out = run(fake_videos, tmp_path)
    other = tmp_path / "older.json"
    io.save_rig(a_different_rig(), str(other))
    older = os.stat(out.parent / "out3d.pose.npz").st_mtime_ns - 3600 * 10**9
    os.utime(other, ns=(older, older))
    run_pipeline.run(fake_videos, str(out), model_path="unused.task", calibration_path=str(other),
                     smoothing=False, bvh=False, jobs=1, resume=True)
    assert fakes.triangulate == 2
    assert "the calibration changed" in capsys.readouterr().out


def test_changed_joints_with_the_same_file_time_retriangulate(fakes, fake_videos, tmp_path, capsys):
    # #86 part 1, without luck: the new joints file has exactly the saved 3D joints' time
    out = run(fake_videos, tmp_path)
    kp_path = out.parent / "out3d.keypoints.cam1.npz"
    pose_path = out.parent / "out3d.pose.npz"
    _, fingerprint = io.load_keypoints(str(kp_path), with_fingerprint=True)
    io.save_keypoints(make_keypoints(camera_id="cam1", video_path=fake_videos[1], seed=7), str(kp_path), fingerprint)
    same = os.stat(pose_path).st_mtime_ns
    os.utime(kp_path, ns=(same, same))
    run(fake_videos, tmp_path, resume=True)
    assert fakes.detect == ["cam0.mp4", "cam1.mp4"]           # the joints file itself is reused
    assert fakes.triangulate == 2
    assert "cam1's joints changed since out3d.pose.npz was saved" in capsys.readouterr().out


def test_3d_joints_saved_before_inputs_were_recorded_are_rebuilt_once(fakes, fake_videos, tmp_path, capsys):
    out = run(fake_videos, tmp_path)
    pose_path = out.parent / "out3d.pose.npz"
    pose = io.load_pose3d(str(pose_path))
    np.savez_compressed(pose_path, fps=np.array(float(pose.fps)),          # the format main wrote
                        points=np.asarray(pose.points, dtype=np.float32),
                        num_views=np.asarray(pose.num_views, dtype=np.int16))
    run(fake_videos, tmp_path, resume=True)
    assert fakes.triangulate == 2
    assert "out3d.pose.npz was saved before it recorded its inputs, triangulating again" in capsys.readouterr().out
    run(fake_videos, tmp_path, resume=True)
    assert fakes.triangulate == 2
