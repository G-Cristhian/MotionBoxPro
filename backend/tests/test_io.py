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


# ---- scan fixes (2026-11-16) ----

def test_a_directory_in_the_way_is_not_called_damaged(tmp_path):
    path = tmp_path / "kp.npz"
    path.mkdir()
    with pytest.raises(IsADirectoryError):
        io.load_keypoints(str(path))


def test_a_sync_file_of_the_wrong_shape_is_damaged_not_a_crash(tmp_path):
    path = tmp_path / "sync.json"
    for text in ('{"clap_time_s": [1.0, 2.0], "common_timestamps": []}', '{"clap_time_s": {"cam0": [1]}, "common_timestamps": []}'):
        path.write_text(text)
        with pytest.raises(io.StageFileDamaged):
            io.load_sync(str(path))


def test_the_damaged_message_has_no_error_colon_for_the_desktop_tester(tmp_path):
    # desktop/src/shared/progress.ts takes any line matching /Error:/ as the run's error
    path = tmp_path / "sync.json"
    path.write_text('{"clap')
    with pytest.raises(io.StageFileDamaged) as e:
        io.load_sync(str(path))
    assert "Error:" not in str(e.value) and "JSONDecodeError" in str(e.value)


def test_a_killed_save_leaves_a_temporary_file_the_next_save_replaces(tmp_path, monkeypatch):
    path = tmp_path / "sync.json"

    def killed(fp, write):
        fp.write(b"half")
        raise KeyboardInterrupt      # stands in for a kill: below, the cleanup is skipped too
    monkeypatch.setattr(io, "_write_bytes_then", killed)
    monkeypatch.setattr(io.os, "unlink", lambda p: None)
    with pytest.raises(KeyboardInterrupt):
        io.save_sync(make_sync(), str(path))
    monkeypatch.undo()
    assert len(list(tmp_path.iterdir())) == 1               # the leftover
    io.save_sync(make_sync(), str(path))
    assert sorted(p.name for p in tmp_path.iterdir()) == ["sync.json"]


def test_a_long_name_that_fits_on_disk_also_saves(tmp_path):
    name = "out3d.keypoints." + "v" * (255 - len("out3d.keypoints..npz")) + ".npz"
    assert len(name) == 255
    io.save_keypoints(make_keypoints(), str(tmp_path / name))
    io.load_keypoints(str(tmp_path / name))


def test_saves_return_the_checksum_of_what_they_wrote(tmp_path):
    for save, name in ((lambda p: io.save_sync(make_sync(), p), "s.json"), (lambda p: io.save_rig(make_rig(), p), "c.json"),
                       (lambda p: io.save_keypoints(make_keypoints(), p), "k.npz")):
        assert save(str(tmp_path / name)) == io.file_checksum(tmp_path / name)


def test_loads_can_return_the_checksum_of_what_they_read(tmp_path):
    io.save_rig(make_rig(), str(tmp_path / "c.json"))
    io.save_keypoints(make_keypoints(), str(tmp_path / "k.npz"), {"size": 1, "mtime_ns": 2})
    rig, sum_rig = io.load_rig(str(tmp_path / "c.json"), with_checksum=True)
    kp, fingerprint, sum_kp = io.load_keypoints(str(tmp_path / "k.npz"), with_fingerprint=True, with_checksum=True)
    assert sum_rig == io.file_checksum(tmp_path / "c.json") and len(rig.cameras) == 2
    assert sum_kp == io.file_checksum(tmp_path / "k.npz") and fingerprint == {"size": 1, "mtime_ns": 2}


def test_sync_keeps_its_settings_and_hand_typed_cameras(tmp_path):
    path = tmp_path / "sync.json"
    io.save_sync(make_sync(), str(path), {"cam0": {"size": 1, "mtime_ns": 2}},
                 settings={"signal": "chirp", "threshold": 0.5}, typed_by_hand=["cam1"])
    sync, info = io.load_sync(str(path), with_info=True)
    assert info["video_fingerprints"] == {"cam0": {"size": 1, "mtime_ns": 2}}
    assert info["settings"] == {"signal": "chirp", "threshold": 0.5}
    assert info["typed_by_hand"] == ["cam1"]


def test_the_viewer_json_and_the_bvh_are_saved_whole(tmp_path, monkeypatch):
    from mocap_pipeline.stage3_rig import bvh_writer
    out = tmp_path / "out3d.json"
    io.save_pose3d_json(make_pose(), str(out))
    before = out.read_bytes()

    def failing(fp, write):
        fp.write(b"[{")
        raise OSError("disk full")
    monkeypatch.setattr(io, "_write_bytes_then", failing)
    with pytest.raises(OSError):
        io.save_pose3d_json(make_pose(frames=3), str(out))
    assert out.read_bytes() == before
    monkeypatch.setattr(bvh_writer, "write_hierarchy", lambda lines, offsets: None)
    rotating = [n for n in bvh_writer.RIG_JOINTS if n not in bvh_writer.RIG_END_SITES]
    with pytest.raises(OSError, match="disk full"):
        bvh_writer.write_bvh(str(tmp_path / "x.bvh"), None, np.zeros((1, 3)), np.zeros((1, len(rotating), 3)), 30.0)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["out3d.json"]


# ---- rescan fixes (2026-11-16) ----

@pytest.mark.skipif(os.name == "nt", reason="symlinks need extra rights on Windows")
def test_a_link_planted_at_the_temporary_name_is_not_followed(tmp_path):
    path = tmp_path / "sync.json"
    victim = tmp_path / "victim.txt"
    victim.write_text("keep me")
    io._temporary_name(path).symlink_to(victim)
    io.save_sync(make_sync(), str(path))
    assert victim.read_text() == "keep me"
    assert not path.is_symlink()
    io.load_sync(str(path))


def test_a_read_error_is_not_called_damaged(tmp_path, monkeypatch):
    import errno
    path = tmp_path / "kp.npz"
    io.save_keypoints(make_keypoints(), str(path))

    def failing_read(p):
        raise OSError(errno.EIO, "Input/output error")
    monkeypatch.setattr(io, "_read", failing_read)
    with pytest.raises(OSError) as e:
        io.load_keypoints(str(path))
    assert not isinstance(e.value, io.StageFileDamaged)


def test_sync_content_checksum_ignores_the_settings_around_it(tmp_path):
    a, b = tmp_path / "a.json", tmp_path / "b.json"
    io.save_sync(make_sync(), str(a), {"cam0": {"size": 1, "mtime_ns": 1}}, {"signal": "clap", "threshold": 1.0}, [])
    io.save_sync(make_sync(), str(b), {"cam0": {"size": 2, "mtime_ns": 2}}, {"signal": "clap", "threshold": 0.5}, ["cam0"])
    assert io.sync_checksum(io.load_sync(str(a))) == io.sync_checksum(io.load_sync(str(b))) == io.sync_checksum(make_sync())
    other = make_sync()
    other.clap_time_s["cam0"] += 0.001
    assert io.sync_checksum(other) != io.sync_checksum(make_sync())


# ---- Opus review fixes (2026-11-20) ----

def test_sync_content_checksum_covers_the_timeline():
    assert io.sync_checksum(make_sync(frames=6)) != io.sync_checksum(make_sync(frames=10))


@pytest.mark.skipif(os.name == "nt", reason="symlinks need extra rights on Windows")
def test_a_link_planted_after_the_leftover_is_removed_is_not_followed(tmp_path, monkeypatch):
    # someone puts a link back between the removal and the open: the save fails, the target is untouched
    path = tmp_path / "sync.json"
    victim = tmp_path / "victim.txt"
    victim.write_text("keep me")
    tmp = io._temporary_name(path)
    real_unlink = os.unlink
    planted = []

    def unlink_then_planted(p, *a, **kw):
        try:
            real_unlink(p, *a, **kw)
        finally:
            if Path(p) == tmp and not planted:
                planted.append(True)
                tmp.symlink_to(victim)
    monkeypatch.setattr(io.os, "unlink", unlink_then_planted)
    with pytest.raises(OSError):
        io.save_sync(make_sync(), str(path))
    assert victim.read_text() == "keep me"
    assert not path.exists()
