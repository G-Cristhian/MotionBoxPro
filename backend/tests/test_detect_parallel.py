"""
Stage 1 run several videos at a time (run_pipeline._detect_videos) and the
report of which videos failed. The parallel path really spawns processes, so
the stand-in worker is a module-level function the child can import.
"""
import errno
import os
import sys
from pathlib import Path

import pytest

from mocap_pipeline import config, io, metrics, run_pipeline
from mocap_pipeline.stage1_keypoints import detect
from tests.conftest import make_keypoints


def fake_worker(video, model_path, detector, kp_path, fingerprint, camera_id, queue):
    """Stands in for _detect_worker in a child process: prints like detect.py, saves a joints file, fails on 'bad'."""
    writer = run_pipeline._QueueWriter(queue, camera_id)
    sys.stdout = writer
    try:
        for f in (30, 60):
            print(f"progress: detect {video} {f}/60")
        if Path(video).name.startswith("bad"):
            raise ValueError(f"No frames could be read from video: {video}")
        io.save_keypoints(make_keypoints(camera_id=camera_id, video_path=video), kp_path, fingerprint)
        return camera_id, 0.25
    finally:
        writer.close()
        sys.stdout = sys.__stdout__


def todo_for(tmp_path, names):
    out = []
    for name in names:
        video = tmp_path / name
        video.write_bytes(b"stand-in")
        cid = video.stem
        out.append((str(video), cid, tmp_path / f"out3d.keypoints.{cid}.npz", {"detector": "mediapipe"}))
    return out


def test_detect_jobs_auto_and_explicit(monkeypatch):
    monkeypatch.setattr(config, "DETECT_MAX_AUTO_JOBS", 4)
    monkeypatch.setattr(run_pipeline.os, "cpu_count", lambda: 8)
    assert run_pipeline.detect_jobs(3, 0) == 3            # one per video
    assert run_pipeline.detect_jobs(6, 0) == 4            # capped by the auto limit
    monkeypatch.setattr(run_pipeline.os, "cpu_count", lambda: 2)
    assert run_pipeline.detect_jobs(6, 0) == 2            # capped by the cores
    assert run_pipeline.detect_jobs(6, 3) == 3            # explicit
    assert run_pipeline.detect_jobs(2, 3) == 2            # never more than the videos
    with pytest.raises(ValueError, match="jobs"):
        run_pipeline.detect_jobs(2, -1)


def test_videos_are_detected_in_parallel_and_their_lines_relayed(tmp_path, capsys):
    todo = todo_for(tmp_path, ["cam0.mp4", "cam1.mp4", "cam2.mp4"])
    seconds, failures = run_pipeline._detect_videos(todo, "unused", "mediapipe", 3, worker=fake_worker)
    assert failures == {}
    assert set(seconds) == {"cam0", "cam1", "cam2"}
    for _, cid, kp_path, _ in todo:
        assert io.load_keypoints(str(kp_path)).camera_id == cid
    out = capsys.readouterr().out
    for _, cid, _, _ in todo:
        assert f"progress: detect {tmp_path / cid}.mp4 60/60" in out    # the child's prints reached this process
        assert f"Detected joints in {tmp_path / cid}.mp4" in out


def test_one_bad_video_does_not_stop_the_others(tmp_path, capsys):
    todo = todo_for(tmp_path, ["cam0.mp4", "bad.mp4", "cam2.mp4"])
    seconds, failures = run_pipeline._detect_videos(todo, "unused", "mediapipe", 2, worker=fake_worker)
    assert set(seconds) == {"cam0", "cam2"}
    assert list(failures) == ["bad"] and failures["bad"].startswith("ValueError: No frames could be read")
    assert (tmp_path / "out3d.keypoints.cam0.npz").exists() and (tmp_path / "out3d.keypoints.cam2.npz").exists()
    assert not (tmp_path / "out3d.keypoints.bad.npz").exists()
    assert "Detection failed for" in capsys.readouterr().out


def test_run_reports_every_failed_file_and_keeps_the_good_ones(tmp_path, monkeypatch):
    def fake_detect(video_path, model_path, detector="mediapipe"):
        if "bad" in str(video_path):
            raise RuntimeError("cannot decode")
        return make_keypoints(camera_id=Path(video_path).stem, video_path=video_path)

    monkeypatch.setattr(detect, "detect_video", fake_detect)
    videos = []
    for name in ("cam0.mp4", "bad1.mp4", "bad2.mp4"):
        (tmp_path / name).write_bytes(b"x")
        videos.append(str(tmp_path / name))
    out = tmp_path / "output" / "out3d.json"

    with pytest.raises(SystemExit) as info:
        run_pipeline.run(videos, str(out), model_path="unused", jobs=1)

    message = str(info.value)
    assert "Detection failed for bad1.mp4: RuntimeError: cannot decode" in message
    assert "Detection failed for bad2.mp4: RuntimeError: cannot decode" in message
    assert message.splitlines()[-1].startswith("Detection failed for 2 of 3 video(s): bad1.mp4, bad2.mp4")
    assert "--resume" in message
    assert (out.parent / "out3d.keypoints.cam0.npz").exists()      # the good one is saved for --resume
    m = metrics.load(str(out))
    assert m["run"]["status"] == "failed" and set(m["stage1"]["failed"]) == {"bad1", "bad2"}


def rtmpose_run(tmp_path, monkeypatch, prefetch, error=RuntimeError("stop after detection")):
    """run_pipeline.run with RTMPose and three videos, recording the prefetch and the detection, in order;
    every video's detection raises `error`."""
    events = []
    monkeypatch.setattr(run_pipeline, "prefetch_rtmpose_models", lambda mode: events.append(("prefetch", mode)) or prefetch(mode))
    monkeypatch.setattr(run_pipeline, "rtmpose_damaged_model_advice", lambda mode: f"DELETE-ADVICE {mode}")

    def fake_detect(video_path, model_path, detector="mediapipe", options=None):
        events.append(("detect", Path(video_path).name))
        raise error

    monkeypatch.setattr(detect, "detect_video", fake_detect)
    videos = []
    for name in ("cam0.mp4", "cam1.mp4", "cam2.mp4"):
        (tmp_path / name).write_bytes(b"x")
        videos.append(str(tmp_path / name))
    with pytest.raises(SystemExit) as info:
        run_pipeline.run(videos, str(tmp_path / "out" / "out3d.json"), model_path="unused", jobs=1,
                         detector="rtmpose", rtmpose_mode="performance")
    return events, str(info.value)


def test_rtmpose_models_are_fetched_once_before_any_video_is_detected(tmp_path, monkeypatch):
    events, _ = rtmpose_run(tmp_path, monkeypatch, lambda mode: ["det.onnx", "pose.onnx"])
    assert events[0] == ("prefetch", "performance")
    assert [e for e in events if e[0] == "prefetch"] == [("prefetch", "performance")]
    assert [e[1] for e in events if e[0] == "detect"] == ["cam0.mp4", "cam1.mp4", "cam2.mp4"]


def test_a_failed_model_download_stops_the_run_before_detection(tmp_path, monkeypatch):
    def offline(mode):
        raise OSError("no network")

    events, message = rtmpose_run(tmp_path, monkeypatch, offline)
    assert not [e for e in events if e[0] == "detect"]
    assert message.startswith("Could not download RTMPose's performance models: OSError: no network")
    # cause unknown: the internet first, then the damaged-download fix, on the last line the tester shows
    last = message.splitlines()[-1]
    assert "check the internet connection" in last.lower() and "DELETE-ADVICE performance" in last


def raising(error):
    def prefetch(mode):
        raise error
    return prefetch


@pytest.mark.parametrize("text", ["File is not a zip file", "Bad CRC-32 for file 'end2end.onnx'"])
def test_a_cut_off_download_says_which_files_to_delete(tmp_path, monkeypatch, text):
    import zipfile
    _, message = rtmpose_run(tmp_path, monkeypatch, raising(zipfile.BadZipFile(text)))
    last = message.splitlines()[-1]
    assert last.startswith("A model download was cut off and kept: DELETE-ADVICE performance")
    assert "internet" not in last


def test_no_network_says_only_to_check_the_connection(tmp_path, monkeypatch):
    import urllib.error
    monkeypatch.setattr(run_pipeline, "rtmpose_cache_dir", lambda: "/cache/checkpoints")
    _, message = rtmpose_run(tmp_path, monkeypatch, raising(urllib.error.URLError("Name or service not known")))
    last = message.splitlines()[-1]
    assert last == ("rtmlib downloads them on first use into /cache/checkpoints; "
                    "check the internet connection and run again.")


def test_missing_rtmlib_says_to_install_the_requirements(tmp_path, monkeypatch):
    _, message = rtmpose_run(tmp_path, monkeypatch, raising(ModuleNotFoundError("No module named 'rtmlib'")))
    last = message.splitlines()[-1]
    assert "pip install -r requirements.txt" in last and "internet" not in last and "DELETE" not in last


def test_the_models_are_fetched_before_the_detection_processes_start(tmp_path, monkeypatch):
    # the case the prefetch exists for: several processes, each of which would otherwise download
    events = []
    monkeypatch.setattr(run_pipeline, "prefetch_rtmpose_models", lambda mode: events.append(("prefetch", mode)))
    monkeypatch.setattr(run_pipeline.os, "cpu_count", lambda: 8)

    def fake_detect_videos(todo, model_path, detector, jobs, worker=None, options=None):
        events.append(("pool", jobs))
        return {}, {cid: "RuntimeError: stop" for _, cid, _, _ in todo}

    monkeypatch.setattr(run_pipeline, "_detect_videos", fake_detect_videos)
    videos = []
    for name in ("cam0.mp4", "cam1.mp4", "cam2.mp4"):
        (tmp_path / name).write_bytes(b"x")
        videos.append(str(tmp_path / name))
    with pytest.raises(SystemExit):
        run_pipeline.run(videos, str(tmp_path / "out" / "out3d.json"), model_path="unused", jobs=2,
                         detector="rtmpose", rtmpose_mode="lightweight")
    assert events == [("prefetch", "lightweight"), ("pool", 2)]


BROKEN_MODEL = RuntimeError("[ONNXRuntimeError] : 7 : INVALID_PROTOBUF : Load model from "
                            "/c/rtmpose-x.onnx failed:Protobuf parsing failed.")
WRONG_NETWORK = RuntimeError("[ONNXRuntimeError] : 2 : INVALID_ARGUMENT : Got invalid dimensions for input: "
                             "input for the following indices index: 2 Got: 416 Expected: 256")


EMPTY_MODEL = RuntimeError("[ONNXRuntimeError] : 2 : INVALID_ARGUMENT : Load model from /c/rtmpose-x.onnx "
                           "failed:No graph was found in the protobuf.")
MISSING_MODEL = RuntimeError("[ONNXRuntimeError] : 3 : NO_SUCHFILE : Load model from /c/x.onnx failed. File doesn't exist")


@pytest.mark.parametrize("error", [BROKEN_MODEL, WRONG_NETWORK, EMPTY_MODEL, MISSING_MODEL])
def test_a_damaged_cached_model_says_which_files_to_delete(tmp_path, monkeypatch, error):
    _, message = rtmpose_run(tmp_path, monkeypatch, lambda mode: ["det.onnx", "pose.onnx"], error=error)
    last = message.splitlines()[-1]
    assert "a file in its model cache is damaged: DELETE-ADVICE performance" in last
    assert "Every video failed the same way" not in last


def test_other_failures_alike_do_not_say_to_delete_models(tmp_path, monkeypatch):
    # one error for every video that is not a damaged model: the setup advice, not the delete advice
    error = RuntimeError("onnxruntime could not find a provider")
    _, message = rtmpose_run(tmp_path, monkeypatch, lambda mode: ["det.onnx", "pose.onnx"], error=error)
    assert "Every video failed the same way" in message
    assert "DELETE-ADVICE" not in message


@pytest.mark.parametrize("error, said", [
    (MemoryError(), "The computer ran out of memory while detecting"),
    (MemoryError("Unable to allocate 1.2 GiB for an array with shape (1800, 1080, 1920) and data type uint8"),
     "The computer ran out of memory while detecting"),
    (OSError(28, "No space left on device"), "The computer ran out of disk space while detecting"),
    (OSError(122, "Disk quota exceeded"), "The computer ran out of disk space while detecting"),
    (RuntimeError("[WinError 112] There is not enough space on the disk"), "The computer ran out of disk space while detecting"),
])
def test_running_out_of_memory_or_disk_is_not_blamed_on_the_setup(tmp_path, monkeypatch, error, said):
    # memory or disk running out fails every video the same way too, but the setup is fine; the advice says
    # which ran out, so the person frees the right one
    _, message = rtmpose_run(tmp_path, monkeypatch, lambda mode: ["det.onnx", "pose.onnx"], error=error)
    last = message.splitlines()[-1]
    assert "Every video failed the same way" not in last
    assert "the cause is the setup" not in last
    assert "DELETE-ADVICE" not in last and "Check the files" not in last
    assert said in last
    assert "memory or disk" not in last
    if "disk" in said:
        assert "memory" not in last and "--jobs 1" not in last
    else:
        assert "--jobs 1" in last


def test_a_worker_that_died_without_a_word_gets_hedged_advice(tmp_path, monkeypatch):
    # most often memory, but a native crash (no AVX, a broken onnxruntime) looks the same, and that is the setup
    error = RuntimeError("A process in the process pool was terminated abruptly while the future was running")
    _, message = rtmpose_run(tmp_path, monkeypatch, lambda mode: ["det.onnx", "pose.onnx"], error=error)
    last = message.splitlines()[-1]
    assert "Every video failed the same way" not in last
    assert "neither the setup nor the videos" not in last
    assert "Most often the computer did not have enough memory" in last
    assert "If it keeps happening with plenty of memory free, the cause is most likely the setup" in last


def _two_videos_failing(tmp_path, monkeypatch, errors):
    def fake_detect(video_path, model_path, detector="mediapipe"):
        raise errors[Path(video_path).name]

    monkeypatch.setattr(detect, "detect_video", fake_detect)
    videos = []
    for name in ("cam0.mp4", "cam1.mp4"):
        (tmp_path / name).write_bytes(b"x")
        videos.append(str(tmp_path / name))
    with pytest.raises(SystemExit) as info:
        run_pipeline.run(videos, str(tmp_path / "out" / "out3d.json"), model_path="unused", jobs=1)
    return str(info.value).splitlines()[-1]


def test_a_worker_lost_beside_a_memory_error_is_memory(tmp_path, monkeypatch):
    # a worker killed for memory breaks the pool for the other video: one MemoryError, one broken pool
    from concurrent.futures.process import BrokenProcessPool

    last = _two_videos_failing(tmp_path, monkeypatch, {
        "cam0.mp4": MemoryError(),
        "cam1.mp4": BrokenProcessPool("A process in the process pool was terminated abruptly"),
    })
    assert "The computer ran out of memory while detecting" in last


def test_memory_and_disk_both_running_out_says_both(tmp_path, monkeypatch):
    last = _two_videos_failing(tmp_path, monkeypatch, {
        "cam0.mp4": MemoryError(),
        "cam1.mp4": OSError(28, "No space left on device"),
    })
    assert "ran out of memory or disk space" in last and "--jobs 1" in last


def test_one_video_out_of_memory_says_the_others_are_saved(tmp_path, monkeypatch):
    def fake_detect(video_path, model_path, detector="mediapipe"):
        if Path(video_path).name == "cam1.mp4":
            raise MemoryError()
        return make_keypoints(camera_id="cam0", video_path=video_path)

    monkeypatch.setattr(detect, "detect_video", fake_detect)
    videos = []
    for name in ("cam0.mp4", "cam1.mp4"):
        (tmp_path / name).write_bytes(b"x")
        videos.append(str(tmp_path / name))
    with pytest.raises(SystemExit) as info:
        run_pipeline.run(videos, str(tmp_path / "out" / "out3d.json"), model_path="unused", jobs=1)
    last = str(info.value).splitlines()[-1]
    assert last.startswith("Detection failed for 1 of 2 video(s): cam1.mp4.")
    assert "The computer ran out of memory while detecting" in last and "--resume" in last


def test_one_video_with_a_damaged_model_still_says_which_files_to_delete(tmp_path, monkeypatch):
    # as on a --resume run with one video left: the advice used to need two identical failures
    monkeypatch.setattr(run_pipeline, "prefetch_rtmpose_models", lambda mode: None)
    monkeypatch.setattr(run_pipeline, "rtmpose_damaged_model_advice", lambda mode: f"DELETE-ADVICE {mode}")

    def fake_detect(video_path, model_path, detector="mediapipe", options=None):
        if Path(video_path).name == "cam1.mp4":
            raise BROKEN_MODEL
        return make_keypoints(camera_id="cam0", video_path=video_path)

    monkeypatch.setattr(detect, "detect_video", fake_detect)
    videos = []
    for name in ("cam0.mp4", "cam1.mp4"):
        (tmp_path / name).write_bytes(b"x")
        videos.append(str(tmp_path / name))
    with pytest.raises(SystemExit) as info:
        run_pipeline.run(videos, str(tmp_path / "out" / "out3d.json"), model_path="unused", jobs=1,
                         detector="rtmpose")
    last = str(info.value).splitlines()[-1]
    assert last.startswith("Detection failed for 1 of 2 video(s): cam1.mp4.")
    assert "DELETE-ADVICE balanced" in last and "--resume" in last
    assert "Check the files" not in last


def test_mediapipe_failing_alike_does_not_mention_rtmlib(tmp_path, monkeypatch):
    def fake_detect(video_path, model_path, detector="mediapipe"):
        raise RuntimeError("model file missing")

    monkeypatch.setattr(detect, "detect_video", fake_detect)
    videos = []
    for name in ("cam0.mp4", "cam1.mp4"):
        (tmp_path / name).write_bytes(b"x")
        videos.append(str(tmp_path / name))
    with pytest.raises(SystemExit) as info:
        run_pipeline.run(videos, str(tmp_path / "out" / "out3d.json"), model_path="unused", jobs=1)
    message = str(info.value)
    assert "Every video failed the same way" in message
    assert "rtmlib" not in message


def test_a_server_error_or_certificate_failure_is_not_blamed_on_the_connection(tmp_path, monkeypatch):
    import ssl
    import urllib.error
    gone = urllib.error.HTTPError("https://x/m.zip", 404, "Not Found", None, None)
    _, message = rtmpose_run(tmp_path, monkeypatch, raising(gone))
    assert message.splitlines()[-1].startswith("The model server answered 404")
    cert = urllib.error.URLError(ssl.SSLCertVerificationError("certificate verify failed"))
    _, message = rtmpose_run(tmp_path, monkeypatch, raising(cert))
    assert "certificate" in message.splitlines()[-1] and "internet" not in message.splitlines()[-1]


@pytest.mark.parametrize("err", [errno.EACCES, errno.ENOSPC])
def test_a_full_disk_or_locked_folder_says_so(tmp_path, monkeypatch, err):
    monkeypatch.setattr(run_pipeline, "rtmpose_cache_dir", lambda: "/cache/checkpoints")
    _, message = rtmpose_run(tmp_path, monkeypatch, raising(OSError(err, os.strerror(err))))
    last = message.splitlines()[-1]
    assert last.startswith("The models could not be saved in /cache/checkpoints")
    assert "DELETE-ADVICE" not in last


def test_a_damaged_model_on_some_videos_and_another_error_on_others_gets_no_delete_advice(tmp_path, monkeypatch):
    # the advice needs every failure to read like a damaged model; one unreadable video makes the cause unclear
    monkeypatch.setattr(run_pipeline, "prefetch_rtmpose_models", lambda mode: None)
    monkeypatch.setattr(run_pipeline, "rtmpose_damaged_model_advice", lambda mode: f"DELETE-ADVICE {mode}")

    def fake_detect(video_path, model_path, detector="mediapipe", options=None):
        raise BROKEN_MODEL if Path(video_path).name == "cam0.mp4" else ValueError("No frames could be read")

    monkeypatch.setattr(detect, "detect_video", fake_detect)
    videos = []
    for name in ("cam0.mp4", "cam1.mp4"):
        (tmp_path / name).write_bytes(b"x")
        videos.append(str(tmp_path / name))
    with pytest.raises(SystemExit) as info:
        run_pipeline.run(videos, str(tmp_path / "out" / "out3d.json"), model_path="unused", jobs=1,
                         detector="rtmpose")
    assert "DELETE-ADVICE" not in str(info.value)
    assert "Check the files" in str(info.value).splitlines()[-1]


def test_an_error_naming_both_disk_and_memory_is_the_disk():
    # a full disk can make a later step fail for memory too; the disk is then the thing to free
    error = "MemoryError: Cannot allocate memory while writing: OSError: [Errno 28] No space left on device"
    assert run_pipeline._resource_kind(error) == "disk"
    assert run_pipeline._resource_kind("MemoryError: ") == "memory"
    assert run_pipeline._resource_kind("BrokenProcessPool: terminated abruptly") == "worker"
    assert run_pipeline._resource_kind("KeyError: 'x'") is None



@pytest.mark.parametrize("error, kind", [
    ("OSError: [WinError 1455] The paging file is too small for this operation to complete", "memory"),
    ("OSError: [WinError 1455] Le fichier de pagination est insuffisant", "memory"),
    ("RuntimeError: Failed to allocate memory for requested buffer of size 2073600", "memory"),
    ("OSError: [WinError 112] Espace insuffisant sur le disque", "disk"),
    ("OSError: There is not enough space on the disk", "disk"),
])
def test_windows_memory_and_disk_words_are_read_in_the_pipeline(error, kind):
    assert run_pipeline._resource_kind(error) == kind


def test_disk_and_a_lost_worker_say_both(tmp_path, monkeypatch):
    from concurrent.futures.process import BrokenProcessPool

    last = _two_videos_failing(tmp_path, monkeypatch, {
        "cam0.mp4": OSError(28, "No space left on device"),
        "cam1.mp4": BrokenProcessPool("A process in the process pool was terminated abruptly"),
    })
    assert "ran out of memory or disk space" in last


def three_videos(tmp_path, monkeypatch, errors):
    """cam0, cam1, cam2 as small files; detect_video raises errors[name] for those named."""
    def fake_detect(video_path, model_path, detector="mediapipe"):
        name = Path(video_path).name
        if name in errors:
            raise errors[name]
        return make_keypoints(camera_id=Path(video_path).stem, video_path=video_path)

    monkeypatch.setattr(detect, "detect_video", fake_detect)
    monkeypatch.setattr(detect, "video_duration", lambda path: 12 / 29.97)   # matches make_keypoints
    videos = []
    for name in ("cam0.mp4", "cam1.mp4", "cam2.mp4"):
        (tmp_path / name).write_bytes(b"x" + name.encode())
        videos.append(str(tmp_path / name))
    return videos, tmp_path / "output" / "out3d.json"


def failure_summary(videos, out, **kw):
    with pytest.raises(SystemExit) as info:
        run_pipeline.run(videos, str(out), model_path="unused", jobs=1, **kw)
    return str(info.value)


def test_summary_counts_cameras_whose_joints_were_reused(tmp_path, monkeypatch):
    # cam0 and cam1 are reused from a first run; cam2 was replaced and now fails.
    # The last line is what the desktop app shows: it must not say "1 of 1 ...
    # are they videos the computer can play?"
    errors = {}
    videos, out = three_videos(tmp_path, monkeypatch, errors)
    run_pipeline.run(videos, str(out), model_path="unused", jobs=1, stop_after="keypoints")
    (tmp_path / "cam2.mp4").write_bytes(b"a different cam2")
    errors["cam2.mp4"] = RuntimeError("cannot decode")
    message = failure_summary(videos, out, resume=True, stop_after="keypoints")
    assert message.splitlines()[-1].startswith("Detection failed for 1 of 3 video(s): cam2.mp4.")
    assert "The other 2 video(s)' joints are saved" in message
    assert "videos the computer can play" not in message


def test_summary_for_reads_that_stopped_partway_points_at_the_drive(tmp_path, monkeypatch):
    cut = detect.IncompleteVideoError("Read only 1.3 s of the 3.3 s of cam1.mp4 ...")
    videos, out = three_videos(tmp_path, monkeypatch, {"cam1.mp4": cut, "cam2.mp4": cut})
    last = failure_summary(videos, out).splitlines()[-1]
    assert last.startswith("Detection failed for 2 of 3 video(s): cam1.mp4, cam2.mp4.")
    assert "stopped partway" in last and "drive or network share" in last
    assert "copy the videos to this computer" in last and "--resume" in last
    assert "The other 1 video(s)' joints are saved" in last


def test_summary_with_one_cut_off_read_and_one_other_failure_keeps_the_general_advice(tmp_path, monkeypatch):
    videos, out = three_videos(tmp_path, monkeypatch, {
        "cam1.mp4": detect.IncompleteVideoError("Read only 1.3 s ..."),
        "cam2.mp4": RuntimeError("cannot decode")})
    last = failure_summary(videos, out).splitlines()[-1]
    assert "drive or network share" not in last and "--resume" in last
