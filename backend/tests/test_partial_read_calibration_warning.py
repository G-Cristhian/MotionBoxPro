"""
The warning that a reused calibration.json may come from an earlier partial read reaches the run that reuses it,
also when the run that found the short joints stopped before calibration (scan of 28 November 2026, finding 2;
the scanner's own replay, /var/tmp/scan-pr227/probes/t/test_warnlost.py, cases a and b).
"""
import os
from pathlib import Path

import pytest

from mocap_pipeline.stage1_keypoints import detect
from mocap_pipeline.stage2_reconstruct import sync
from tests.conftest import make_keypoints
from tests.conftest import fake_videos   # noqa: F401 (fixture)
from tests.test_resume import fakes, run, save_frames   # noqa: F401 (fixture)


def _complete_detect(monkeypatch, calls):
    def fake_detect(video_path, model_path, detector="mediapipe", options=None):
        calls.detect.append(os.path.basename(video_path))
        return make_keypoints(camera_id=Path(video_path).stem, video_path=video_path, frames=100)
    monkeypatch.setattr(detect, "detect_video", fake_detect)


def _old_run_with_short_cam0(fakes, fake_videos, tmp_path, monkeypatch):
    run(fake_videos, tmp_path)                                         # an old run: calibration.json exists
    monkeypatch.setattr(detect, "video_duration", lambda p: 100 / 29.97)
    save_frames(fake_videos, tmp_path, {"cam0": 40, "cam1": 100})     # cam0's saved joints hold part of it
    _complete_detect(monkeypatch, fakes)


def test_the_warning_survives_a_run_that_stopped_at_the_clap_search(fakes, fake_videos, tmp_path, monkeypatch, capsys):
    _old_run_with_short_cam0(fakes, fake_videos, tmp_path, monkeypatch)
    real_sync = sync.synchronise

    def failing(*a, **k):
        raise SystemExit("no clap found")

    monkeypatch.setattr(sync, "synchronise", failing)
    with pytest.raises(SystemExit):
        run(fake_videos, tmp_path, resume=True)        # cam0 detected again in full, then the clap search fails
    assert "holds only" in capsys.readouterr().out
    monkeypatch.setattr(sync, "synchronise", real_sync)
    run(fake_videos, tmp_path, resume=True)            # the rerun reuses the old calibration
    out = capsys.readouterr().out
    assert "Using existing calibration" in out
    assert "was not remade" in out and "cam0" in out


def test_the_warning_survives_a_run_stopped_after_detection(fakes, fake_videos, tmp_path, monkeypatch, capsys):
    _old_run_with_short_cam0(fakes, fake_videos, tmp_path, monkeypatch)
    run(fake_videos, tmp_path, resume=True, stop_after="keypoints")
    capsys.readouterr()
    run(fake_videos, tmp_path, resume=True)
    assert "was not remade" in capsys.readouterr().out


def test_the_warning_ends_once_the_calibration_is_solved_again(fakes, fake_videos, tmp_path, monkeypatch, capsys):
    from mocap_pipeline import run_pipeline
    from mocap_pipeline.stage2_reconstruct import scale_floor
    from tests.conftest import make_rig

    _old_run_with_short_cam0(fakes, fake_videos, tmp_path, monkeypatch)
    run(fake_videos, tmp_path, resume=True, stop_after="keypoints")
    # the fake videos cannot really be calibrated: a solve that gives the test's own cameras stands in for one
    monkeypatch.setattr(run_pipeline, "calibrate_cameras", lambda *a, **kw: make_rig(["cam0", "cam1"]))
    monkeypatch.setattr(scale_floor, "make_metric", lambda rig, *a, **kw: rig)
    run(fake_videos, tmp_path, resume=True, recalibrate=True, performer_height_m=1.75)
    capsys.readouterr()
    run(fake_videos, tmp_path, resume=True)
    assert "was not remade" not in capsys.readouterr().out
