"""
Pre-flight check for recorded videos, meant to run at the venue before the
tripods come down (docs/procedures/filming.md, section 9):

    cd backend
    python -m mocap_pipeline.check_videos take01/*

For every video: resolution, frame rate, length, audio, iPhone lens metadata
and the clap time (or the chirp's, with --sync-signal chirp). Then the claps are cross-checked between cameras the same
way the pipeline does. Problems are printed as WARNING (worth a retake) or
FAIL (the pipeline cannot use the file). Exit code 1 if anything FAILed.

Nothing here runs the pose detector, so it takes seconds per take.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import av
import cv2

from . import config
from .stage2_reconstruct import sync
from .stage2_reconstruct.iphone_camera import (CINEMATIC_INTENT_KEY, CINEMATIC_KEY, LENS_KEY, MAKE_KEY, MODEL_KEY,
                                               SOFTWARE_KEY, focal_35mm, read_metadata)

# frame rates below this get a warning: the protocol asks for 60 or 120
MIN_RECOMMENDED_FPS = 50.0
# videos in one take should be about the same length
MAX_DURATION_SPREAD_S = 5.0
# 35 mm equivalent focal lengths of the 1x lens. Apple's tech specs (support.apple.com/121032, /125089,
# /125090, /125091) list the main camera at 24 mm (16 Pro Max, 17 Pro, 17 Pro Max) or 26 mm (17), the
# 0.5x ultra wide at 13 mm f/2.2, and 2x and telephoto at 48 mm and up. Video files checked: a 16 Pro Max
# whose lens_model names a 6.765mm f/1.78 lens read 25; a 17, 17 Pro Max and 18 Pro naming a 2.22mm
# f/2.2 lens read 14. The 18 Pro's specs were not checked. The bounds are our choice between those
MAIN_LENS_35MM = (20.0, 35.0)


def video_info(path: str) -> dict:
    """
    Size, frame rate and frame count from the file, and whether its picture can be decoded: the first frame is
    read (detection fails on a file with no readable frame, detect.py). The end is not checked: a healthy iPhone
    video (2026-11-28) claims a few dozen more frames in its header than can be read near its end, which the
    pipeline handles, so a test there would call good files damaged.
    """
    cap = cv2.VideoCapture(path)
    try:
        if not cap.isOpened():
            return {"ok": False}
        frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        info = {
            "ok": True,
            "width": int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)),
            "height": int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)),
            "fps": float(cap.get(cv2.CAP_PROP_FPS)),
            "frames": frames,
        }
        if not cap.read()[0]:
            return {"ok": False, "no_picture": True}
        return info
    finally:
        cap.release()


def iphone_info(path: str) -> dict | None:
    """Apple's tags from the file (make, model, iOS version, lens, 35 mm focal length, Cinematic mode), None if unreadable."""
    try:
        md = read_metadata(path)
    except Exception:
        return None
    return {"apple": md.get(MAKE_KEY) == "Apple", "model": md.get(MODEL_KEY), "software": md.get(SOFTWARE_KEY),
            "lens": md.get(LENS_KEY), "focal_35mm": focal_35mm(md),
            "cinematic": CINEMATIC_KEY in md or md.get(CINEMATIC_INTENT_KEY) == 1}


def lens_check(path: str) -> dict:
    """
    What the file's lens metadata says, as data (check_data): the model, lens and 35 mm focal length when
    known, and `issue`: None, "ultra_wide", "telephoto", "apple_no_focal", "mov_no_metadata" or "not_iphone".
    """
    apple = iphone_info(path) or {}
    focal = apple.get("focal_35mm")
    issue = None
    if focal:
        if focal < MAIN_LENS_35MM[0]:
            issue = "ultra_wide"
        elif focal > MAIN_LENS_35MM[1]:
            issue = "telephoto"
    elif apple.get("apple"):
        issue = "apple_no_focal"
    elif Path(path).suffix.lower() == ".mov":
        issue = "mov_no_metadata"
    else:
        issue = "not_iphone"
    return {"model": apple.get("model"), "lens": apple.get("lens"), "software": apple.get("software"),
            "focal_35mm": focal or None, "issue": issue, "cinematic": bool(apple.get("cinematic"))}


def lens_report(path: str, lens: dict | None = None) -> list[str]:
    """The lens lines check() prints for one video."""
    lens = lens if lens is not None else lens_check(path)
    focal, issue = lens["focal_35mm"], lens["issue"]
    lines = []
    if focal:
        lines.append(f"  lens    {lens['model']}, {lens['lens']}, {focal:g} mm (35 mm equiv.) from metadata")
        if issue == "ultra_wide":
            lines.append("  WARNING the lens metadata says the 0.5x ultra wide lens; the protocol asks for 1x")
        elif issue == "telephoto":
            lines.append("  WARNING the lens metadata says a telephoto lens or zoom; the protocol asks for 1x")
    elif issue == "apple_no_focal":
        lines.append(f"  WARNING {lens['model']} (iOS {lens['software']}) file without a focal length in its metadata: "
                     f"the pipeline will use --fov, default {config.DEFAULT_HFOV_DEG:.0f}; pass the measured value")
    elif issue == "mov_no_metadata":
        lines.append("  WARNING .MOV without iPhone lens metadata: re-exported? Copy the original again, "
                     "or run with --camera webcam --fov")
    else:
        lines.append(f"  lens    no lens metadata (not an iPhone file): needs --fov, default {config.DEFAULT_HFOV_DEG:.0f}")
    if lens["cinematic"]:
        # whether Cinematic mode changes the picture is not known (filming.md footnote 28)
        lines.append("  WARNING Cinematic mode keys in the metadata; the protocol asks for Video mode")
    return lines


# in clap_time's reason when the audio track is there but cannot be decoded; the website's wording
# (motionboxpro apps/motions/video_check.py) looks for it too
SOUND_UNREADABLE = "the sound could not be read"


def clap_time(path: str, threshold: float = 1.0, signal: str = "clap") -> tuple[float | None, str | None]:
    """
    Clap (or chirp) time in seconds, or (None, reason). The reason is the raw cause, without check()'s
    "no clap: " prefix; it contains SOUND_UNREADABLE when the audio cannot be decoded. threshold as in
    sync.find_clap_time.
    """
    try:
        if signal == "chirp":
            return sync.find_chirp_time(path, threshold), None
        audio = sync._read_audio(path, config.CLAP_SEARCH_WINDOW_S)
        return sync._clap_from_loudness(sync._loudness(audio), path, threshold), None
    except sync.AudioUnreadableError:
        return None, f"{path}: {SOUND_UNREADABLE} (Audio is unreadable.)"
    except sync.ClapNotFoundError as e:
        return None, str(e)
    except av.error.MemoryError:
        # out of memory is not a damaged file (as in sync._read_audio)
        raise
    except (av.error.FFmpegError, OSError, ValueError) as e:
        # damaged sound data fails while decoding, past the opening that ClapNotFoundError covers
        return None, f"{path}: {SOUND_UNREADABLE} ({e})"


def check_data(video_paths: list[str], threshold: float = 1.0, signal: str = "clap") -> dict:
    """
    The whole check as data, for check() to print and for the website's "Check videos" button to word
    (motionboxpro apps/motions/video_check.py). Per video: whether it opens, its size, frame rate, frames and
    length, its lens metadata (lens_check), whether the frame rate is under MIN_RECOMMENDED_FPS, and the clap
    (or chirp) time or why none was found, and whether it is late in the search window. Across cameras:
    differing frame rates, sizes or lengths, and the clap cross-check. `problems` counts unusable files.
    """
    videos = []
    for path in video_paths:
        entry = {"path": path, "name": Path(path).name, "readable": False, "no_picture": False}
        videos.append(entry)
        info = video_info(path)
        if not info["ok"]:
            entry["no_picture"] = bool(info.get("no_picture"))
            continue
        duration = info["frames"] / info["fps"] if info["fps"] else 0.0
        t, reason = clap_time(path, threshold, signal)
        entry.update(
            readable=True, width=info["width"], height=info["height"], fps=info["fps"], frames=info["frames"],
            duration_s=duration, low_fps=bool(info["fps"] and info["fps"] < MIN_RECOMMENDED_FPS),
            lens=lens_check(path), clap_s=t, clap_reason=reason,
            # not "no clap": a lower threshold (the desktop tester's advice for those) cannot help here
            audio_unreadable=t is None and SOUND_UNREADABLE in (reason or ""),
            clap_late=t is not None and t > config.CLAP_SEARCH_WINDOW_S - 1.0,
        )

    good = [v for v in videos if v["readable"]]
    across: dict = {"fps": None, "sizes": None, "length_spread_s": None, "claps": None, "cross_check_error": None,
                    "disagreements": [], "too_few": len(video_paths) < 2}
    if len(good) >= 2:
        fps = sorted({round(v["fps"]) for v in good})
        if len(fps) > 1:
            across["fps"] = fps
        sizes = sorted({(v["width"], v["height"]) for v in good})
        if len(sizes) > 1:
            across["sizes"] = sizes
        durations = [v["duration_s"] for v in good]
        if max(durations) - min(durations) > MAX_DURATION_SPREAD_S:
            across["length_spread_s"] = max(durations) - min(durations)
        # chirps are found against the known sweep, so there is nothing to cross-check
        if signal == "clap" and all(v["clap_s"] is not None for v in good) and len(good) == len(videos):
            try:
                # (video path, ms) for each camera whose clap camera 0's cross-check disagrees with
                across["claps"] = list(sync.detect_claps(video_paths, threshold, across["disagreements"]))
            except sync.ClapNotFoundError as e:
                across["cross_check_error"] = str(e)

    problems = sum(1 for v in videos if not v["readable"] or v.get("clap_s") is None)
    return {"signal": signal, "videos": videos, "across": across, "problems": problems}


def check(video_paths: list[str], threshold: float = 1.0, signal: str = "clap") -> int:
    data = check_data(video_paths, threshold, signal)
    for v in data["videos"]:
        print(f"\n{v['name']}")
        if not v["readable"]:
            print("  FAIL    picture cannot be decoded (no frame could be read)" if v["no_picture"]
                  else "  FAIL    cannot be opened as a video")
            continue
        print(f"  video   {v['width']}x{v['height']}, {v['fps']:.2f} fps, {v['frames']} frames, {v['duration_s']:.1f} s")
        if v["low_fps"]:
            print(f"  WARNING frame rate under {MIN_RECOMMENDED_FPS:.0f}; the protocol asks for 60 (or 120 for set C)")
        for line in lens_report(v["path"], v["lens"]):
            print(line)
        if v["clap_s"] is None and v["audio_unreadable"]:
            print("  FAIL    Audio is unreadable.")
        elif v["clap_s"] is None:
            print(f"  FAIL    no {signal}: {v['clap_reason']}")
        else:
            print(f"  {signal:<7} {v['clap_s']:.3f} s")
            if v["clap_late"]:
                print(f"  WARNING {signal} close to the {config.CLAP_SEARCH_WINDOW_S:.0f} s search window; "
                      f"{'play it' if signal == 'chirp' else 'clap'} sooner")

    across = data["across"]
    good = [v for v in data["videos"] if v["readable"]]
    if len(good) >= 2:
        print("\nacross cameras")
        if across["fps"]:
            print(f"  WARNING frame rates differ between phones: {across['fps']} (fine for the pipeline, "
                  f"but a take set should be recorded at one rate)")
        if across["sizes"]:
            print(f"  WARNING resolutions differ between phones: {across['sizes']}")
        if across["length_spread_s"] is not None:
            print(f"  WARNING lengths differ by {across['length_spread_s']:.1f} s; "
                  f"was a phone started late or stopped early?")
        for name, ms in across["disagreements"]:
            print(f"warning: {name}: clap cross-check against camera 0 disagrees by {ms:.0f} ms, "
                  f"keeping the detected clap (check it, or give --sync)")
        if across["claps"] is not None:
            print("  claps   " + ", ".join(f"{Path(p).name} {t:.3f} s" for p, t in zip(video_paths, across["claps"]))
                  + " (cross-checked against camera 0)")
        if across["cross_check_error"]:
            print(f"  WARNING cross-check failed: {across['cross_check_error']}")
    elif across["too_few"]:
        print("\nWARNING one video given; the pipeline needs at least 2")

    problems = data["problems"]
    print("\n" + ("All files usable." if problems == 0 else f"{problems} file(s) the pipeline cannot use."))
    return 1 if problems else 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Check recorded videos before leaving the venue.")
    parser.add_argument("videos", nargs="+", help="The videos of one take, camera 0 first.")
    parser.add_argument("--clap-threshold", type=float, default=1.0,
                        help="Multiplies how loud a clap must be against the room (0.5 accepts a clap half as strong).")
    parser.add_argument("--sync-signal", choices=list(sync.SYNC_SIGNALS), default="clap",
                        help="Look for the clap (default) or the sync chirp.")
    args = parser.parse_args()
    sys.exit(check(args.videos, args.clap_threshold, args.sync_signal))


if __name__ == "__main__":
    main()
