"""
run_pipeline.run() with --resume, --stop-after and --detector, with stage 1,
sync's audio search and triangulation replaced by fakes that count their calls.
Calibration is skipped by pre-writing a calibration.json, as a second run would.
"""
import json
import os
from pathlib import Path

import numpy as np
import pytest

from mocap_pipeline import io, metrics, run_pipeline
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
        self.searched = []          # videos whose sync mark was searched for alone (detect_sync_times)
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

    def fake_detect_sync_times(video_paths, signal="clap", threshold=1.0):
        calls.searched.append([os.path.basename(v) for v in video_paths])
        return [9.0] * len(video_paths)       # "found in the audio", distinct from the saved times

    def fake_triangulate(keypoints, rig):
        calls.triangulate += 1
        return make_pose()

    monkeypatch.setattr(detect, "detect_video", fake_detect)
    monkeypatch.setattr(sync, "synchronise", fake_synchronise)
    monkeypatch.setattr(sync, "detect_sync_times", fake_detect_sync_times)
    monkeypatch.setattr(triangulate, "triangulate_sequence", fake_triangulate)
    monkeypatch.setattr(run_pipeline, "camera_types", lambda videos, choices: ["webcam"] * len(videos))
    # detection is faked, so RTMPose's models are not needed: never download them or lock the real cache
    monkeypatch.setattr(run_pipeline, "prefetch_rtmpose_models", lambda mode: [])


    # the fake videos are a few bytes PyAV cannot open; say they last as long as
    # make_keypoints' 12 frames, so saved joints count as the whole video
    monkeypatch.setattr(detect, "video_duration", lambda path: 12 / 29.97)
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


def test_unreadable_audio_stops_the_run_with_sync_advice_but_no_threshold_advice(
        fakes, fake_videos, tmp_path, monkeypatch):
    def unreadable(*a, **kw):
        raise sync.AudioUnreadableError("cam1.mp4: Audio is unreadable.")
    monkeypatch.setattr(sync, "synchronise", unreadable)
    with pytest.raises(SystemExit) as info:
        run(fake_videos, tmp_path)
    message = str(info.value)
    assert message.startswith("cam1.mp4: Audio is unreadable.\n--sync takes one clap time per video")
    assert "--clap-threshold" not in message


def test_a_missing_clap_still_suggests_a_lower_threshold(fakes, fake_videos, tmp_path, monkeypatch):
    def no_clap(*a, **kw):
        raise sync.ClapNotFoundError("cam1.mp4: no clear clap")
    monkeypatch.setattr(sync, "synchronise", no_clap)
    with pytest.raises(SystemExit, match=r"--sync takes one clap time(.|\n)*--clap-threshold 0\.5"):
        run(fake_videos, tmp_path)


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


# ---- saved clap times are reused only for the videos they were found in (#118) ----

def test_replaced_video_searches_for_the_clap_again(fakes, fake_videos, tmp_path, capsys):
    run(fake_videos, tmp_path)
    bump_mtime(fake_videos[1])
    run(fake_videos, tmp_path, resume=True)
    # each clap is cross-checked against camera 0's, so every video is searched again
    assert fakes.sync_clap_times[-1] is None
    out = capsys.readouterr().out
    assert "cam1.mp4 changed since out3d.sync.json was saved, searching for the clap again in every video" in out
    assert "Using saved clap times" not in out.split("cam1.mp4 changed since")[1]


def test_replaced_video_searches_for_the_chirp_again_in_that_video_only(fakes, fake_videos, tmp_path, capsys):
    run(fake_videos, tmp_path, sync_signal="chirp")
    bump_mtime(fake_videos[1])
    run(fake_videos, tmp_path, resume=True, sync_signal="chirp")
    assert fakes.searched == [["cam1.mp4"]]
    assert fakes.sync_clap_times[-1] == [1.0, 9.0]           # cam0 keeps its saved chirp time
    assert "cam1.mp4 changed since out3d.sync.json was saved, searching for the chirp again in it" in \
        capsys.readouterr().out
    metrics = json.loads((tmp_path / "output" / "out3d.metrics.json").read_text())
    assert metrics["sync"]["clap_times_from"] == "saved file and audio"


def test_every_video_replaced_searches_for_the_chirp_in_all(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path, sync_signal="chirp")
    for v in fake_videos:
        bump_mtime(v)
    run(fake_videos, tmp_path, resume=True, sync_signal="chirp")
    assert fakes.sync_clap_times[-1] is None and fakes.searched == []


def test_two_videos_with_one_name_swapping_places_search_again(fakes, tmp_path):
    # #118, second trigger: camera ids for a shared stem are by position
    videos = []
    for folder, body in (("a", b"first phone"), ("b", b"second phone, longer")):
        p = tmp_path / folder / "IMG_0001.MOV"
        p.parent.mkdir()
        p.write_bytes(body)
        videos.append(str(p))
    run(videos, tmp_path)
    run(list(reversed(videos)), tmp_path, resume=True)
    assert fakes.sync_clap_times[-1] is None


def test_unchanged_videos_reuse_the_saved_clap_times(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path)
    run(fake_videos, tmp_path, resume=True)
    assert fakes.sync_clap_times[-1] == [1.0, 1.25] and fakes.searched == []


def test_sync_file_saved_before_videos_were_recorded_is_trusted_once(fakes, fake_videos, tmp_path, capsys):
    out = run(fake_videos, tmp_path)
    sync_path = out.parent / "out3d.sync.json"
    data = json.loads(sync_path.read_text())
    del data["video_fingerprints"]                            # the format main wrote
    sync_path.write_text(json.dumps({"clap_time_s": {"cam0": 2.0, "cam1": 2.5},
                                     "common_timestamps": data["common_timestamps"]}))
    run(fake_videos, tmp_path, resume=True)
    assert fakes.sync_clap_times[-1] == [2.0, 2.5]            # hand-typed times survive
    assert "out3d.sync.json was saved before it recorded its videos, using its clap times this once" in \
        capsys.readouterr().out
    assert "video_fingerprints" in json.loads(sync_path.read_text())


# ---- the sync file's timeline follows the joints it was computed from (#86 part 3) ----

def joints_of_length(monkeypatch, frames):
    from tests.conftest import make_pose
    monkeypatch.setattr(detect, "detect_video", lambda v, m, detector="mediapipe", options=None:
                        make_keypoints(camera_id=Path(v).stem, video_path=v, frames=frames[detector]))
    monkeypatch.setattr(triangulate, "triangulate_sequence",
                        lambda kps, rig: make_pose(frames=len(kps[0].timestamps)))
    monkeypatch.setattr(run_pipeline, "camera_types", lambda videos, choices: ["webcam"] * len(videos))
    monkeypatch.setattr(sync, "detect_sync_times", lambda videos, signal="clap", threshold=1.0: [0.0] * len(videos))
    monkeypatch.setattr(run_pipeline, "prefetch_rtmpose_models", lambda mode: [])


def test_sync_file_timeline_follows_re_detected_joints(monkeypatch, fake_videos, tmp_path):
    joints_of_length(monkeypatch, {"mediapipe": 12, "rtmpose": 60})
    out = run(fake_videos, tmp_path, clap_times=[0.0, 0.0])
    sync_path = out.parent / "out3d.sync.json"
    assert len(io.load_sync(str(sync_path)).common_timestamps) == 12
    run(fake_videos, tmp_path, resume=True, detector="rtmpose")      # same videos, new joints, saved clap times
    frames = len(io.load_sync(str(sync_path)).common_timestamps)
    assert frames == len(io.load_pose3d(str(out.parent / "out3d.pose.npz")).points) == 60


def test_sync_file_timeline_follows_changed_videos(monkeypatch, fake_videos, tmp_path):
    joints_of_length(monkeypatch, {"mediapipe": 12})
    out = run(fake_videos, tmp_path, clap_times=[0.0, 0.0])
    joints_of_length(monkeypatch, {"mediapipe": 60})
    for v in fake_videos:
        bump_mtime(v)
    run(fake_videos, tmp_path, resume=True)
    frames = len(io.load_sync(str(out.parent / "out3d.sync.json")).common_timestamps)
    assert frames == len(json.loads(out.read_text())) == 60


# ---- scan fixes (2026-11-16) ----

def test_switching_from_clap_to_chirp_searches_again(fakes, fake_videos, tmp_path, capsys):
    run(fake_videos, tmp_path)
    run(fake_videos, tmp_path, resume=True, sync_signal="chirp")
    assert fakes.sync_clap_times[-1] is None
    assert "out3d.sync.json was made with the clap" in capsys.readouterr().out


def test_switching_to_chirp_with_one_video_changed_never_mixes_the_two(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path)                       # clap
    bump_mtime(fake_videos[1])
    run(fake_videos, tmp_path, resume=True, sync_signal="chirp")
    assert fakes.searched == [] and fakes.sync_clap_times[-1] is None    # every video, not only cam1


def test_a_new_clap_threshold_searches_again(fakes, fake_videos, tmp_path, capsys):
    run(fake_videos, tmp_path)
    run(fake_videos, tmp_path, resume=True, clap_threshold=0.5)
    assert fakes.sync_clap_times[-1] is None
    assert "clap threshold" in capsys.readouterr().out


def test_same_settings_still_reuse_the_clap_times(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path, sync_signal="chirp", clap_threshold=0.5)
    run(fake_videos, tmp_path, resume=True, sync_signal="chirp", clap_threshold=0.5)
    assert fakes.sync_clap_times[-1] == [1.0, 1.25]


def test_hand_typed_clap_times_are_kept_while_the_videos_are_unchanged(fakes, fake_videos, tmp_path):
    out = run(fake_videos, tmp_path, clap_times=[2.0, 2.5])
    run(fake_videos, tmp_path, resume=True)
    assert fakes.sync_clap_times[-1] is not None                    # taken from the file, not searched
    assert json.loads((out.parent / "out3d.sync.json").read_text())["typed_by_hand"] == ["cam0", "cam1"]


def test_hand_typed_clap_times_ignore_a_new_threshold(fakes, fake_videos, tmp_path):
    out = run(fake_videos, tmp_path, clap_times=[2.0, 2.5])
    run(fake_videos, tmp_path, resume=True, clap_threshold=0.5)
    assert fakes.sync_clap_times[-1] is not None and fakes.triangulate == 1
    assert json.loads((out.parent / "out3d.sync.json").read_text())["typed_by_hand"] == ["cam0", "cam1"]


def test_a_partial_chirp_search_keeps_the_other_cameras_hand_typed_times(fakes, fake_videos, tmp_path, capsys):
    out = run(fake_videos, tmp_path, clap_times=[2.0, 2.5], sync_signal="chirp")
    bump_mtime(fake_videos[1])
    run(fake_videos, tmp_path, resume=True, sync_signal="chirp")
    assert fakes.searched == [["cam1.mp4"]]
    assert json.loads((out.parent / "out3d.sync.json").read_text())["typed_by_hand"] == ["cam0"]
    assert "chirp times typed by hand for cam1 are replaced" in capsys.readouterr().out


def test_replacing_hand_typed_clap_times_says_so(fakes, fake_videos, tmp_path, capsys):
    run(fake_videos, tmp_path, clap_times=[2.0, 2.5])
    bump_mtime(fake_videos[1])
    run(fake_videos, tmp_path, resume=True)
    out = capsys.readouterr().out
    assert fakes.sync_clap_times[-1] is None
    assert "clap times typed by hand for cam0, cam1 are replaced by the audio search" in out
    assert "--sync" in out.split("typed by hand")[1].splitlines()[0]


def test_a_different_mediapipe_model_detects_again(fakes, fake_videos, tmp_path, capsys):
    lite, heavy = tmp_path / "lite.task", tmp_path / "heavy.task"
    lite.write_bytes(b"small model")
    heavy.write_bytes(b"a much larger model file")
    out = tmp_path / "output" / "out3d.json"
    calib = tmp_path / "output" / "calibration.json"
    io.save_rig(make_rig(["cam0", "cam1"]), str(calib))
    for model in (lite, heavy):
        run_pipeline.run(fake_videos, str(out), model_path=str(model), calibration_path=str(calib),
                         smoothing=False, bvh=False, jobs=1, resume=True)
    assert fakes.detect == ["cam0.mp4", "cam1.mp4", "cam0.mp4", "cam1.mp4"]
    assert "was made with another MediaPipe model (lite.task), detecting again" in capsys.readouterr().out


def model_files(tmp_path, monkeypatch):
    default, other = tmp_path / "default.task", tmp_path / "other.task"
    default.write_bytes(b"the default model")
    other.write_bytes(b"another, larger model file")
    monkeypatch.setattr(run_pipeline, "default_model_path", lambda: str(default))
    return default, other


def strip_model_records(out):
    """Rewrite the keypoints files as main wrote them: no model in the fingerprint."""
    for kp_path in out.parent.glob("out3d.keypoints.*.npz"):
        kp, fingerprint = io.load_keypoints(str(kp_path), with_fingerprint=True)
        fingerprint.pop("model", None)
        io.save_keypoints(kp, str(kp_path), fingerprint)


def run_with_model(fake_videos, tmp_path, model, **kw):
    out = tmp_path / "output" / "out3d.json"
    calib = tmp_path / "output" / "calibration.json"
    if not calib.exists():
        io.save_rig(make_rig(["cam0", "cam1"]), str(calib))
    run_pipeline.run(fake_videos, str(out), model_path=model, calibration_path=str(calib),
                     smoothing=False, bvh=False, jobs=1, **kw)
    return out


def test_joints_saved_before_the_model_was_recorded_are_kept_with_the_default_model(
        fakes, fake_videos, tmp_path, monkeypatch):
    model_files(tmp_path, monkeypatch)
    out = run_with_model(fake_videos, tmp_path, None)
    strip_model_records(out)
    run_with_model(fake_videos, tmp_path, None, resume=True)
    assert len(fakes.detect) == 2


def test_joints_saved_before_the_model_was_recorded_are_detected_again_with_another_model(
        fakes, fake_videos, tmp_path, monkeypatch, capsys):
    _, other = model_files(tmp_path, monkeypatch)
    out = run_with_model(fake_videos, tmp_path, None)
    strip_model_records(out)
    run_with_model(fake_videos, tmp_path, str(other), resume=True)
    assert len(fakes.detect) == 4
    assert "does not record its model, and other.task is not the default one, detecting again" in \
        capsys.readouterr().out
    run_with_model(fake_videos, tmp_path, str(other), resume=True)      # recorded now: kept
    assert len(fakes.detect) == 4


def test_the_3d_joints_record_the_files_this_run_used_not_what_is_on_disk_later(fakes, fake_videos, tmp_path, monkeypatch):
    # a second run on the same folder rewrites the sync file while this one calibrates
    out = run(fake_videos, tmp_path)
    sync_path = out.parent / "out3d.sync.json"
    real_load_rig = io.load_rig

    def other_run_meanwhile(path, **kw):
        io.save_sync(make_sync(frames=6), str(sync_path))
        return real_load_rig(path, **kw)
    monkeypatch.setattr(io, "load_rig", other_run_meanwhile)
    bump_mtime(fake_videos[1])
    run(fake_videos, tmp_path, resume=True)
    _, inputs = io.load_pose3d(str(out.parent / "out3d.pose.npz"), with_inputs=True)
    # the clap times and timeline this run worked out, not those in the other run's file
    assert inputs["sync"] != io.sync_checksum(io.load_sync(str(sync_path)))


# ---- rescan fixes (2026-11-16) ----

def test_the_3d_joints_record_the_keypoints_and_calibration_this_run_used(fakes, fake_videos, tmp_path, monkeypatch):
    out = run(fake_videos, tmp_path)
    kp_path = out.parent / "out3d.keypoints.cam1.npz"
    calib = out.parent / "calibration.json"
    real_load_rig = io.load_rig

    def others_meanwhile(path, **kw):
        loaded = real_load_rig(path, **kw)
        kp, fingerprint = io.load_keypoints(str(kp_path), with_fingerprint=True)
        io.save_keypoints(make_keypoints(camera_id="cam1", video_path=fake_videos[1], seed=9), str(kp_path), fingerprint)
        io.save_rig(make_rig(["cam0", "cam1"]), str(calib) + ".x")
        os.replace(str(calib) + ".x", calib)
        rig = make_rig(["cam0", "cam1"])
        rig.cameras[1].t = rig.cameras[1].t + 2.0
        io.save_rig(rig, str(calib))
        return loaded
    monkeypatch.setattr(io, "load_rig", others_meanwhile)
    bump_mtime(fake_videos[0])
    run(fake_videos, tmp_path, resume=True)
    _, inputs = io.load_pose3d(str(out.parent / "out3d.pose.npz"), with_inputs=True)
    assert inputs["keypoints.cam1"] != io.file_checksum(kp_path)
    assert inputs["calibration"] != io.file_checksum(calib)


def test_a_new_threshold_with_the_same_clap_times_keeps_the_3d_joints(fakes, fake_videos, tmp_path, capsys):
    run(fake_videos, tmp_path)
    run(fake_videos, tmp_path, resume=True, clap_threshold=0.9)       # searched again, the fake finds the same
    assert fakes.sync_clap_times[-1] is None
    assert fakes.triangulate == 1
    assert "triangulating again" not in capsys.readouterr().out


def test_typing_the_found_times_again_keeps_the_3d_joints(fakes, fake_videos, tmp_path):
    run(fake_videos, tmp_path)
    run(fake_videos, tmp_path, resume=True, clap_times=[1.0, 1.25])
    assert fakes.triangulate == 1


def test_a_sync_file_with_a_bad_setting_is_damaged_and_searched_again(fakes, fake_videos, tmp_path, capsys):
    out = run(fake_videos, tmp_path)
    sync_path = out.parent / "out3d.sync.json"
    data = json.loads(sync_path.read_text())
    for bad in ({"signal": "clap", "threshold": "high"}, {"signal": "clap", "threshold": None},
                {"signal": "whistle", "threshold": 1.0}):
        data["settings"] = bad
        sync_path.write_text(json.dumps(data))
        run(fake_videos, tmp_path, resume=True)
        assert fakes.sync_clap_times[-1] is None
        assert "out3d.sync.json is damaged" in capsys.readouterr().out


def test_a_video_replaced_during_the_run_stops_it_with_a_plain_message(fakes, fake_videos, tmp_path, monkeypatch):
    run(fake_videos, tmp_path)
    bump_mtime(fake_videos[1])
    real_detect = detect.detect_video

    def detect_while_cam0_is_replaced(video_path, *a, **kw):
        bump_mtime(fake_videos[0], seconds=60)
        return real_detect(video_path, *a, **kw)
    monkeypatch.setattr(detect, "detect_video", detect_while_cam0_is_replaced)
    with pytest.raises(SystemExit, match="cam0.mp4 changed while this run was using it"):
        run(fake_videos, tmp_path, resume=True)


# ---- Opus review fixes (2026-11-20) ----

def test_a_keypoints_fingerprint_holding_text_still_resumes(fakes, fake_videos, tmp_path):
    # a hand-edited file may hold the numbers as text; they still match, and the run must not stop
    out = run(fake_videos, tmp_path)
    kp_path = out.parent / "out3d.keypoints.cam0.npz"
    kp, fingerprint = io.load_keypoints(str(kp_path), with_fingerprint=True)
    fingerprint.update(size=str(fingerprint["size"]), mtime_ns=str(fingerprint["mtime_ns"]))
    io.save_keypoints(kp, str(kp_path), fingerprint)
    run(fake_videos, tmp_path, resume=True)
    assert len(fakes.detect) == 2


def test_joints_without_a_model_record_are_kept_with_a_copy_of_a_missing_default(
        fakes, fake_videos, tmp_path, monkeypatch, capsys):
    default, _ = model_files(tmp_path, monkeypatch)
    out = run_with_model(fake_videos, tmp_path, None)
    strip_model_records(out)
    copy = tmp_path / "elsewhere" / default.name
    copy.parent.mkdir()
    copy.write_bytes(default.read_bytes())
    default.unlink()
    run_with_model(fake_videos, tmp_path, str(copy), resume=True)
    assert len(fakes.detect) == 2
    assert "is not the default one" not in capsys.readouterr().out


def test_joints_without_a_model_record_are_detected_again_with_another_model_when_the_default_is_missing(
        fakes, fake_videos, tmp_path, monkeypatch, capsys):
    default, other = model_files(tmp_path, monkeypatch)
    out = run_with_model(fake_videos, tmp_path, None)
    strip_model_records(out)
    default.unlink()
    run_with_model(fake_videos, tmp_path, str(other), resume=True)
    assert len(fakes.detect) == 4
    assert "other.task is not the default one" in capsys.readouterr().out


def test_a_video_replaced_during_sync_stops_the_run_before_the_sync_file_is_saved(
        fakes, fake_videos, tmp_path, monkeypatch):
    out = run(fake_videos, tmp_path)
    sync_path = out.parent / "out3d.sync.json"
    before = sync_path.read_bytes()
    real_synchronise = sync.synchronise

    def replaced_meanwhile(*a, **kw):
        bump_mtime(fake_videos[1])
        return real_synchronise(*a, **kw)
    monkeypatch.setattr(sync, "synchronise", replaced_meanwhile)
    with pytest.raises(SystemExit, match=r"cam1\.mp4 changed during the clap sync"):
        run(fake_videos, tmp_path, resume=True)
    assert sync_path.read_bytes() == before


def test_a_video_replaced_during_calibration_stops_the_run_before_the_calibration_is_saved(
        fakes, fake_videos, tmp_path, monkeypatch):
    out = run(fake_videos, tmp_path)
    calib = out.parent / "calibration.json"
    before = calib.read_bytes()

    def calibrate_while_replaced(keypoints, *a, **kw):
        bump_mtime(fake_videos[0])
        return make_rig(["cam0", "cam1"]), True
    monkeypatch.setattr(run_pipeline, "calibrate_cameras", calibrate_while_replaced)
    monkeypatch.setattr(run_pipeline.scale_floor, "make_metric", lambda rig, *a, **kw: rig)
    with pytest.raises(SystemExit, match=r"cam0\.mp4 changed during calibration"):
        run(fake_videos, tmp_path, resume=True, recalibrate=True, performer_height_m=1.75)
    assert calib.read_bytes() == before


def save_frames(fake_videos, tmp_path, frames):
    """Overwrite each camera's saved keypoints with `frames[cid]` frames, keeping its fingerprint."""
    paths = io.stage_paths(str(tmp_path / "output" / "out3d.json"), ["cam0", "cam1"])
    for cid, n in frames.items():
        _, fingerprint = io.load_keypoints(str(paths["keypoints"][cid]), with_fingerprint=True)
        io.save_keypoints(make_keypoints(camera_id=cid, video_path=fake_videos[int(cid[-1])], frames=n),
                          str(paths["keypoints"][cid]), fingerprint)


def test_short_saved_keypoints_are_detected_again(fakes, fake_videos, tmp_path, monkeypatch, capsys):
    # A keypoints file saved before detect_video checked for a read that stopped
    # partway: 40 frames (1.3 s) of a video that lasts 100 frames (3.3 s).
    run(fake_videos, tmp_path)
    monkeypatch.setattr(detect, "video_duration", lambda path: 100 / 29.97)
    save_frames(fake_videos, tmp_path, {"cam0": 40, "cam1": 100})
    capsys.readouterr()
    run(fake_videos, tmp_path, resume=True)
    assert fakes.detect == ["cam0.mp4", "cam1.mp4", "cam0.mp4"]   # only the short one again
    out = capsys.readouterr().out
    assert "out3d.keypoints.cam0.npz holds only 1.3 s of the 3.3 s" in out
    assert "an earlier read stopped partway" in out and "add --recalibrate" in out
    assert "Using saved joints for" in out and "cam1.mp4 (out3d.keypoints.cam1.npz)" in out


def test_reused_calibration_warns_after_a_short_file_was_detected_again(fakes, fake_videos, tmp_path,
                                                                        monkeypatch, capsys):
    run(fake_videos, tmp_path)
    monkeypatch.setattr(detect, "video_duration", lambda path: 100 / 29.97)
    save_frames(fake_videos, tmp_path, {"cam0": 40, "cam1": 100})
    capsys.readouterr()
    out_path = run(fake_videos, tmp_path, resume=True)
    out = capsys.readouterr().out
    assert "calibration.json was not remade" in out and "--recalibrate" in out
    assert metrics.load(str(out_path))["stage1"]["redetected_short"] == ["cam0"]


def test_no_warning_when_nothing_was_short(fakes, fake_videos, tmp_path, capsys):
    run(fake_videos, tmp_path)
    run(fake_videos, tmp_path, resume=True)
    assert "was not remade" not in capsys.readouterr().out


def test_video_that_cannot_be_opened_is_detected_again(fakes, fake_videos, tmp_path, monkeypatch, capsys):
    # the saved file cannot be checked against a video PyAV cannot open, so it
    # is not trusted: detection runs again (and fails loudly on a real broken file)
    run(fake_videos, tmp_path)

    def unreadable(path):
        raise detect.UnreadableVideoError(f"{path}: could not open (Invalid data)")
    monkeypatch.setattr(detect, "video_duration", unreadable)
    capsys.readouterr()
    run(fake_videos, tmp_path, resume=True)
    assert fakes.detect == ["cam0.mp4", "cam1.mp4", "cam0.mp4", "cam1.mp4"]
    assert "could not be opened to check out3d.keypoints.cam0.npz against it" in capsys.readouterr().out


def test_video_with_no_length_reuses_its_saved_file_and_says_unchecked(fakes, fake_videos, tmp_path,
                                                                       monkeypatch, capsys):
    run(fake_videos, tmp_path)
    monkeypatch.setattr(detect, "video_duration", lambda path: None)
    capsys.readouterr()
    run(fake_videos, tmp_path, resume=True)
    assert fakes.detect == ["cam0.mp4", "cam1.mp4"]
    assert "(not checked for a cut-off read: the video states no length)" in capsys.readouterr().out
