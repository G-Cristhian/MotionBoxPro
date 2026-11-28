"""
detect_video when the video stops giving frames before its end (a read that
failed partway, e.g. a network share dropping): it must fail, not return
part of the video as if it were all of it. "The end" is the video stream's
length from its header, or from its last packet when the header has none
(video_duration); the read must reach it to within
config.DETECT_SHORT_READ_S plus one frame (seconds_missing).

Most tests use a stand-in cv2.VideoCapture and pose backend, so no model is
needed. The video_duration tests and the cut-off file test write small real
videos with PyAV (a pipeline dependency) into tmp_path.
"""
import numpy as np
import pytest

from mocap_pipeline import config
from mocap_pipeline.joints import NUM_JOINTS
from mocap_pipeline.stage1_keypoints import detect


class FakeCapture:
    """Gives `readable` frames at `fps`, timed from 0 like OpenCV's FFmpeg reader."""

    def __init__(self, readable, fps=30.0, backend="FFMPEG"):
        self.readable, self.fps, self.backend = readable, fps, backend
        self.pos = 0
        self.released = False

    def isOpened(self):
        return True

    def getBackendName(self):
        return self.backend

    def get(self, prop):
        if prop == detect.cv2.CAP_PROP_FRAME_COUNT:
            return 0.0              # the check no longer uses the container's count
        if prop == detect.cv2.CAP_PROP_FPS:
            return self.fps
        if prop == detect.cv2.CAP_PROP_POS_MSEC:
            return (self.pos - 1) * 1000.0 / self.fps    # time of the frame just read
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
    """capture(readable, length_s) makes the next video a FakeCapture of `readable`
    frames whose header says it lasts length_s (None: no length; an exception: PyAV
    cannot open it)."""
    made = []

    def install(readable, length_s, fps=30.0):
        monkeypatch.setattr(detect.cv2, "VideoCapture",
                            lambda path: made.append(FakeCapture(readable, fps)) or made[-1])
        monkeypatch.setattr(detect, "create_backend", lambda *a, **kw: FakeBackend())

        def duration(path):
            if isinstance(length_s, Exception):
                raise length_s
            return length_s
        monkeypatch.setattr(detect, "video_duration", duration)
        return made

    return install


# ---- detect_video ------------------------------------------------------------

def test_read_that_stops_partway_raises_with_seconds_and_the_reader(capture):
    made = capture(40, 100 / 30)                  # 40 of 100 frames at 30 fps
    with pytest.raises(detect.IncompleteVideoError) as info:
        detect.detect_video("cam0.MOV", "unused.task")
    message = str(info.value)
    assert "Read only 1.3 s of the 3.3 s of cam0.MOV (40 frames, OpenCV reader FFMPEG)" in message
    assert "drive or network share" in message and "joints were not saved" in message
    assert made[0].released                       # the video is closed before failing


def test_complete_read_returns_every_frame(capture):
    capture(100, 100 / 30)
    kp = detect.detect_video("cam0.MOV", "unused.task")
    assert len(kp.timestamps) == 100
    assert kp.points.shape == (100, NUM_JOINTS, 2)
    assert kp.width == 6 and kp.height == 4


def test_frames_skipped_at_the_start_do_not_count(capture):
    # a trimmed recording: the header's length already leaves out the frames before
    # the start, which the decoder skips (iPhone .MOV edit lists, stream copies);
    # the old frame-count rule rejected 60 of 300 skipped
    capture(240, 240 / 120, fps=120.0)
    assert len(detect.detect_video("cam0.mp4", "unused.task").timestamps) == 240


def test_unknown_length_is_not_checked_and_says_so(capture, capsys):
    capture(40, None)
    assert len(detect.detect_video("cam0.webm", "unused.task").timestamps) == 40
    assert "cam0.webm: could not check whether it was read to the end" in capsys.readouterr().out


def test_a_length_that_cannot_be_read_fails_the_read_instead_of_passing_it(capture):
    # changed on purpose (scan of 28 November 2026, finding 3): the same drop that stops a read can stop the
    # length check, so an unchecked read is no longer saved as the whole video
    capture(40, detect.UnreadableVideoError("cam0.webm: no video stream"))
    with pytest.raises(detect.IncompleteVideoError, match="Could not check that cam0.webm was read to the end"):
        detect.detect_video("cam0.webm", "unused.task")


def test_no_frames_at_all_keeps_its_own_message(capture):
    capture(0, 100 / 30)
    with pytest.raises(ValueError, match="No frames could be read"):
        detect.detect_video("cam0.MOV", "unused.task")


# ---- seconds_missing ---------------------------------------------------------

def test_allowance_is_the_setting_plus_one_frame(monkeypatch):
    monkeypatch.setattr(config, "DETECT_SHORT_READ_S", 0.25)
    # last frame at 9.0 s of a 30 fps video: it ends at 9.0 + 1/30 s
    assert detect.seconds_missing(9.0, 9.0 + 1 / 30 + 0.25, 30.0) == 0.0
    assert detect.seconds_missing(9.0, 9.0 + 1 / 30 + 0.26, 30.0) == pytest.approx(0.26)
    assert detect.seconds_missing(9.0, 8.5, 30.0) == 0.0        # read past the stated end
    assert detect.seconds_missing(9.0, None, 30.0) == 0.0       # unknown length


def test_allowance_does_not_grow_with_length():
    # the old rule let 1% go: 6 s of a 10-minute take; now a fixed fraction of a second
    assert detect.seconds_missing(594.0, 600.0, 120.0) > 5.9


@pytest.mark.parametrize("name, last_frame_s, length_s, fps", [
    # measured 2026-11-14: last frame OpenCV read vs the header's length
    ("IMG_2763.mov, iPhone, 3221 of 3226 frames", 26.8445833, 26.86, 119.69),
    ("IMG_3511.mov, iPhone, 3049 of 3061 frames", 25.4104167, 25.4216667, 119.44),
    ("IMG_5624.MOV, iPhone, 3242 of 3242 frames", 27.0195833, 27.0266667, 119.95),
    ("cfr.webm, container length only", 9.967, 10.0, 30.0),
    ("etrim90.mp4, 90 frames trimmed at the start", 1.7416667, 1.75, 120.0),
    ("frag_vfr.mp4, variable frame rate", 34.8, 34.5003125, 8.70),
    ("IMG_2763 remuxed to an mkv with no length (packet scan)", 26.92, 26.92 + 1 / 120, 120.0),
])
def test_measured_complete_videos_pass_with_the_shipped_setting(name, last_frame_s, length_s, fps):
    assert detect.seconds_missing(last_frame_s, length_s, fps) == 0.0, name


@pytest.mark.parametrize("name, last_frame_s, length_s, fps", [
    ("the 2026-11-08 read that stopped at frame 906 of IMG_5624.MOV", 905 / 119.95, 27.0266667, 119.95),
    ("fast_cut.mp4, cut off at half", 9.8333333, 20.0, 30.0),
    ("bad.mp4, 15 of 60 frames", 0.4666667, 2.0, 30.0),
])
def test_measured_cut_off_reads_fail_with_the_shipped_setting(name, last_frame_s, length_s, fps):
    assert detect.seconds_missing(last_frame_s, length_s, fps) > 1.0, name


# ---- video_duration on real files ---------------------------------------------

av = pytest.importorskip("av")


def write_video(path, frames=90, fps=30, fmt=None, options=None):
    """A small real video: `frames` grey frames at `fps`, mpeg4 so any FFmpeg build has it."""
    with av.open(str(path), "w", format=fmt, options=options or {}) as out:
        stream = out.add_stream("mpeg4", rate=fps)
        stream.width, stream.height, stream.pix_fmt = 64, 48, "yuv420p"
        for i in range(frames):
            frame = av.VideoFrame.from_ndarray(np.full((48, 64, 3), i % 255, np.uint8), format="rgb24")
            for packet in stream.encode(frame):
                out.mux(packet)
        for packet in stream.encode():
            out.mux(packet)
    return str(path)


def test_length_comes_from_the_header(tmp_path):
    assert detect.video_duration(write_video(tmp_path / "v.mp4")) == pytest.approx(3.0, abs=0.04)


def test_length_without_a_header_comes_from_the_last_packet(tmp_path):
    # a live-recorded mkv/webm states no length anywhere in its header
    path = write_video(tmp_path / "live.mkv", fmt="matroska", options={"live": "1"})
    with av.open(path) as c:
        assert c.streams.video[0].duration is None and c.duration is None
    assert detect.video_duration(path) == pytest.approx(3.0, abs=0.04)


def test_a_file_pyav_cannot_open_raises(tmp_path):
    junk = tmp_path / "junk.mp4"
    junk.write_bytes(b"not really a video")
    with pytest.raises(detect.UnreadableVideoError, match="junk.mp4"):
        detect.video_duration(str(junk))


def test_a_real_cut_off_file_fails_and_a_complete_one_passes(tmp_path, monkeypatch):
    # header at the front (faststart), then cut at half: the header still says
    # 3 s but the frames stop at about 1.5 s, as when a copy is interrupted
    monkeypatch.setattr(detect, "create_backend", lambda *a, **kw: FakeBackend())
    full = write_video(tmp_path / "full.mp4", options={"movflags": "faststart"})
    assert len(detect.detect_video(full, "unused.task").timestamps) == 90
    data = (tmp_path / "full.mp4").read_bytes()
    cut = tmp_path / "cut.mp4"
    cut.write_bytes(data[: len(data) // 2])
    with pytest.raises(detect.IncompleteVideoError, match=r"of the 3\.0 s of .*cut\.mp4"):
        detect.detect_video(str(cut), "unused.task")
