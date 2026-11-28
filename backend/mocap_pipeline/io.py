"""
Read and write the schemas.py dataclasses as files so each stage can be run
and debugged on its own, and so teammates can hand each other sample data.

Formats:
  * Keypoints2D and Pose3D: one .npz each (numpy arrays, compressed). Scalar
    and string fields are stored as 0-d arrays and read back with .item().
  * SyncResult and CameraRig: JSON, since they are small and people will want
    to read them (was the clap found at a sensible time? where are the cameras?).

run_pipeline.py writes every stage's result next to the output with these
names (see stage_paths) and, with --resume, loads them instead of recomputing.
A keypoints file also records a fingerprint of its source video so a changed
or swapped video is detected and re-detected rather than silently reused.

Every save writes to a temporary file in the same folder and then renames it
over the old one, so a run stopped part way (Ctrl-C, a full disk, the desktop
tester's Cancel) leaves the previous file or none, never half of one. A file
that cannot be read raises StageFileDamaged, naming it, so --resume can redo
that stage instead of crashing.
"""
from __future__ import annotations

import hashlib
import io as _bytes_io
import json
import os
import zipfile
import zlib
from contextlib import contextmanager
from pathlib import Path

import numpy as np

from .joints import MEDIAPIPE_JOINTS
from .schemas import Camera, CameraRig, Keypoints2D, Pose3D, SyncResult


# ---- saving and reading safely ------------------------------------------------

class StageFileDamaged(ValueError):
    """A stage file exists but cannot be read (cut short, or not a file this pipeline wrote)."""

    def __init__(self, path, reason: str):
        self.path = Path(path)
        # no "Error:" in the text: the desktop tester takes any line with it as the run's error
        super().__init__(f"{self.path.name} is damaged or cut short ({reason})")


def _write_bytes_then(fp, write) -> None:
    """write(fp). Separate so tests can stand in a save that is cut off part way."""
    write(fp)


def _temporary_name(path: Path) -> Path:
    """
    The same short hidden name for every save of `path`, so a save killed
    outright (Cancel, taskkill, power loss) leaves at most one leftover, which
    the next save replaces, and a long file name still fits the 255-character limit.
    """
    return path.with_name(f".{hashlib.sha256(path.name.encode('utf-8')).hexdigest()[:12]}.tmp")


def write_atomically(path, write) -> str:
    """
    Calls write(fp) on a temporary binary file next to `path`, then renames it
    over `path` in one step (os.replace), so a stop part way leaves the
    previous file or none, never half of one. Created with mode 0o666 less the
    umask, so the file gets the usual permissions; the temporary name starts with a dot and ends
    in .tmp, so nothing that lists the stage files picks it up. Anything already
    at the temporary name is removed first and the file is created new, so a
    link planted there is never followed. Two runs saving
    the same file at the same moment are not supported. Returns the
    file_checksum of what was written.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = _temporary_name(path)
    try:
        os.unlink(tmp)          # a leftover, or a link someone planted: removed, never written through
    except FileNotFoundError:
        pass
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    try:
        with os.fdopen(os.open(tmp, flags, 0o666), "wb") as fp:
            _write_bytes_then(fp, write)
            fp.flush()
            os.fsync(fp.fileno())
        checksum = file_checksum(tmp)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return checksum


def write_text_atomically(path, text: str, encoding: str = "utf-8") -> str:
    """write_atomically for a text file."""
    return write_atomically(path, lambda fp: fp.write(text.encode(encoding)))


def _write_json(path, data) -> str:
    return write_text_atomically(path, json.dumps(data, indent=2))


@contextmanager
def _reading(path):
    """
    Turns any sign of a broken file into StageFileDamaged, around parsing bytes
    already read with _read. Reading is outside it, so a missing file, one the
    user may not read, a folder in the file's place or a disk error is reported
    as itself, since redoing the stage would not help.
    """
    try:
        yield
    except StageFileDamaged:
        raise
    # the bytes are already in memory here, so an OSError comes from parsing them (numpy), not the disk
    except (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError, EOFError,
            zipfile.BadZipFile, zlib.error) as e:
        raise StageFileDamaged(path, f"{type(e).__name__}, {e}") from e


def _read(path) -> tuple[bytes, str]:
    """The file's bytes and their checksum, read once so both describe the same contents."""
    with open(path, "rb") as fp:
        data = fp.read()
    return data, hashlib.sha256(data).hexdigest()


# ---- where each stage's file lives, given the final output path ---------------

def stage_paths(out_path: str, camera_ids: list[str] | None = None) -> dict:
    """
    File per stage next to the output, named after it. For out3d.json:
        keypoints  out3d.keypoints.<camera_id>.npz   (one per camera)
        sync       out3d.sync.json
        pose       out3d.pose.npz                    (triangulated, before smoothing)
        quality    out3d.quality.json                (per-frame joint quality, quality.py)
        metrics    out3d.metrics.json                (quality numbers, metrics.py)
        log        out3d.log                         (everything printed, time-stamped)
    Calibration has its own path (--calibration), not derived from --out.
    """
    out = Path(out_path)
    stem = out.with_suffix("")
    paths = {
        "sync": Path(f"{stem}.sync.json"),
        "pose": Path(f"{stem}.pose.npz"),
        "quality": Path(f"{stem}.quality.json"),
        "metrics": Path(f"{stem}.metrics.json"),
        "log": Path(f"{stem}.log"),
    }
    if camera_ids is not None:
        paths["keypoints"] = {cid: Path(f"{stem}.keypoints.{cid}.npz") for cid in camera_ids}
    return paths


def video_fingerprint(video_path: str) -> dict:
    """Size and modification time of the video; enough to notice a changed or swapped file."""
    st = os.stat(video_path)
    return {"size": int(st.st_size), "mtime_ns": int(st.st_mtime_ns)}


def file_checksum(path) -> str:
    """SHA-256 of the file's bytes: the same for the same contents, whatever the file's time."""
    digest = hashlib.sha256()
    with open(path, "rb") as fp:
        for chunk in iter(lambda: fp.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fingerprint_matches(saved: dict, video_path: str) -> bool:
    try:
        return video_fingerprint(video_path) == {"size": int(saved["size"]), "mtime_ns": int(saved["mtime_ns"])}
    except (OSError, KeyError, TypeError, ValueError):
        return False


# ---- Keypoints2D -------------------------------------------------------------

def save_keypoints(kp: Keypoints2D, path: str, fingerprint: dict | None = None) -> str:
    """
    Every field of Keypoints2D in one compressed .npz. `fingerprint` (from
    video_fingerprint) is stored alongside so load_keypoints callers can check
    the video has not changed; it defaults to the fingerprint of kp.video_path
    when that file exists.
    """
    if fingerprint is None and os.path.exists(kp.video_path):
        fingerprint = video_fingerprint(kp.video_path)
    return write_atomically(path, lambda fp: np.savez_compressed(
        fp,
        camera_id=np.array(kp.camera_id),
        video_path=np.array(kp.video_path),
        width=np.array(int(kp.width)),
        height=np.array(int(kp.height)),
        fps=np.array(float(kp.fps)),
        timestamps=np.asarray(kp.timestamps, dtype=np.float64),
        points=np.asarray(kp.points, dtype=np.float32),
        confidence=np.asarray(kp.confidence, dtype=np.float32),
        fingerprint=np.array(json.dumps(fingerprint or {})),
    ))


def load_keypoints(path: str, with_fingerprint: bool = False, with_checksum: bool = False):
    """
    Keypoints2D back from save_keypoints; with_fingerprint=True also returns the
    stored fingerprint, with_checksum=True the file_checksum of the bytes read
    (in that order). StageFileDamaged if the file cannot be read.
    """
    raw, checksum = _read(path)        # a failed read is the disk's problem, not the file's: not "damaged"
    with _reading(path):
        data = np.load(_bytes_io.BytesIO(raw), allow_pickle=False)
        kp = Keypoints2D(
            camera_id=str(data["camera_id"].item()),
            video_path=str(data["video_path"].item()),
            width=int(data["width"].item()),
            height=int(data["height"].item()),
            fps=float(data["fps"].item()),
            timestamps=data["timestamps"].astype(np.float64),
            points=data["points"].astype(np.float64),
            confidence=data["confidence"].astype(np.float64),
        )
        fingerprint = json.loads(str(data["fingerprint"].item())) if "fingerprint" in data else {}
    extra = ((fingerprint,) if with_fingerprint else ()) + ((checksum,) if with_checksum else ())
    return (kp, *extra) if extra else kp


# ---- SyncResult ----------------------------------------------------------------

def save_sync(sync: SyncResult, path: str, video_fingerprints: dict | None = None,
              settings: dict | None = None, typed_by_hand: list | None = None) -> str:
    """
    JSON: the clap time per camera and the shared timeline. For --resume also
    `video_fingerprints` (camera id -> video_fingerprint of the video its time
    belongs to), `settings` ({"signal": "clap" or "chirp", "threshold": the
    clap threshold}) and `typed_by_hand` (the camera ids whose time came from
    --sync). Returns the file_checksum of what was written.
    """
    data = {
        "clap_time_s": {cid: float(t) for cid, t in sync.clap_time_s.items()},
        "common_timestamps": np.asarray(sync.common_timestamps, dtype=np.float64).tolist(),
    }
    if video_fingerprints is not None:
        data["video_fingerprints"] = video_fingerprints
    if settings is not None:
        data["settings"] = settings
    if typed_by_hand is not None:
        data["typed_by_hand"] = list(typed_by_hand)
    return _write_json(path, data)


def sync_checksum(sync: SyncResult) -> str:
    """
    SHA-256 of the clap times and the shared timeline only, the part of a sync
    file the 3D joints depend on (not the videos' fingerprints or the settings
    stored beside them), written as save_sync writes them.
    """
    data = {"clap_time_s": {str(cid): float(t) for cid, t in sorted(sync.clap_time_s.items())},
            "common_timestamps": np.asarray(sync.common_timestamps, dtype=np.float64).tolist()}
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode("utf-8")).hexdigest()


def load_sync(path: str, with_videos: bool = False, with_info: bool = False):
    """
    SyncResult back from save_sync. with_videos=True also returns the stored
    video fingerprints (None for a file saved before they were recorded);
    with_info=True returns instead a dict of video_fingerprints, settings and
    typed_by_hand (each None when absent) and the checksum of the bytes read.
    StageFileDamaged if the file cannot be read.
    """
    raw, checksum = _read(path)        # a failed read is the disk's problem, not the file's: not "damaged"
    with _reading(path):
        data = json.loads(raw.decode("utf-8"))
        sync = SyncResult(
            clap_time_s={str(cid): float(t) for cid, t in data["clap_time_s"].items()},
            common_timestamps=np.asarray(data["common_timestamps"], dtype=np.float64),
        )
        info = {"video_fingerprints": data.get("video_fingerprints"), "settings": data.get("settings"),
                "typed_by_hand": data.get("typed_by_hand"), "checksum": checksum}
        for key, kind in (("video_fingerprints", dict), ("settings", dict), ("typed_by_hand", list)):
            if info[key] is not None and not isinstance(info[key], kind):
                raise ValueError(f"{key} is not a {kind.__name__}")
        settings = info["settings"]
        if settings is not None:
            if settings.get("signal") not in ("clap", "chirp"):
                raise ValueError(f"settings.signal is {settings.get('signal')!r}, not clap or chirp")
            if isinstance(settings.get("threshold"), bool) or not isinstance(settings.get("threshold"), (int, float)):
                raise ValueError(f"settings.threshold is {settings.get('threshold')!r}, not a number")
        if info["typed_by_hand"] is not None and not all(isinstance(c, str) for c in info["typed_by_hand"]):
            raise ValueError("typed_by_hand holds something other than camera ids")
    if with_info:
        return sync, info
    return (sync, info["video_fingerprints"]) if with_videos else sync


# ---- CameraRig ---------------------------------------------------------------

def save_rig(rig: CameraRig, path: str) -> str:
    """JSON; K, R, t as nested lists. Reused by run_pipeline.py on the next run."""
    data = {
        "is_metric": rig.is_metric,
        "reprojection_error_px": rig.reprojection_error_px,
        "cameras": [{"camera_id": c.camera_id, "K": np.asarray(c.K).tolist(),
                     "R": np.asarray(c.R).tolist(), "t": np.asarray(c.t).tolist()} for c in rig.cameras],
    }
    return _write_json(path, data)


def load_rig(path: str, with_checksum: bool = False):
    """
    CameraRig back from save_rig; with_checksum=True also returns the
    file_checksum of the bytes read. StageFileDamaged if the file cannot be read.
    """
    raw, checksum = _read(path)        # a failed read is the disk's problem, not the file's: not "damaged"
    with _reading(path):
        data = json.loads(raw.decode("utf-8"))

        cameras = [Camera(camera_id=c["camera_id"], K=np.array(c["K"]), R=np.array(c["R"]), t=np.array(c["t"]))
                   for c in data["cameras"]]

        rig = CameraRig(cameras=cameras, reprojection_error_px=data.get("reprojection_error_px", {}),
                        is_metric=data.get("is_metric", False))
    return (rig, checksum) if with_checksum else rig


# ---- Pose3D ------------------------------------------------------------------

def save_pose3d(pose: Pose3D, path: str, inputs: dict | None = None) -> None:
    """
    Compressed .npz with the 3D joints, the per-joint camera count and fps, and each camera's
    error and use when the pose has them.
    `inputs` (name -> file_checksum of each file the joints were made from) is
    stored alongside so --resume reuses the joints only while those files are unchanged.
    """
    extra = {}
    if pose.view_error_px is not None and pose.view_used is not None:
        extra = {"view_error_px": np.asarray(pose.view_error_px, dtype=np.float32),
                 "view_used": np.asarray(pose.view_used, dtype=bool)}
    write_atomically(path, lambda fp: np.savez_compressed(
        fp,
        fps=np.array(float(pose.fps)),
        points=np.asarray(pose.points, dtype=np.float32),
        num_views=np.asarray(pose.num_views, dtype=np.int16),
        inputs=np.array(json.dumps(inputs or {})),
        **extra,
    ))


def load_pose3d(path: str, with_inputs: bool = False):
    """
    Pose3D back from save_pose3d; with_inputs=True also returns the stored
    input checksums ({} for a file saved before they were recorded).
    StageFileDamaged if the file cannot be read.
    """
    raw, _ = _read(path)
    with _reading(path):
        data = np.load(_bytes_io.BytesIO(raw), allow_pickle=False)
        pose = Pose3D(
            fps=float(data["fps"].item()),
            points=data["points"].astype(np.float64),
            num_views=data["num_views"].astype(np.int64),
            # files saved before these existed have neither
            view_error_px=data["view_error_px"].astype(np.float64) if "view_error_px" in data else None,
            view_used=data["view_used"].astype(bool) if "view_used" in data else None,
        )
        inputs = json.loads(str(data["inputs"].item())) if "inputs" in data else {}
    return (pose, inputs) if with_inputs else pose


def save_pose3d_json(pose: Pose3D, path: str, timestamps=None) -> None:
    """
    The 3D joints as JSON for the frontend:
    [{"t": seconds, "landmarks": {"NOSE": {"x":..,"y":..,"z":..} or null, ...}}, ...]
    Metres, Y up, floor at Y = 0 (see stage2_reconstruct/scale_floor.py). t is
    seconds from the clap. null means fewer than 2 cameras saw the joint.
    """
    frames = []
    for f, frame in enumerate(pose.points):
        landmarks = {}

        for name, p in zip(MEDIAPIPE_JOINTS, frame):
            landmarks[name] = None if np.isnan(p).any() else {
                "x": round(float(p[0]), 4), "y": round(float(p[1]), 4), "z": round(float(p[2]), 4)}

        t = timestamps[f] if timestamps is not None else f / pose.fps
        frames.append({"t": round(float(t), 4), "landmarks": landmarks})

    write_text_atomically(path, json.dumps(frames))
