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
