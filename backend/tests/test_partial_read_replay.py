"""
Issue #126, item 1: "A video that stops decoding partway silently shortens the whole take." Replayed with names
main already had (only detect_video), so it fails on main for that reason, not for a missing import: a video cut
at half (an interrupted copy, a share that drops) was detected as if it were complete.
"""
import av
import numpy as np
import pytest

from mocap_pipeline.joints import NUM_JOINTS
from mocap_pipeline.stage1_keypoints import detect


class _FakeBackend:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return None

    def detect(self, rgb, frame_ms):
        return np.zeros((NUM_JOINTS, 2)), np.ones(NUM_JOINTS)


def _video(path, frames=90, fps=30):
    with av.open(str(path), "w", options={"movflags": "faststart"}) as out:
        stream = out.add_stream("mpeg4", rate=fps)
        stream.width, stream.height, stream.pix_fmt = 64, 48, "yuv420p"
        for i in range(frames):
            frame = av.VideoFrame.from_ndarray(np.full((48, 64, 3), i % 255, np.uint8), format="rgb24")
            for packet in stream.encode(frame):
                out.mux(packet)
        for packet in stream.encode():
            out.mux(packet)
    return str(path)


def test_a_video_cut_partway_is_not_taken_for_the_whole_take(tmp_path, monkeypatch):
    monkeypatch.setattr(detect, "create_backend", lambda *a, **kw: _FakeBackend())
    full = _video(tmp_path / "full.mp4")
    assert len(detect.detect_video(full, "unused.task").timestamps) == 90
    data = (tmp_path / "full.mp4").read_bytes()
    cut = tmp_path / "cut.mp4"
    cut.write_bytes(data[: len(data) // 2])   # the header still says 3 s; the frames stop at about 1.5 s
    with pytest.raises(ValueError, match="cut.mp4"):
        detect.detect_video(str(cut), "unused.task")


def _held_video(path, hold_ms, frames=90):
    """A complete video whose last frame is shown for hold_ms (a screen recording, an export padded to its sound)."""
    from fractions import Fraction
    pts = [round(i * 1000 / 30) for i in range(frames)]
    with av.open(str(path), "w") as out:
        s = out.add_stream("mpeg4", rate=30)
        s.width, s.height, s.pix_fmt = 64, 48, "yuv420p"
        s.codec_context.time_base = Fraction(1, 1000)

        def hold(pk):
            if pk.pts == pts[-1]:
                pk.duration = hold_ms
            return pk

        for i, p in enumerate(pts):
            f = av.VideoFrame.from_ndarray(np.full((48, 64, 3), i % 255, np.uint8), format="rgb24")
            f.pts, f.time_base = p, Fraction(1, 1000)
            for pk in s.encode(f):
                out.mux(hold(pk))
        for pk in s.encode():
            out.mux(hold(pk))
    return str(path)


def test_a_complete_video_that_holds_its_last_frame_is_accepted(tmp_path, monkeypatch):
    # scan of 28 November 2026, finding 1: rejected as "Read only 3.0 s of the 3.3 s" with every frame read
    monkeypatch.setattr(detect, "create_backend", lambda *a, **kw: _FakeBackend())
    for hold_ms in (300, 2000):
        kp = detect.detect_video(_held_video(tmp_path / f"hold_{hold_ms}.mp4", hold_ms), "unused.task")
        assert len(kp.timestamps) == 90


def test_a_read_whose_length_cannot_be_checked_is_not_saved_as_whole(tmp_path, monkeypatch):
    # scan finding 3: the length check failed (as when the share drops), the read stopped at 40 of 90 frames,
    # and the 40 frames were saved as the whole video
    monkeypatch.setattr(detect, "create_backend", lambda *a, **kw: _FakeBackend())
    full = _video(tmp_path / "full.mp4")

    def unreadable(path):
        raise detect.UnreadableVideoError(f"{path}: packets stopped being readable (I/O error)")

    monkeypatch.setattr(detect, "video_duration", unreadable)
    real_capture = detect.cv2.VideoCapture

    class StopsAt40:
        def __init__(self, p):
            self.cap, self.n = real_capture(p), 0

        def __getattr__(self, name):
            return getattr(self.cap, name)

        def read(self):
            self.n += 1
            return (False, None) if self.n > 40 else self.cap.read()

    monkeypatch.setattr(detect.cv2, "VideoCapture", StopsAt40)
    with pytest.raises(ValueError, match="full.mp4"):
        detect.detect_video(full, "unused.task")
