"""
Stage 1 run several videos at a time (run_pipeline._detect_videos) and the
report of which videos failed. The parallel path really spawns processes, so
the stand-in worker is a module-level function the child can import.
"""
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
