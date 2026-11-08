"""
detect_video when the video stops giving frames before the count its
container reports (a read that failed partway, e.g. a network share
dropping): it must fail, not return part of the video as if it were all of
it. A stand-in cv2.VideoCapture and pose backend replace the real ones, so
no video or model is needed.
"""
import numpy as np
import pytest

from mocap_pipeline import config
from mocap_pipeline.joints import NUM_JOINTS
from mocap_pipeline.stage1_keypoints import detect


class FakeCapture:
    """Reports `total` frames in its container but gives only `readable` of them."""

    def __init__(self, total, readable, fps=30.0):
        self.total, self.readable, self.fps = total, readable, fps
        self.pos = 0
        self.released = False

    def isOpened(self):
        return True

    def get(self, prop):
        if prop == detect.cv2.CAP_PROP_FRAME_COUNT:
            return float(self.total)
        if prop == detect.cv2.CAP_PROP_FPS:
            return self.fps
        if prop == detect.cv2.CAP_PROP_POS_MSEC:
            return self.pos * 1000.0 / self.fps
        return 0.0

    def read(self):
        if self.pos >= self.readable:
            return False, None
        self.pos += 1
        return True, np.zeros((4, 6, 3), dtype=np.uint8)

    def release(self):
        self.released = True


class FakeBackend:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return None

    def detect(self, rgb, frame_ms):
        return np.zeros((NUM_JOINTS, 2)), np.ones(NUM_JOINTS)


@pytest.fixture
def capture(monkeypatch):
    """Call capture(total, readable) to make the next cv2.VideoCapture a FakeCapture."""
    made = []

    def install(total, readable):
        monkeypatch.setattr(detect.cv2, "VideoCapture", lambda path: made.append(FakeCapture(total, readable)) or made[-1])
        monkeypatch.setattr(detect, "create_backend", lambda *a, **kw: FakeBackend())
        return made

    return install


def test_read_that_stops_partway_raises_naming_the_counts(capture):
    made = capture(100, 40)
    with pytest.raises(detect.IncompleteVideoError, match=r"Read only 40 of 100 frames of cam0\.MOV"):
        detect.detect_video("cam0.MOV", "unused.task")
    assert made[0].released                       # the video is closed before failing


@pytest.mark.parametrize("readable", [98, 100])
def test_read_within_the_tolerance_returns_every_frame(capture, readable):
    capture(100, readable)
    kp = detect.detect_video("cam0.MOV", "unused.task")
    assert len(kp.timestamps) == readable
    assert kp.points.shape == (readable, NUM_JOINTS, 2)
    assert kp.width == 6 and kp.height == 4


def test_unknown_frame_count_is_not_checked(capture):
    capture(0, 40)                                # some containers report no count
    assert len(detect.detect_video("cam0.MOV", "unused.task").timestamps) == 40


def test_no_frames_at_all_keeps_its_own_message(capture):
    capture(100, 0)
    with pytest.raises(ValueError, match="No frames could be read"):
        detect.detect_video("cam0.MOV", "unused.task")


def test_tolerance_is_the_larger_of_the_floor_and_the_fraction(monkeypatch):
    monkeypatch.setattr(config, "DETECT_SHORT_READ_FRAMES", 30)
    monkeypatch.setattr(config, "DETECT_SHORT_READ_FRACTION", 0.01)
    assert detect.frames_missing(70, 100) == 0     # 30 short: the floor allows it
    assert detect.frames_missing(69, 100) == 31
    assert detect.frames_missing(4950, 5000) == 0  # 50 short: 1% of 5000 allows it
    assert detect.frames_missing(4949, 5000) == 51
    assert detect.frames_missing(105, 100) == 0    # more frames than the count is fine
    assert detect.frames_missing(40, 0) == 0       # unknown count


@pytest.mark.parametrize("read, total", [(3242, 3242), (3221, 3226), (3049, 3061)])
def test_complete_iphone_takes_pass_with_the_shipped_tolerance(read, total):
    # frames OpenCV read vs the container's count for three complete iPhone .MOV
    # takes (2026-11-02, 120 fps); the 12-frame gap is frames stamped before the
    # recording's trimmed start, which OpenCV skips
    assert detect.frames_missing(read, total) == 0


def test_the_2026_11_08_read_that_stopped_partway_fails_with_the_shipped_tolerance():
    assert detect.frames_missing(906, 3242) == 2336
