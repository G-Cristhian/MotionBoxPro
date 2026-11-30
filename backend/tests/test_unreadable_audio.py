"""
A video whose audio track cannot be decoded (#194): the clap and chirp searches
and check_videos say "Audio is unreadable." instead of crashing with ffmpeg's
error. One real damaged file (tests.synthetic_video.damage_audio) and a fake
decoder for the error kinds a damaged file can raise.
"""
import av
import pytest

from mocap_pipeline import check_videos
from mocap_pipeline.stage2_reconstruct import sync
from tests.synthetic_video import damage_audio, write_video


@pytest.fixture(scope="module")
def videos(tmp_path_factory):
    d = tmp_path_factory.mktemp("damaged")
    write_video(d / "cam0.mp4", fps=30, seconds=4.0, clap_at=1.20, seed=0)
    write_video(d / "broken.mp4", fps=30, seconds=4.0, clap_at=1.20, seed=1)
    damage_audio(d / "broken.mp4")
    return {p.stem: str(p) for p in d.iterdir()}


def test_damaged_audio_is_reported_as_unreadable_in_plain_words(videos):
    with pytest.raises(sync.AudioUnreadableError) as info:
        sync.detect_claps([videos["cam0"], videos["broken"]])
    assert str(info.value) == "broken.mp4: Audio is unreadable."
    # still a ClapNotFoundError, so run_pipeline stops and points to --sync
    assert isinstance(info.value, sync.ClapNotFoundError)


def test_damaged_audio_is_unreadable_for_the_chirp_too(videos):
    with pytest.raises(sync.AudioUnreadableError, match="broken.mp4: Audio is unreadable."):
        sync.detect_sync_times([videos["broken"]], signal="chirp")


def test_check_videos_says_audio_is_unreadable_and_keeps_going(videos, capsys):
    assert check_videos.check([videos["cam0"], videos["broken"]]) == 1
    out = capsys.readouterr().out
    broken = out.split("broken.mp4\n")[1]
    assert "  video   640x360" in broken             # the video itself still opens
    assert "  FAIL    Audio is unreadable.\n" in broken
    assert "no clap" not in broken                    # the desktop tester would suggest a lower threshold
    assert "avcodec" not in out


class _FailingDecode:
    """The real container, except decoding yields `good` frames and then raises `error`."""

    def __init__(self, container, error, good):
        self._c, self._error, self._good = container, error, good

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self._c.close()

    @property
    def streams(self):
        return self._c.streams

    def decode(self, stream):
        for i, frame in enumerate(self._c.decode(stream)):
            if i >= self._good:
                break
            yield frame
        raise self._error


def _fail_decoding(monkeypatch, error, good=0):
    real_open = av.open
    monkeypatch.setattr(av, "open", lambda path, *a, **kw: _FailingDecode(real_open(path, *a, **kw), error, good))


# what damaged copies of one mp4 raised in the #194 probe, plus what an all-0xFF packet raises
@pytest.mark.parametrize("error", [
    av.error.InvalidDataError(1094995529, "Invalid data found when processing input", "avcodec_send_packet()"),
    av.error.PermissionError(1, "Operation not permitted", "avcodec_send_packet()"),
    av.error.UndefinedError(50531338, "Error number -50531338 occurred", "avcodec_send_packet()"),
])
def test_any_decoder_error_is_unreadable_audio_without_ffmpeg_text(videos, monkeypatch, error):
    _fail_decoding(monkeypatch, error)
    with pytest.raises(sync.AudioUnreadableError) as info:
        sync.find_clap_time(videos["cam0"])
    assert str(info.value) == "cam0.mp4: Audio is unreadable."
    assert info.value.__cause__ is error              # kept for whoever debugs it


def test_audio_that_breaks_after_the_clap_still_fails(videos, monkeypatch):
    # 1.2 s of 1024-sample AAC frames at 48 kHz is ~56 frames, so the clap decodes; the run still fails
    _fail_decoding(monkeypatch, av.error.InvalidDataError(1094995529, "Invalid data", None), good=100)
    with pytest.raises(sync.AudioUnreadableError):
        sync.find_clap_time(videos["cam0"])


def test_running_out_of_memory_is_not_called_unreadable_audio(videos, monkeypatch):
    _fail_decoding(monkeypatch, av.error.MemoryError(12, "Cannot allocate memory", None))
    with pytest.raises(av.error.MemoryError):
        sync.find_clap_time(videos["cam0"])
