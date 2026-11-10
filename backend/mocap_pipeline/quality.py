"""
Per-frame, per-joint quality for the website's take results view (SPEC.md), written as
out3d.quality.json next to out3d.json.

The measure is reprojection error: how far, in pixels, each joint's 3D point lands from where
each camera saw it. With real footage there is no true answer to compare against, so this says
how well the cameras agreed (the same measure metrics.py reports per take, after Zhang 2000 and
Triggs et al. 1999). It describes the triangulated point, before gap filling and smoothing; the
drawn skeleton is the smoothed one.

File layout (format 2), joint-major so a joint's row over time is one list:
    {"format": 2, "fps": 30.0, "frames": F,
     "thresholds_px": {"good": 3.0, "bad": 10.0},
     "joints": [MediaPipe names], "cameras": [camera ids],
     "rig_sources": {skeleton joint: [the MediaPipe joints it is made from]},
     "rebuilt": false, or true when the per-camera errors were rebuilt from an older pose.npz
                (view_errors), which makes the file approximate,
     "state": {joint: F characters, classed here from the exact error so rounding never moves a
               joint across a cut-off:
               g good (under thresholds good), s so-so (good to bad), b bad (over bad),
               r rejected: seen by 2+ cameras that disagreed by MAX_REPROJECTION_ERROR_PX or
                 more, so triangulation dropped it (its position is filled in or missing),
               f filled in by fill_gaps (no usable measurement), u untracked (no position)},
     "error_cpx": {joint: [mean error over the views tried, hundredths of a pixel, or null]},
     "per_camera_cpx": {camera: {joint: [that camera's error, hundredths of a pixel, or null]}},
     "used": {camera: {joint: F characters, 1 = counted in the joint's final position, 0 = seen
              but not counted (dropped by the outlier check, or the joint was rejected),
              - = no error (not seen confidently, or nothing triangulated)}}}
A rejected joint keeps its error, so the view can say how far the cameras disagreed rather than
only "no data".
"""
from __future__ import annotations

import json
import warnings
from pathlib import Path

import numpy as np

from . import config
from .joints import MEDIAPIPE_JOINTS, RIG_JOINT_SOURCES
from .schemas import CameraRig, Keypoints2D, Pose3D

FORMAT = 2

# The MediaPipe joints the skeleton (out3d.bvh) is built from, in MediaPipe order: what the
# results view needs, and what a server would send by default.
SKELETON_SOURCE_JOINTS = [j for j in MEDIAPIPE_JOINTS
                          if any(j in sources for sources in RIG_JOINT_SOURCES.values())]


def _hundredths(values: np.ndarray) -> list:
    """Pixels -> whole hundredths of a pixel; NaN -> None. For display only: classes use the exact value."""
    return [None if not np.isfinite(v) else int(round(float(v) * 100)) for v in values]


def build(raw: Pose3D, final: Pose3D, camera_ids: list[str], rebuilt: bool = False) -> dict:
    """
    The quality file's contents. `raw` is triangulate_sequence's output (or a saved one whose
    view arrays were rebuilt with view_errors, then `rebuilt` is True); `final` is the pose that
    was drawn, after fill_gaps and smoothing, which decides whether a position exists.
    """
    if raw.view_error_px is None or raw.view_used is None:
        raise ValueError("this pose has no per-camera errors; rebuild them with quality.view_errors")
    errors = np.asarray(raw.view_error_px, dtype=float)              # (C, F, J)
    used = np.asarray(raw.view_used, dtype=bool)
    n_frames = len(final.points)
    good, bad = config.QUALITY_GOOD_PX, config.QUALITY_BAD_PX

    tried = np.where(used, errors, np.nan)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)              # frames where no view was tried
        joint_error = np.nanmean(tried, axis=0)                       # (F, J), NaN there

    kept = np.asarray(raw.num_views) >= 2                             # triangulation kept the point
    rejected = (used.sum(axis=0) >= 2) & np.isfinite(joint_error) & ~kept
    present = np.isfinite(final.points).all(axis=2)
    counted = used & kept[None]

    def letter(f: int, j: int) -> str:
        if kept[f, j] and present[f, j]:
            e = joint_error[f, j]
            return "?" if not np.isfinite(e) else "g" if e < good else "s" if e <= bad else "b"
        if rejected[f, j]:
            return "r"
        return "f" if present[f, j] else "u"

    state = {name: "".join(letter(f, j) for f in range(n_frames)) for j, name in enumerate(MEDIAPIPE_JOINTS)}
    error_cpx = {name: _hundredths(joint_error[:, j]) for j, name in enumerate(MEDIAPIPE_JOINTS)}

    per_camera, used_text = {}, {}
    for c, cid in enumerate(camera_ids):
        per_camera[cid] = {name: _hundredths(errors[c, :, j]) for j, name in enumerate(MEDIAPIPE_JOINTS)}
        used_text[cid] = {
            name: "".join("1" if counted[c, f, j] else "0" if np.isfinite(errors[c, f, j]) else "-"
                          for f in range(n_frames))
            for j, name in enumerate(MEDIAPIPE_JOINTS)}

    return {
        "format": FORMAT,
        "fps": float(final.fps),
        "frames": int(n_frames),
        "thresholds_px": {"good": good, "bad": bad},
        "joints": list(MEDIAPIPE_JOINTS),
        "cameras": list(camera_ids),
        "rig_sources": {joint: list(sources) for joint, sources in RIG_JOINT_SOURCES.items()},
        "rebuilt": bool(rebuilt),
        "state": state,
        "error_cpx": error_cpx,
        "per_camera_cpx": per_camera,
        "used": used_text,
    }


def view_errors(points3d: np.ndarray, keypoints: list[Keypoints2D], rig: CameraRig):
    """
    (view_error_px, view_used) rebuilt from a saved pose, for a pose.npz written before
    triangulate_sequence kept them (run_pipeline --resume). An approximation: "used" is taken as
    "seen confidently and under MAX_REPROJECTION_ERROR_PX", which can differ slightly from the
    iterative outlier check, and joints the triangulation dropped have no 3D point to measure, so
    they get no error.
    """
    from .stage2_reconstruct.calibrate import rig_to_group

    cgroup = rig_to_group(rig)
    points = np.stack([kp.points for kp in keypoints]).astype(float)   # (C, F, J, 2)
    confidence = np.stack([kp.confidence for kp in keypoints])
    points[confidence < config.TRIANGULATION_MIN_CONFIDENCE] = np.nan
    n_cams, n_frames, n_joints, _ = points.shape
    p2ds = points.reshape(n_cams, -1, 2)
    p3ds = np.asarray(points3d, dtype=float).reshape(-1, 3)
    errors = np.linalg.norm(cgroup.reprojection_error(p3ds, p2ds), axis=2)
    with np.errstate(invalid="ignore"):
        used = np.isfinite(errors) & (errors <= config.MAX_REPROJECTION_ERROR_PX)
    return errors.reshape(n_cams, n_frames, n_joints), used.reshape(n_cams, n_frames, n_joints)


def write(path: str, raw: Pose3D, final: Pose3D, keypoints: list[Keypoints2D], rig: CameraRig) -> str | None:
    """
    Writes the quality file. Returns None when written, or the reason it was skipped. A quality
    problem must never cost the take its skeleton, so nothing here raises; a file left from an
    earlier run is removed, so it cannot be shown against the new skeleton.
    """
    target = Path(path)
    try:
        rebuilt = raw.view_error_px is None or raw.view_used is None
        if rebuilt:
            frames = {len(kp.points) for kp in keypoints}
            if frames != {len(raw.points)}:
                target.unlink(missing_ok=True)
                return (f"the saved 3D joints ({len(raw.points)} frames) do not match the 2D joints "
                        f"({', '.join(map(str, sorted(frames)))} frames), so per-camera errors could not be rebuilt")
            raw.view_error_px, raw.view_used = view_errors(raw.points, keypoints, rig)
        if len(raw.points) != len(final.points):
            target.unlink(missing_ok=True)
            return f"the raw and final poses have different frame counts ({len(raw.points)}, {len(final.points)})"
        data = build(raw, final, [kp.camera_id for kp in keypoints], rebuilt=rebuilt)
        with open(target, "w") as fp:
            json.dump(data, fp, separators=(",", ":"))
    except Exception as error:  # noqa: BLE001 - optional output, never fatal (see the docstring)
        try:
            target.unlink(missing_ok=True)
        except OSError:
            pass
        return f"the quality file could not be written ({type(error).__name__}: {error})"
    return None


def trim_joints(data: dict, joints: list[str]) -> dict:
    """The same file with only these joints, for sending less to the browser."""
    keep = [j for j in data["joints"] if j in set(joints)]
    return {
        **data,
        "joints": keep,
        "state": {j: data["state"][j] for j in keep},
        "error_cpx": {j: data["error_cpx"][j] for j in keep},
        "per_camera_cpx": {c: {j: rows[j] for j in keep} for c, rows in data["per_camera_cpx"].items()},
        "used": {c: {j: rows[j] for j in keep} for c, rows in data["used"].items()},
    }
