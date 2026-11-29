"""
"Check videos" on the motion page (desktop port SPEC done checks 1 and 2): the desktop's pre-flight check
(mocap_pipeline.check_videos.check_data) run by the server on a motion's recordings, worded for someone at
the website rather than at a command line, each problem with what to do next. Nothing here runs the pose
detector, so it takes seconds.
"""
from __future__ import annotations

import threading
import time

from .website_words import website_words

# a check is about one motion's files; the same motion is checked once at a time (per server process)
_running: set[int] = set()
_running_lock = threading.Lock()

# the 1x lens's 35 mm equivalent focal lengths, for the words only (check_videos.MAIN_LENS_35MM decides)
# a problem stops the render; a warning is worth fixing next time; info is only said
PROBLEM, WARNING, INFO = "problem", "warning", "info"


class AlreadyChecking(Exception):
    pass


def _note(level: str, text: str) -> dict:
    return {"level": level, "text": text}


def _plain_reason(reason: str | None) -> str:
    """The clap detector's reason with its command-line advice in website words (website_words.py)."""
    if not reason:
        return ""
    return website_words(reason.strip())


def _without_paths(text: str | None, data: dict) -> str | None:
    """A message with each video's server path replaced by its file name, and any other server path taken out."""
    if not text:
        return text
    from .rendering import remove_paths

    for v in data["videos"]:
        text = text.replace(v["path"], v["name"])
    return remove_paths(text)


LENS_WORDS = {
    "ultra_wide": "Filmed with the 0.5x ultra-wide lens. Film with the 1x lens: the wide lens bends the picture "
                  "and the joints come out less accurate.",
    "telephoto": "Filmed zoomed in (2x or more). Film with the 1x lens, so the whole body fits and the cameras "
                 "can be matched.",
    "apple_no_focal": "This iPhone video has no focal length in its camera data, so the server has to guess the "
                      "field of view, and the result may be less accurate. If you know the camera's field of view, "
                      "enter it under \"More settings\".",
    "mov_no_metadata": "This .MOV file has no iPhone camera data; it may have been exported or edited. Upload the "
                       "original file from the phone if you can.",
    "not_iphone": "This video has no lens data (it is not from an iPhone), so the server has to guess the field of "
                  "view, and the result may be less accurate. If you know the camera's field of view, enter it "
                  "under \"More settings\".",
}


def words(data: dict, names: list[str], window_s: float, slots: list[int] | None = None) -> dict:
    """
    check_data's answer in the website's words. `names` are the recordings' names and `slots` their camera slots,
    in camera order; a slot is the number the page shows (Cam slot + 1), which can have gaps after a recording was
    taken out of the motion, so it is sent, not worked out from the position.
    """
    signal = data["signal"]
    sound = "chirp" if signal == "chirp" else "clap"
    slots = slots if slots is not None else list(range(len(data["videos"])))

    def label(i: int) -> str:
        if i >= len(data["videos"]):
            return "one video"
        name = names[i] if i < len(names) and names[i] else data["videos"][i]["name"]
        return f"Cam {slots[i] + 1} · {name}"

    videos = []
    for i, (v, name) in enumerate(zip(data["videos"], names)):
        slot = slots[i]
        notes = []
        entry = {"slot": slot, "name": name or v["name"], "file": v["name"], "readable": v["readable"],
                 "width": v.get("width"), "height": v.get("height"), "fps": v.get("fps"),
                 "duration_s": v.get("duration_s"), "clap_s": v.get("clap_s"), "typed": bool(v.get("typed")),
                 "lens": None, "notes": notes}
        videos.append(entry)
        if not v["readable"]:
            notes.append(_note(PROBLEM, "This video's picture can't be read on the server (the file may be damaged or "
                                        "in a format it can't decode). Upload the original file from the phone again."
                               if v.get("no_picture") else
                               "This file can't be opened as a video. Upload the original file from the phone again."))
            continue
        lens = v["lens"]
        if lens["focal_35mm"]:
            entry["lens"] = f"{lens['model'] or 'iPhone'}, {lens['focal_35mm']:g} mm lens"
        if lens["issue"] in LENS_WORDS:
            # a phone that is not an iPhone writes no lens data: said, not counted (the command line says it too)
            notes.append(_note(INFO if lens["issue"] == "not_iphone" else WARNING, LENS_WORDS[lens["issue"]]))
        if lens["cinematic"]:
            notes.append(_note(WARNING, "Recorded in Cinematic mode, which may change the picture. Use Video mode."))
        if v["low_fps"]:
            notes.append(_note(WARNING, f"Recorded at {v['fps']:.0f} frames per second. Fast movement tracks better "
                                        "at 60 or 120: set the camera to 60 or 120 fps."))
        reason = v["clap_reason"] or ""
        if v["clap_s"] is None and ("has no audio track" in reason or "audio track is empty" in reason):
            notes.append(_note(PROBLEM, f"This video has no sound, so its {sound} can't be heard and it can't be matched "
                                        "in time with the others. Upload the original file from the phone (an exported "
                                        "or edited copy may have lost its sound), or record again with the microphone on."))
        elif v["clap_s"] is None and (v.get("audio_unreadable") or "the sound could not be read" in reason):
            notes.append(_note(PROBLEM, "This video's sound can't be read on the server (the file may be damaged), so "
                                        f"its {sound} can't be found. Upload the original file from the phone again."))
        elif v["clap_s"] is None:
            detail = _plain_reason(_without_paths(v["clap_reason"], data))
            notes.append(_note(PROBLEM, f"No {sound} found in the first {window_s:.0f} seconds, so this video can't be "
                                        f"matched in time with the others. Record again and "
                                        + ("play the sync chirp" if sound == "chirp" else
                                           "clap once, loudly, where every phone can hear it,")
                                        + " in the first few seconds."
                                        + (f" ({detail})" if detail else "")))
        elif v.get("typed_past_end"):
            notes.append(_note(PROBLEM, f"The {sound} time typed under \"More settings\", {v['clap_s']:.2f} s, is at or "
                                        f"past the end of this video ({v['duration_s']:.1f} s long). Fix the time."))
        elif v.get("typed"):
            notes.append(_note(INFO, f"{sound.capitalize()} time typed under \"More settings\": {v['clap_s']:.2f} s. "
                                     "The sound is not searched."))
        elif v["clap_late"]:
            notes.append(_note(WARNING, f"The {sound} is near the end of the first {window_s:.0f} seconds the server "
                                        f"listens to. Next time, {sound} sooner after pressing record."))

    across = data["across"]
    together = []
    if across["too_few"]:
        together.append(_note(PROBLEM, "A render needs at least 2 videos. Add another camera's recording."))
    # 119.4 and 119.95 fps are the same camera setting; only a real difference is worth a word
    if across["fps"] and max(across["fps"]) - min(across["fps"]) > 1:
        together.append(_note(WARNING, "The phones recorded at different frame rates ("
                                       + ", ".join(f"{f}" for f in across["fps"]) + " fps). It works, but set every "
                                       "phone to the same rate next time."))
    if across["sizes"]:
        together.append(_note(WARNING, "The phones recorded at different sizes ("
                                       + ", ".join(f"{w}×{h}" for w, h in across["sizes"]) + "). It works, but use "
                                       "the same setting on every phone next time."))
    if across["length_spread_s"] is not None:
        together.append(_note(WARNING, f"The videos' lengths differ by {across['length_spread_s']:.0f} seconds. Was "
                                       "one phone started late or stopped early? The render uses only the time all "
                                       "phones recorded."))
    paths = [v["path"] for v in data["videos"]]
    for path, ms in across.get("disagreements", []):
        # the pipeline keeps this camera's own clap; if it took the wrong sound, its joints land at the wrong moments
        i = paths.index(path) if path in paths else len(paths)
        together.append(_note(WARNING, f"The {sound} in {label(i)} does not line up with the one in {label(0)}: "
                                       f"matching them moves it {abs(ms):.0f} ms, too far to trust. The render keeps "
                                       f"the {sound} it found, so if that was the wrong sound, this camera's joints will "
                                       f"be out of step. Record again with one clear {sound}, with no other loud "
                                       f"sound just after it."))
    if across["cross_check_error"]:
        together.append(_note(WARNING, f"The {sound}s could not be matched across the cameras: "
                                       f"{_plain_reason(_without_paths(across['cross_check_error'], data))}"))

    unusable = sum(1 for v in videos if any(n["level"] == PROBLEM for n in v["notes"]))
    warnings = sum(1 for v in videos for n in v["notes"] if n["level"] == WARNING) + sum(
        1 for n in together if n["level"] == WARNING)
    blocked = unusable > 0 or any(n["level"] == PROBLEM for n in together)
    if blocked:
        verdict = "problems"
        summary = (f"{unusable} of {len(videos)} videos can't be used yet. See below for what to do."
                   if unusable else "These videos can't be rendered yet. See below for what to do.")
    elif warnings:
        verdict = "warnings"
        summary = f"The videos can be rendered. {warnings} {'thing' if warnings == 1 else 'things'} to look at below."
    else:
        verdict = "ok"
        summary = "The videos can be rendered. Nothing to fix."
    return {"verdict": verdict, "summary": summary, "videos": videos, "across": together, "signal": signal}


def _use_typed_times(data: dict, clap_times: list[float]) -> None:
    """
    Typed clap times (More settings) stand in for the ones found from the sound, as they do in a render (the
    pipeline skips the clap search when times are given): each readable video takes its typed time, and what the
    sound search said about it (not found, late, not lining up across cameras) no longer applies.
    """
    for v, t in zip(data["videos"], clap_times):
        if v["readable"]:
            v["clap_s"], v["clap_reason"], v["clap_late"], v["typed"] = float(t), None, False, True
            length = v.get("duration_s")
            v["typed_past_end"] = bool(length and float(t) >= length)
    data["across"]["disagreements"] = []
    data["across"]["cross_check_error"] = None


def check_motion(motion, settings: dict | None = None) -> dict:
    """
    Runs the check on the motion's recordings in camera order, with the clap loudness, sync signal and typed clap
    times chosen under "More settings" (render_settings.py; the defaults when left out). Raises AlreadyChecking if
    one is running.
    """
    from mocap_pipeline import config
    from mocap_pipeline.check_videos import check_data

    with _running_lock:
        if motion.pk in _running:
            raise AlreadyChecking()
        _running.add(motion.pk)
    try:
        links = list(motion.motion_recordings.select_related("recording").order_by("camera_slot"))
        paths = [link.recording.video.path for link in links]
        names = [link.recording.name for link in links]
        slots = [link.camera_slot for link in links]
        started = time.perf_counter()
        settings = settings or {}
        data = check_data(paths, float(settings.get("clap_loudness") or 1.0), settings.get("sync_signal") or "clap")
        if settings.get("clap_times"):
            _use_typed_times(data, settings["clap_times"])
        result = words(data, names, config.CLAP_SEARCH_WINDOW_S, slots)
        result["seconds"] = round(time.perf_counter() - started, 1)
        return result
    finally:
        with _running_lock:
            _running.discard(motion.pk)
