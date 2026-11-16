"""Round trips for every schemas dataclass through io.py, and the video fingerprint."""
import os
from pathlib import Path

import numpy as np

from mocap_pipeline import io
from tests.conftest import make_keypoints, make_pose, make_rig, make_sync


def test_keypoints_round_trip(tmp_path):
    kp = make_keypoints()
    path = tmp_path / "kp.npz"
    io.save_keypoints(kp, str(path), fingerprint={"size": 1, "mtime_ns": 2})

    back, fingerprint = io.load_keypoints(str(path), with_fingerprint=True)

    assert back.camera_id == kp.camera_id
    assert back.video_path == kp.video_path
    assert (back.width, back.height) == (kp.width, kp.height)
    assert back.fps == kp.fps
    np.testing.assert_allclose(back.timestamps, kp.timestamps)
    np.testing.assert_allclose(back.points, kp.points, rtol=1e-6)      # float32 on disk
    np.testing.assert_allclose(back.confidence, kp.confidence, rtol=1e-6)
    assert np.isnan(back.points[3, 5]).all()
    assert fingerprint == {"size": 1, "mtime_ns": 2}
    assert io.load_keypoints(str(path)).camera_id == kp.camera_id   # default returns only the object


def test_sync_round_trip(tmp_path):
    sync = make_sync()
    path = tmp_path / "sync.json"
    io.save_sync(sync, str(path))
    back = io.load_sync(str(path))
    assert back.clap_time_s == sync.clap_time_s
    np.testing.assert_allclose(back.common_timestamps, sync.common_timestamps)


def test_rig_round_trip(tmp_path):
    rig = make_rig()
    path = tmp_path / "rig.json"
    io.save_rig(rig, str(path))
    back = io.load_rig(str(path))
    assert back.is_metric == rig.is_metric
    assert back.reprojection_error_px == rig.reprojection_error_px
    for a, b in zip(back.cameras, rig.cameras):
        assert a.camera_id == b.camera_id
        np.testing.assert_allclose(a.K, b.K)
        np.testing.assert_allclose(a.R, b.R)
        np.testing.assert_allclose(a.t, b.t)


def test_pose3d_round_trip(tmp_path):
    pose = make_pose()
    path = tmp_path / "pose.npz"
    io.save_pose3d(pose, str(path))
    back = io.load_pose3d(str(path))
    assert back.fps == pose.fps
    np.testing.assert_allclose(back.points, pose.points, rtol=1e-6)
    np.testing.assert_array_equal(back.num_views, pose.num_views)
    assert np.isnan(back.points[pose.num_views == 0]).all()


def test_pose3d_json_has_null_for_gaps(tmp_path):
    pose = make_pose()
    path = tmp_path / "out3d.json"
    io.save_pose3d_json(pose, str(path))
    import json
    frames = json.load(open(path))
    assert len(frames) == len(pose.points)
    gap_frame, gap_joint = np.argwhere(pose.num_views == 0)[0]
    name = io.MEDIAPIPE_JOINTS[gap_joint]
    assert frames[gap_frame]["landmarks"][name] is None


def test_stage_paths_follow_out_path():
    paths = io.stage_paths("/x/output/take01.json", ["cam0", "cam1"])
    assert Path(paths["sync"]) == Path("/x/output/take01.sync.json")
    assert Path(paths["pose"]) == Path("/x/output/take01.pose.npz")
    assert Path(paths["keypoints"]["cam1"]) == Path("/x/output/take01.keypoints.cam1.npz")


def test_fingerprint_detects_changed_video(tmp_path):
    video = tmp_path / "v.mp4"
    video.write_bytes(b"abc")
    saved = io.video_fingerprint(str(video))
    assert io.fingerprint_matches(saved, str(video))

    # same size, different mtime
    os.utime(video, ns=(saved["mtime_ns"] + 10**9, saved["mtime_ns"] + 10**9))
    assert not io.fingerprint_matches(saved, str(video))

    # different size
    video.write_bytes(b"abcd")
    assert not io.fingerprint_matches(saved, str(video))

    # missing file or garbage fingerprint never matches
    assert not io.fingerprint_matches(saved, str(tmp_path / "missing.mp4"))
    assert not io.fingerprint_matches({}, str(video))


# ---- saving never leaves a broken file; a broken file is reported by name (#86 part 2) ----

import pytest  # noqa: E402

SAVERS = {
    "keypoints": (lambda p: io.save_keypoints(make_keypoints(), p), lambda p: io.load_keypoints(p), "kp.npz"),
    "sync": (lambda p: io.save_sync(make_sync(), p), lambda p: io.load_sync(p), "sync.json"),
    "rig": (lambda p: io.save_rig(make_rig(), p), lambda p: io.load_rig(p), "calibration.json"),
    "pose": (lambda p: io.save_pose3d(make_pose(), p), lambda p: io.load_pose3d(p), "pose.npz"),
}


@pytest.mark.parametrize("kind", ["keypoints", "pose"])
def test_cut_short_npz_is_reported_as_damaged(tmp_path, kind):
    save, load, name = SAVERS[kind]
    path = tmp_path / name
    save(str(path))
    data = path.read_bytes()
    for cut in (len(data) // 2, len(data) - 10, 30):
        path.write_bytes(data[:cut])
        with pytest.raises(io.StageFileDamaged, match=name):
            load(str(path))


def test_cut_short_sync_file_is_reported_as_damaged(tmp_path):
    path = tmp_path / "sync.json"
    io.save_sync(make_sync(), str(path))
    path.write_text(path.read_text()[:40])
    with pytest.raises(io.StageFileDamaged, match="sync.json"):
        io.load_sync(str(path))
    path.write_text('{"clap_time_s": {}}')          # valid JSON, a field missing
    with pytest.raises(io.StageFileDamaged, match="sync.json"):
        io.load_sync(str(path))


def test_damaged_is_a_value_error_so_existing_handlers_still_catch_it():
    # api.clap_times catches (OSError, ValueError, KeyError)
    assert issubclass(io.StageFileDamaged, ValueError)


def test_a_missing_file_is_still_file_not_found(tmp_path):
    with pytest.raises(FileNotFoundError):
        io.load_keypoints(str(tmp_path / "absent.npz"))


@pytest.mark.parametrize("kind", list(SAVERS))
def test_a_save_that_fails_part_way_keeps_the_old_file(tmp_path, monkeypatch, kind):
    save, load, name = SAVERS[kind]
    path = tmp_path / name
    save(str(path))
    before = path.read_bytes()

    real_write = io._write_bytes_then

    def failing(fp, write):
        fp.write(b"half a file")
        raise OSError("disk full")
    monkeypatch.setattr(io, "_write_bytes_then", failing)
    with pytest.raises(OSError, match="disk full"):
        save(str(path))
    monkeypatch.setattr(io, "_write_bytes_then", real_write)

    assert path.read_bytes() == before
    assert sorted(p.name for p in tmp_path.iterdir()) == [name]     # no temporary file left
    load(str(path))


def test_saves_keep_the_usual_file_permissions(tmp_path):
    path = tmp_path / "sync.json"
    io.save_sync(make_sync(), str(path))
    umask = os.umask(0)
    os.umask(umask)
    assert (path.stat().st_mode & 0o777) == (0o666 & ~umask)


def test_pose3d_keeps_the_checksums_of_its_inputs(tmp_path):
    path = tmp_path / "pose.npz"
    io.save_pose3d(make_pose(), str(path), inputs={"calibration": "ab12", "keypoints.cam0": "cd34"})
    pose, inputs = io.load_pose3d(str(path), with_inputs=True)
    assert inputs == {"calibration": "ab12", "keypoints.cam0": "cd34"}
    assert len(pose.points) == len(make_pose().points)


def test_file_checksum_follows_the_contents_not_the_time(tmp_path):
    a, b = tmp_path / "a", tmp_path / "b"
    a.write_bytes(b"same")
    b.write_bytes(b"same")
    os.utime(b, ns=(1, 1))
    assert io.file_checksum(a) == io.file_checksum(b)
    b.write_bytes(b"different")
    assert io.file_checksum(a) != io.file_checksum(b)


def test_sync_keeps_each_cameras_video_fingerprint(tmp_path):
    path = tmp_path / "sync.json"
    videos = {"cam0": {"size": 1, "mtime_ns": 2}, "cam1": {"size": 3, "mtime_ns": 4}}
    io.save_sync(make_sync(), str(path), videos)
    sync, saved = io.load_sync(str(path), with_videos=True)
    assert saved == videos
    assert sync.clap_time_s == make_sync().clap_time_s
    assert io.load_sync(str(path)).clap_time_s == make_sync().clap_time_s     # api.py's call is unchanged


def test_sync_saved_without_videos_reads_back_as_none(tmp_path):
    path = tmp_path / "sync.json"
    io.save_sync(make_sync(), str(path))
    assert io.load_sync(str(path), with_videos=True)[1] is None
