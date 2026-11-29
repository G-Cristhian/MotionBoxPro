"""
iPhone lens metadata on files built box by box (tests/apple_metadata.py), laid
out like originals from iOS 26.6.2 and 27.0: the lens keys in the video
track's 'meta' atom, make and model in the movie's.
"""
import numpy as np
import pytest

from mocap_pipeline import check_videos, run_pipeline
from mocap_pipeline.stage2_reconstruct import calibrate
from mocap_pipeline.stage2_reconstruct import iphone_camera as ic
import struct

from tests.apple_metadata import add_apple_metadata, box, trak_box, write_mov
from tests.synthetic_video import write_video

MOVIE = {ic.MAKE_KEY: "Apple", ic.MODEL_KEY: "iPhone 17 Pro Max", ic.SOFTWARE_KEY: "26.6.2"}
MAIN = {ic.LENS_KEY: "iPhone 17 Pro Max back camera 6.765mm f/1.78", ic.FOCAL_35MM_KEY: "25"}
ULTRA_WIDE = {ic.LENS_KEY: "iPhone 17 Pro Max back camera 2.22mm f/2.2", ic.FOCAL_35MM_KEY: "14"}


def iphone_file(tmp_path, video=MAIN, movie=MOVIE, name="IMG_0001.MOV", tracks_before=()):
    path = tmp_path / name
    write_mov(path, movie, [*tracks_before, trak_box(b"vide", video), trak_box(b"soun")])
    return str(path)


def test_lens_keys_are_read_from_the_video_track(tmp_path):
    md = ic.read_metadata(iphone_file(tmp_path))
    assert md[ic.MODEL_KEY] == "iPhone 17 Pro Max"
    assert md[ic.LENS_KEY] == "iPhone 17 Pro Max back camera 6.765mm f/1.78"
    assert ic.focal_35mm(md) == 25.0


def test_track_level_focal_length_makes_an_iphone_camera(tmp_path):
    path = iphone_file(tmp_path)
    assert ic.is_iphone_video(path)
    K, _ = ic.iphone_intrinsics(path, (1920, 1080))
    assert K[0, 0] == pytest.approx(25 * np.hypot(1920, 1080) / ic.FULL_FRAME_DIAGONAL_MM)   # about 1273 px
    assert (K[0, 2], K[1, 2]) == (960, 540)


def test_movie_level_keys_still_work_and_win(tmp_path):
    path = tmp_path / "old.MOV"
    write_mov(path, {**MOVIE, ic.FOCAL_35MM_KEY: "26"}, [trak_box(b"vide", ULTRA_WIDE)])
    md = ic.read_metadata(str(path))
    assert ic.focal_35mm(md) == 26.0                 # the movie's value is kept
    assert md[ic.LENS_KEY] == ULTRA_WIDE[ic.LENS_KEY]  # the track fills in what the movie lacks


def test_only_the_video_track_is_read(tmp_path):
    decoy = trak_box(b"meta", {ic.FOCAL_35MM_KEY: "77"})     # a timed metadata track listed first
    path = iphone_file(tmp_path, tracks_before=[decoy])
    assert ic.focal_35mm(ic.read_metadata(path)) == 25.0


def cut_inside_moov(tmp_path):
    """Copies of an iPhone file cut at every length inside its moov atom (a copy that stopped early)."""
    data = open(iphone_file(tmp_path), "rb").read()
    moov_start = data.index(b"moov") - 4
    path = tmp_path / "cut.MOV"
    for length in range(moov_start + 1, len(data)):
        path.write_bytes(data[:length])
        yield str(path)


def test_a_cut_file_never_escapes_as_struct_error(tmp_path):
    damaged = 0
    for path in cut_inside_moov(tmp_path):
        try:
            ic.read_metadata(path)
        except ic.IPhoneMetadataError as e:
            damaged += "damaged QuickTime metadata" in str(e)
    assert damaged > 0     # the cuts do reach the parser's unpacks, not only the moov header check


def test_a_cut_iphone_file_falls_back_to_fov(tmp_path, capsys):
    """--camera iphone with a damaged file: the run goes on with --fov instead of stopping."""
    for path in cut_inside_moov(tmp_path):
        try:
            ic.read_metadata(path)
        except ic.IPhoneMetadataError as e:
            if "damaged" in str(e):
                break

    class Keypoints:
        width, height = 1920, 1080

    (K,) = run_pipeline.camera_intrinsics([Keypoints()], [path], ["iphone"], [60.0])
    np.testing.assert_array_equal(K, calibrate.initial_intrinsics(1920, 1080, 60.0))
    out = capsys.readouterr().out
    assert "has damaged QuickTime metadata" in out and "Falling back to --fov 60.0" in out


FTYP = box(b"ftyp", b"qt  \0\0\0\0qt  ")
MOOV_PAYLOAD = box(b"moov", trak_box(b"vide", MAIN))[8:]


def test_a_keys_entry_smaller_than_its_header_is_damaged(tmp_path):
    # a size-0 entry used to stop the loop's position while it ran `count` times (up to 4 billion);
    # a million keeps this test quick if the guard is ever lost
    keys = box(b"keys", struct.pack(">II", 0, 1_000_000) + struct.pack(">I4s", 0, b"mdta"))
    path = tmp_path / "keys.MOV"
    path.write_bytes(FTYP + box(b"moov", box(b"meta", keys + box(b"ilst"))))
    with pytest.raises(ic.IPhoneMetadataError, match="damaged QuickTime metadata"):
        ic.read_metadata(str(path))


@pytest.mark.parametrize("bits, size", [(32, size) for size in range(2, 8)] + [(64, size) for size in range(1, 16)])
def test_a_moov_smaller_than_its_header_is_damaged(tmp_path, bits, size):
    header = struct.pack(">I4s", size, b"moov") if bits == 32 else struct.pack(">I4sQ", 1, b"moov", size)
    path = tmp_path / "small_moov.MOV"
    path.write_bytes(FTYP + header + MOOV_PAYLOAD)
    with pytest.raises(ic.IPhoneMetadataError, match="damaged QuickTime metadata"):
        ic.read_metadata(str(path))     # was ValueError from fp.read() with a negative length


def test_a_moov_of_size_zero_runs_to_the_end_of_the_file(tmp_path):
    path = tmp_path / "last_moov.MOV"
    path.write_bytes(FTYP + struct.pack(">I4s", 0, b"moov") + MOOV_PAYLOAD)
    assert ic.focal_35mm(ic.read_metadata(str(path))) == 25.0


@pytest.mark.parametrize("value, expected", [("25", 25.0), ("50.00mm", 50.0), (" 13.5 mm", 13.5), (26, 26.0),
                                             ("", None), ("unknown", None), (0, None), (b"\x19", None)])
def test_focal_length_text_forms(value, expected):
    # Apple's docs give "50.00mm" as the example; the files checked have "25" or "14"
    assert ic.focal_35mm({ic.FOCAL_35MM_KEY: value}) == expected


def test_apple_file_without_lens_keys_is_not_called_re_exported(tmp_path):
    path = tmp_path / "IMG_0002.MOV"
    write_mov(path, MOVIE, [trak_box(b"vide")])
    assert not ic.is_iphone_video(str(path))
    with pytest.raises(ic.IPhoneMetadataError) as info:
        ic.iphone_intrinsics(str(path), (1920, 1080))
    assert "re-exported" not in str(info.value)
    assert "iPhone 17 Pro Max, iOS 26.6.2" in str(info.value)

    lines = "\n".join(check_videos.lens_report(str(path)))
    assert "re-exported" not in lines
    assert "WARNING iPhone 17 Pro Max (iOS 26.6.2) file without a focal length" in lines
    assert "--fov, default 65" in lines


def test_mov_without_apple_tags_is_still_called_re_exported(tmp_path):
    path = tmp_path / "shared.mov"
    write_mov(path, None, [trak_box(b"vide")])
    assert check_videos.lens_report(str(path)) == [
        "  WARNING .MOV without iPhone lens metadata: re-exported? Copy the original again, "
        "or run with --camera webcam --fov"]


def test_main_lens_reports_without_warnings(tmp_path):
    assert check_videos.lens_report(iphone_file(tmp_path)) == [
        "  lens    iPhone 17 Pro Max, iPhone 17 Pro Max back camera 6.765mm f/1.78, 25 mm (35 mm equiv.) from metadata"]


@pytest.mark.parametrize("focal, warning", [("14", "0.5x ultra wide"), ("77", "telephoto")])
def test_lenses_other_than_1x_are_warned(tmp_path, focal, warning):
    lines = check_videos.lens_report(iphone_file(tmp_path, {**MAIN, ic.FOCAL_35MM_KEY: focal}))
    assert lines[0].startswith("  lens    ") and f"{focal} mm (35 mm equiv.)" in lines[0]
    assert lines[1].startswith("  WARNING") and warning in lines[1] and "protocol asks for 1x" in lines[1]


@pytest.mark.parametrize("cinematic", [
    {ic.CINEMATIC_KEY: b"\0\0\0\x08cvid", ic.CINEMATIC_INTENT_KEY: 0},    # as on an iPhone 18 Pro, iOS 27.0
    {ic.CINEMATIC_INTENT_KEY: 1},                                           # Apple's documented flag
])
def test_cinematic_mode_is_warned(tmp_path, cinematic):
    lines = check_videos.lens_report(iphone_file(tmp_path, movie={**MOVIE, **cinematic}))
    assert any(line.startswith("  WARNING Cinematic mode keys") for line in lines)


def test_not_cinematic_without_the_keys(tmp_path):
    lines = check_videos.lens_report(iphone_file(tmp_path, movie={**MOVIE, ic.CINEMATIC_INTENT_KEY: 0}))
    assert not any("Cinematic" in line for line in lines)


def test_check_reads_the_lens_from_a_real_video(tmp_path, capsys):
    """Apple's boxes written into a decodable video: check() prints the lens and the 0.5x warning."""
    phone = tmp_path / "IMG_0003.MOV"
    write_video(phone, fps=60, seconds=3.0, clap_at=1.0, seed=4)
    add_apple_metadata(phone, MOVIE, ULTRA_WIDE)
    other = tmp_path / "cam1.mp4"
    write_video(other, fps=60, seconds=3.0, clap_at=0.8, seed=5)

    assert ic.is_iphone_video(str(phone))
    assert check_videos.check([str(phone), str(other)]) == 0
    out = capsys.readouterr().out
    assert "lens    iPhone 17 Pro Max, iPhone 17 Pro Max back camera 2.22mm f/2.2, 14 mm (35 mm equiv.)" in out
    assert "0.5x ultra wide" in out
    assert "re-exported" not in out
    assert "no lens metadata (not an iPhone file)" in out          # the plain .mp4
