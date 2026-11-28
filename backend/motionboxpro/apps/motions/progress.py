"""
Turns the pipeline's printed lines into a website render's progress: the stage it is in and, per camera,
how far detection has got (desktop port SPEC done checks 3 and 4). A port of the desktop tester's
desktop/src/shared/progress.ts (ProgressTracker.read), keeping only what the website shows; the line
formats come from mocap_pipeline/run_pipeline.py and stage1_keypoints/detect.py ("progress: detect" lines,
printed when MOCAP_PROGRESS is set). Pure: no Django, tested in tests_progress.py.
"""
from __future__ import annotations

import re
import threading
from pathlib import PurePath

# the stages, in order; the same names as MotionVersion.Stage
DETECTING, SYNCING, CALIBRATING, TRIANGULATING, WRITING = "detecting", "syncing", "calibrating", "triangulating", "writing"
STAGE_ORDER = [DETECTING, SYNCING, CALIBRATING, TRIANGULATING, WRITING]

# per-camera states, as the desktop names them
WAITING, RUNNING, DONE, REUSED, FAILED = "waiting", "detecting", "done", "reused", "failed"

_PROGRESS = re.compile(r"^progress: detect (.+) (\d+)/(-?\d+)$")
_DETECTING = re.compile(r"^Detecting joints in (.+?)(?: \([^()]*\))?$")
_AT_ONCE = re.compile(r"^Detecting \d+ videos at once, (\d+) process")
_FAILED_SUMMARY = re.compile(r"^Detection failed for \d+ of \d+ video")
_SAVED_FRAMES = re.compile(r"^Saved \d+ frames of 3D joints to ")


def _base(path: str) -> str:
    return PurePath(path.replace("\\", "/")).name


class ProgressReader:
    """
    Fed one printed line at a time (feed), it keeps the stage and each camera's state. `videos` are the
    render's video paths in camera-slot order. snapshot() is what the page is sent. Thread-safe: the
    pipeline prints from its main thread and from the thread that relays the detection workers' lines.
    """

    def __init__(self, videos: list[str]):
        self._lock = threading.Lock()
        self.paths = list(videos)
        self.names = [_base(v) for v in videos]
        self.stage: str | None = None
        self._at_once = 1
        self.cameras = [{"state": WAITING, "frame": None, "total": None, "detail": ""} for _ in videos]
        self.changed = False

    # ---- which camera a line is about ----
    def _camera_at(self, rest: str, sep: str) -> tuple[int, str] | None:
        """The camera whose path or file name `rest` starts with, followed by `sep`; the longest name wins."""
        best = None
        for i, (full, name) in enumerate(zip(self.paths, self.names)):
            for candidate in (full, name):
                if rest.startswith(candidate + sep) and (best is None or len(candidate) > best[2]):
                    best = (i, rest[len(candidate) + len(sep):], len(candidate))
        return (best[0], best[1]) if best else None

    def _camera_of(self, path: str) -> int | None:
        name = _base(path)
        return self.names.index(name) if name in self.names else None

    def _start_queued(self) -> None:
        running = sum(1 for c in self.cameras if c["state"] == RUNNING)
        for c in self.cameras:
            if running >= self._at_once:
                break
            if c["state"] == WAITING and c["detail"] == "queued":
                c.update(state=RUNNING, detail="starting")
                running += 1

    def _finish_detection(self) -> None:
        for c in self.cameras:
            if c["state"] not in (FAILED, REUSED):
                c["state"] = DONE
                if c["total"]:
                    c["frame"] = c["total"]

    def _set_stage(self, stage: str) -> None:
        # never back: a late detection line from a worker must not undo a later stage
        if self.stage is None or STAGE_ORDER.index(stage) >= STAGE_ORDER.index(self.stage):
            self.stage = stage

    # ---- reading ----
    def feed(self, line: str) -> None:
        line = line.rstrip()
        with self._lock:
            before = (self.stage, repr(self.cameras))
            self._read(line)
            if (self.stage, repr(self.cameras)) != before:
                self.changed = True

    def _read(self, line: str) -> None:
        m = _PROGRESS.match(line)
        if m:
            # the full path first: two recordings can share a file name in different folders (scan A-F1)
            hit = self._camera_at(line[len("progress: detect "):], " ")
            i = hit[0] if hit else self._camera_of(m.group(1))
            if i is not None:
                c = self.cameras[i]
                # a video that has finished or failed keeps its state; progress lines can lag behind
                if c["state"] in (WAITING, RUNNING):
                    total = int(m.group(3))
                    c.update(state=RUNNING, frame=int(m.group(2)), total=total if total > 0 else None, detail="")
                self._set_stage(DETECTING)
            return

        m = _DETECTING.match(line)
        if m:
            hit = self._camera_at(line[len("Detecting joints in "):], " (")
            i = hit[0] if hit else self._camera_of(m.group(1))
            if i is not None and self.cameras[i]["state"] == WAITING:
                self.cameras[i]["detail"] = "queued"
                self._start_queued()
            self._set_stage(DETECTING)
            return

        m = _AT_ONCE.match(line)
        if m:
            self._at_once = int(m.group(1))
            self._start_queued()
            return

        if line.startswith("Detected joints in "):
            hit = self._camera_at(line[len("Detected joints in "):], " (")
            i = hit[0] if hit else self._camera_of(re.sub(r" \([^()]*\)$", "", line[len("Detected joints in "):]))
            if i is not None:
                c = self.cameras[i]
                c.update(state=DONE, detail="")
                if c["total"]:
                    c["frame"] = c["total"]
            self._start_queued()
            self._set_stage(DETECTING)
            # every camera done: syncing comes next. With one failed, the pipeline stops after detection
            if all(c["state"] in (DONE, REUSED) for c in self.cameras):
                self._set_stage(SYNCING)
            return

        if line.startswith("Detection failed for ") and not _FAILED_SUMMARY.match(line):
            hit = self._camera_at(line[len("Detection failed for "):], ": ")
            if hit:
                self.cameras[hit[0]].update(state=FAILED, detail=hit[1])
                self._start_queued()
                self._set_stage(DETECTING)
            return

        if line.startswith("Using saved joints for "):
            rest = line[len("Using saved joints for "):]
            hit = self._camera_at(rest, " (")
            i = hit[0] if hit else self._camera_of(re.sub(r" \([^()]*\)$", "", rest))
            if i is not None:
                self.cameras[i].update(state=REUSED, detail="saved joints reused")
            self._set_stage(DETECTING)
            return

        if re.match(r"^(?:Clap|Chirp) at ", line) or line.startswith("Using saved clap times"):
            self._finish_detection()
            self._set_stage(CALIBRATING)
            return

        if line.startswith(("Calibration started from", "Calibration from the performer", "Scale:")):
            self._finish_detection()
            self._set_stage(CALIBRATING)
            return

        if line.startswith(("Saved calibration to", "Using existing calibration")):
            self._finish_detection()
            self._set_stage(TRIANGULATING)
            return

        if line.startswith("Using saved 3D joints") or _SAVED_FRAMES.match(line) or line.startswith(
                "Saved skeleton animation to"):
            self._set_stage(WRITING)
            return

    def cancel(self) -> None:
        """The render was cancelled: every camera still waiting or detecting is marked cancelled."""
        with self._lock:
            for c in self.cameras:
                if c["state"] in (WAITING, RUNNING):
                    c.update(state="cancelled", detail="")
            self.changed = True

    def snapshot(self, clean=lambda text: text) -> dict:
        """What the page is sent: the stage and each camera, its file name and how far it got. `clean`
        takes server paths out of a camera's detail (rendering.remove_paths)."""
        with self._lock:
            return {
                "stage": self.stage,
                "cameras": [
                    {"slot": i, "name": name, "state": c["state"], "frame": c["frame"], "total": c["total"],
                     "detail": clean(c["detail"]) if c["detail"] else ""}
                    for i, (name, c) in enumerate(zip(self.names, self.cameras))
                ],
            }


class LiveLog:
    """
    What the render prints, kept whole as before (the version's log) and also fed line by line to a
    ProgressReader. Used in place of io.StringIO with contextlib.redirect_stdout; writes may come from
    two threads, so they are serialised.
    """

    def __init__(self, reader: ProgressReader | None = None):
        self._lock = threading.Lock()
        self._parts: list[str] = []
        self._partial = ""
        self.reader = reader

    def write(self, text: str) -> int:
        with self._lock:
            self._parts.append(text)
            lines = (self._partial + text).split("\n")
            self._partial = lines.pop()
        if self.reader is not None:
            for line in lines:
                # a counter rewritten with "\r" reads as its last state, as a terminal shows it
                self.reader.feed(line.rsplit("\r", 1)[-1])
        return len(text)

    def flush(self) -> None:
        pass

    def getvalue(self) -> str:
        with self._lock:
            return "".join(self._parts)
