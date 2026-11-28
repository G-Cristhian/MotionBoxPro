"""
check_videos and the clap detector on synthetic videos with known clap times.
Encodes four short videos (four seconds each) per test session.
"""
import numpy as np
import pytest

from mocap_pipeline import check_videos
from mocap_pipeline.stage2_reconstruct import sync
from tests.synthetic_video import write_video


@pytest.fixture(scope="module")
def videos(tmp_path_factory):
    d = tmp_path_factory.mktemp("synth")
    write_video(d / "cam0.mp4", fps=60, seconds=4.0, clap_at=1.20, seed=0)
    write_video(d / "cam1.mp4", fps=30, seconds=4.0, clap_at=0.85, seed=1)
    write_video(d / "noclap.mp4", fps=30, seconds=4.0, clap_at=None, seed=2)
    write_video(d / "faint.mp4", fps=30, seconds=4.0, clap_at=1.20, seed=3, clap_gain=0.03)   # ~3x the room
    return {p.stem: str(p) for p in d.iterdir()}


def test_clap_detector_finds_claps_within_10ms(videos):
    claps = sync.detect_claps([videos["cam0"], videos["cam1"]])
    assert abs(claps[0] - 1.20) < 0.010
    assert abs(claps[1] - 0.85) < 0.010


def test_clap_detector_rejects_silence(videos):
    with pytest.raises(sync.ClapNotFoundError):
        sync.detect_claps([videos["noclap"]])


def test_faint_clap_is_reported_with_its_numbers_and_found_at_a_lower_threshold(videos):
    with pytest.raises(sync.ClapNotFoundError) as info:
        sync.detect_claps([videos["faint"]])
    message = str(info.value)
    assert "The sharpest sound is at 1.20 s" in message          # it points at the real clap
    assert "x the background (need 4.0)" in message and "(need 2.0)" in message
    assert "--clap-threshold 0.5" in message
    claps = sync.detect_claps([videos["faint"]], threshold=0.5)
    assert abs(claps[0] - 1.20) < 0.010


def test_check_takes_the_clap_threshold(videos, capsys):
    assert check_videos.check([videos["cam0"], videos["faint"]]) == 1
    assert "FAIL    no clap" in capsys.readouterr().out
    assert check_videos.check([videos["cam0"], videos["faint"]], threshold=0.5) == 0
    out = capsys.readouterr().out
    assert "All files usable" in out and ("clap    1.19" in out or "clap    1.20" in out)


def test_check_passes_good_take(videos, capsys):
    assert check_videos.check([videos["cam0"], videos["cam1"]]) == 0
    out = capsys.readouterr().out
    assert "640x360, 60.00 fps" in out
    assert "clap    1.19" in out or "clap    1.20" in out
    assert "frame rates differ" in out          # 60 and 30 in one take
    assert "All files usable" in out


def test_check_fails_clapless_video(videos, capsys):
    assert check_videos.check([videos["cam0"], videos["noclap"]]) == 1
    out = capsys.readouterr().out
    assert "FAIL    no clap" in out
    assert "1 file(s) the pipeline cannot use" in out


def test_check_fails_unreadable_file(tmp_path, videos, capsys):
    bad = tmp_path / "bad.mp4"
    bad.write_bytes(b"not a video")
    assert check_videos.check([videos["cam0"], str(bad)]) == 1
    assert "cannot be opened" in capsys.readouterr().out


# ---- scan of 2026-11-28 (desktop port), findings B-1, B-2, B-3 and B-4 ----

def test_a_cross_check_too_far_apart_is_collected_as_data_not_printed(capsys):
    """B-1: the pre-flight check gets the disagreement to word; the render keeps printing it."""
    from mocap_pipeline import config
    win = config.CLAP_WINDOW_S
    n = int(4.0 / win)
    ref, other = np.zeros(n), np.zeros(n)
    ref[int(1.0 / win)] = 1.0                      # camera 0's clap at 1.0 s
    other[int(1.0 / win) + int(0.2 / win)] = 1.0   # this camera's loudness peaks 200 ms after its detected clap
    found = []
    assert sync._refine_against_reference(ref, 1.0, other, 1.0, "cam1.mp4", found) == 1.0
    assert len(found) == 1 and found[0][0] == "cam1.mp4" and abs(abs(found[0][1]) - 200) < 2 * win * 1000
    assert capsys.readouterr().out == ""
    sync._refine_against_reference(ref, 1.0, other, 1.0, "cam1.mp4")
    assert "disagrees by" in capsys.readouterr().out


def test_the_command_line_prints_a_disagreement_under_across_cameras(videos, capsys, monkeypatch):
    """B-4: in its old place, after the videos, not above them."""
    real = sync.detect_claps

    def disagreeing(paths, threshold=1.0, disagreements=None):
        claps = real(paths, threshold, disagreements)
        disagreements.append((paths[1], 184.0))
        return claps

    monkeypatch.setattr(sync, "detect_claps", disagreeing)
    check_videos.check([videos["cam0"], videos["cam1"]])
    out = capsys.readouterr().out
    assert out.index("across cameras") < out.index("disagrees by 184 ms")


class _NoFrames:
    """A video that opens and has a header but whose picture cannot be decoded (scan B-2's probe7)."""
    def __init__(self, path):
        pass

    def isOpened(self):
        return True

    def get(self, prop):
        return {check_videos.cv2.CAP_PROP_FPS: 30.0, check_videos.cv2.CAP_PROP_FRAME_COUNT: 180}.get(prop, 640)

    def read(self):
        return False, None

    def set(self, *a):
        return True

    def release(self):
        pass


def test_a_video_whose_picture_cannot_be_decoded_fails_the_check(videos, capsys, monkeypatch):
    """B-2: detection would fail with "No frames could be read"; the check now says so before the render."""
    monkeypatch.setattr(check_videos.cv2, "VideoCapture", _NoFrames)
    assert check_videos.check([videos["cam0"], videos["cam1"]]) == 1
    assert "picture cannot be decoded" in capsys.readouterr().out


def test_damaged_sound_is_a_reason_for_that_video_not_a_crash(videos, monkeypatch):
    """B-3: the decode error became a server error (HTTP 500) with no video named."""
    import av

    def broken(path, seconds):
        if "cam1" in str(path):
            raise av.error.InvalidDataError(1094995529, "Invalid data found when processing input")
        return real_read(path, seconds)

    real_read = sync._read_audio
    monkeypatch.setattr(sync, "_read_audio", broken)
    data = check_videos.check_data([videos["cam0"], videos["cam1"]])
    assert data["videos"][0]["clap_s"] is not None
    assert data["videos"][1]["clap_s"] is None and "the sound could not be read" in data["videos"][1]["clap_reason"]
    assert data["problems"] == 1
