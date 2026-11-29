"""
Compare triangulation methods on a finished take, for decision D-004.

    python -m mocap_pipeline.compare_triangulation --out <run>/out3d.json --calibration <run>/calibration.json

NOT PART OF THE PIPELINE'S RUN: it reads the files a finished run left next to
its output (each phone's 2D joints, the clap times, the calibration), redoes
only the 3D step with two methods, and writes
<out>.triangulation_comparison.json. Nothing the run wrote is changed. The
desktop tester's "Compare triangulation methods" button runs it.

The methods (stage2_reconstruct/weighted_triangulation.py):
  A  today's method: every phone counted equally, the worst phone dropped
     while it is more than MAX_REPROJECTION_ERROR_PX off
  C  robust: phones that disagree with the others are played down (Huber
     reweighting) and every phone's error is measured in pixels (the depth
     correction), instead of the drop loop
A gives the same 3D points as triangulate.triangulate_sequence to well under
a micrometre (tests/test_weighted_triangulation.py). The report keeps A's
numbers computed exactly as the run computes them (run_numbers), as a check
that the comparison read the run it says it did; the scores below are
computed on what both methods have, so they can differ from the run's.

A real take has no ground truth, so the scores measure consistency, not
accuracy. Lower is better for all of them:
  held_out_px     hide one phone, triangulate from the others, project into
                  the hidden phone, and measure the pixel distance to what
                  its detector saw; averaged over every phone hidden in turn.
                  Counted only where both methods have a 3D point. The hidden
                  phone's own detection errors are in it too, the same for
                  both methods. With 3 phones, hiding one leaves two, and C
                  cannot tell which of two phones is the odd one out, so this
                  score tests only C's depth correction (the larger part of
                  C's gain in the synthetic experiment). No published
                  protocol found; our reasoning (D-004 plan revision, 14 Nov).
  jitter_mm       mean second difference of each joint before smoothing (as
                  metrics.jitter_mm), over the joint-frames where BOTH methods
                  have a value, so extra joints one method keeps cannot move it
  bone_spread_mm  mean over bones of each bone's length spread (np.std, as
                  metrics.bone_length_summary; Karashchuk et al. 2021 use the
                  same measure), after the run's gap filling, smoothing and
                  rig steps, but only over the frames where every joint the
                  rig uses was measured (or filled across a gap of at most
                  MAX_GAP_FILL_FRAMES) for BOTH methods. Frames where the rig
                  step drew a joint across a longer gap are left out: there
                  the bone changes length because of the fill, not the 3D
                  step (on a real take they were most of the all-frames
                  difference, 2026-11-16 scan finding F1)
  missing_percent joints with no 3D point before smoothing, counting only the
                  joints the detector finds, as metrics.pose_summary. Shown
                  for information, with no verdict: a joint one method keeps
                  and the other drops is not a sign of better 3D on its own.
                  The report gives how many joint-frames C adds and drops.
The scores after the first use all the phones, so they reflect the whole of
C, but only indirectly. The reprojection error into the phones used is also
written, but it is not a fair comparison: C accepts a few large errors to
keep many small ones, by design.

Ranges: for each score, C minus A with the middle 95% of a block bootstrap.
The take is cut into blocks of BLOCK_S seconds, blocks are drawn with
replacement RESAMPLES times, and the score is recomputed for both methods on
the same draw. Blocks rather than frames because neighbouring frames are not
independent; the block length is our choice, not taken from a source. On the
2026-11-16 real take (both detectors) the lag-1 correlation of the per-block
differences was -0.55 to +0.17 for 1 to 3 s blocks, so neighbouring seconds
were not alike and 1 s blocks were kept. The range describes how the
difference varies across this take's seconds, not across takes. A percentile
range from about 20 blocks is a little too narrow: on data with no real
difference a range excluded zero in about 7% of trials per score at 22
blocks (scan probe, 2026-11-16), not 5%. So a verdict also needs the size
the D-004 experiment set in advance ("helps" = at least 3% better):
  better / worse                    range wholly on one side of zero and the
                                    difference at least MIN_EFFECT_PERCENT
  slightly_better / slightly_worse  range on one side, difference smaller
  unclear                           range includes zero
Takes shorter than MIN_BLOCKS whole blocks get no range (range_reason "short"), and a score
missing in more than a tenth of the resamples gets none ("sparse").
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

import numpy as np

from . import config, io, metrics
from .joints import MEDIAPIPE_JOINTS, RIG_JOINT_SOURCES, RIG_JOINTS, RIG_PARENTS
from .run_pipeline import camera_ids_for
from .schemas import CameraRig, Keypoints2D
from .stage1_keypoints.backends import BACKENDS, joints_provided
from .stage2_reconstruct import smooth, sync
from .stage2_reconstruct.weighted_triangulation import ARMS, project, triangulate_sequence_weighted
from .stage3_rig import skeleton

SCHEMA = 2
METHODS = {
    "A": "Today's method",
    "C": "C: plays down a phone that disagrees",
}
SCORES = ("held_out_px", "jitter_mm", "bone_spread_mm", "missing_percent")
BLOCK_S = 1.0          # bootstrap block length, seconds
RESAMPLES = 1000
MIN_BLOCKS = 10        # 10 s at 1 s blocks; below this the percentile range is too unreliable
MIN_EFFECT_PERCENT = 3.0   # the D-004 experiment's pre-set "helps" bar
MIN_RESAMPLE_SHARE = 0.9   # a score must exist in this share of the resamples to get a range
SEED = 0


def comparison_path(out_path: str) -> Path:
    """<out>.triangulation_comparison.json next to the run's output, like io.stage_paths."""
    return Path(out_path).with_suffix("").with_name(Path(out_path).stem + ".triangulation_comparison.json")


# ---- reading the run --------------------------------------------------------------------------

def load_run(out_path: str, calibration_path: str) -> tuple[list[Keypoints2D], CameraRig, str]:
    """
    The finished run's 2D joints on the shared timeline (as stage 2a left them),
    its calibration and its detector. Raises SystemExit with a plain message
    when a file is missing or does not belong to this run.
    """
    calib = Path(calibration_path)
    if not calib.exists():
        raise SystemExit(f"No calibration at {calib}. Run the take first, then compare.")
    try:
        rig = io.load_rig(str(calib))
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise SystemExit(f"Could not read the calibration {calib}: {e}")
    ids = [c.camera_id for c in rig.cameras]
    if len(ids) < config.MIN_CAMERAS:
        raise SystemExit(f"{calib} has {len(ids)} camera(s); a comparison needs at least {config.MIN_CAMERAS}.")

    paths = io.stage_paths(out_path, ids)
    check_run_matches(paths["metrics"], ids, calib)
    keypoints, detectors = [], []
    for cid in ids:
        kp_path = paths["keypoints"][cid]
        if not kp_path.exists():
            raise SystemExit(
                f"No saved joints for camera {cid} ({kp_path.name} in {kp_path.parent}). "
                "Run the take to the end first (the comparison reuses its saved files)."
            )
        try:
            kp, fingerprint = io.load_keypoints(str(kp_path), with_fingerprint=True)
        except (OSError, ValueError, KeyError) as e:
            raise SystemExit(f"Could not read {kp_path.name}: {e}. Rerun the take without Resume.")
        kp.camera_id = cid
        keypoints.append(kp)
        detectors.append(fingerprint.get("detector", "mediapipe"))
    if len(set(detectors)) > 1:
        found = ", ".join(f"{c} {d}" for c, d in zip(ids, detectors))
        raise SystemExit(f"The saved joints come from different detectors ({found}). Rerun the take.")
    detector = detectors[0]
    if detector not in BACKENDS:
        raise SystemExit(f"The saved joints were made with an unknown detector {detector!r}.")

    sync_path = paths["sync"]
    if not sync_path.exists():
        raise SystemExit(f"No saved clap times ({sync_path.name} in {sync_path.parent}). Run the take to the end first.")
    try:
        saved = io.load_sync(str(sync_path))
        clap_times = [saved.clap_time_s[cid] for cid in ids]
    except KeyError:
        raise SystemExit(f"{sync_path.name} is for other cameras than {calib.name} (an older calibration "
                         "reused?). Rerun the take with Recalibrate ticked.")
    except (OSError, ValueError) as e:
        raise SystemExit(f"Could not read {sync_path.name}: {e}")
    try:
        # with the clap times given, synchronise does not open the videos
        _, synced = sync.synchronise([kp.video_path for kp in keypoints], keypoints, clap_times)
    except ValueError as e:
        raise SystemExit(f"Could not line up the saved joints: {e}")
    return synced, rig, detector


def check_run_matches(metrics_path: Path, ids: list[str], calib: Path) -> None:
    """
    The run's own record (out3d.metrics.json) must say it finished, and its
    videos must be the calibration's cameras in the same order: the pipeline
    reuses a calibration after checking only the camera count and then uses it
    by position, so a calibration from an earlier run with the videos in
    another order gives the run wrong 3D while this comparison, which matches
    cameras by name, would look healthy. No readable record: nothing to check
    against. Video paths are split on both / and \\, so a record written on
    Windows reads the same on Linux and macOS. A run killed from outside
    (the desktop's Cancel) writes no record, so an earlier run's "done" can
    remain; the desktop only offers the comparison after a run that finished.
    """
    if not metrics_path.exists():
        return
    try:
        record = json.loads(metrics_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    run = record.get("run") if isinstance(record, dict) else None
    if not isinstance(run, dict):
        return
    status = run.get("status")
    if status is not None and status != "done":
        raise SystemExit(f"The last run in this folder did not finish ({metrics_path.name} says {status!r}). "
                         "Run the take to the end first.")
    videos = run.get("videos")
    if not isinstance(videos, list) or not videos:
        return
    expected = camera_ids_for([re.split(r"[\\/]", str(v))[-1] for v in videos])
    if expected == ids:
        return
    if sorted(expected) == sorted(ids):
        raise SystemExit(f"{calib.name} lists the cameras in a different order ({', '.join(ids)}) from the run's "
                         f"videos ({', '.join(expected)}), so the run's own 3D used the wrong camera for each video. "
                         "Rerun the take with Recalibrate ticked.")
    raise SystemExit(f"{calib.name} is for other cameras ({', '.join(ids)}) than the run's videos "
                     f"({', '.join(expected)}). Rerun the take with Recalibrate ticked.")


# ---- per-frame values for each score -------------------------------------------------------------

def _sub_rig(rig: CameraRig, keep: list[int]) -> CameraRig:
    cams = [rig.cameras[i] for i in keep]
    errors = rig.reprojection_error_px or {}
    return CameraRig(cameras=cams, is_metric=rig.is_metric,
                     reprojection_error_px={c.camera_id: errors[c.camera_id] for c in cams if c.camera_id in errors})


def held_out_errors(keypoints: list[Keypoints2D], rig: CameraRig, options) -> tuple[np.ndarray, list[bool]]:
    """
    (n_cams, F, J) pixel distance between the left-out phone's detection and the
    point triangulated from the other phones, NaN where either is missing or the
    detection is under the confidence gate (as triangulation would ignore it).
    Also, per left-out phone, whether the robust step was skipped.
    """
    n = len(keypoints)
    F, J = keypoints[0].points.shape[:2]
    out = np.full((n, F, J), np.nan)
    skipped = []
    for k in range(n):
        keep = [i for i in range(n) if i != k]
        pose, result = triangulate_sequence_weighted([keypoints[i] for i in keep], _sub_rig(rig, keep), options)
        pix, depth = project(pose.points.reshape(-1, 3), [rig.cameras[k]])
        pix, depth = pix[0].reshape(F, J, 2), depth[0].reshape(F, J)
        det = keypoints[k].points
        conf = keypoints[k].confidence
        usable = np.isfinite(det).all(axis=2) & ~(conf < options.min_confidence)   # a NaN score is kept, as in triangulation
        usable &= np.isfinite(pix).all(axis=2) & (depth > 0)
        err = np.linalg.norm(pix - det, axis=2)
        out[k] = np.where(usable, err, np.nan)
        skipped.append(bool(result.robust_skipped) if options.robust != "none" else False)
    return out, skipped


_RIG_SOURCE_COLUMNS = sorted({MEDIAPIPE_JOINTS.index(j) for name in RIG_JOINTS for j in RIG_JOINT_SOURCES[name]})


def method_values(keypoints: list[Keypoints2D], rig: CameraRig, options, counted: list[int], smoother: str) -> dict:
    """Per-frame arrays for the all-phones scores, and the summary numbers the run would report."""
    pose, result = triangulate_sequence_weighted(keypoints, rig, options)
    pts = pose.points
    F = len(pts)
    jitter = np.full(pts.shape[:2], np.nan)                 # indexed by the middle frame
    if F >= 3:
        d2 = pts[2:] - 2 * pts[1:-1] + pts[:-2]
        jitter[1:-1] = np.linalg.norm(d2, axis=2) * 1000.0
    missing = np.isnan(pts).any(axis=2)[:, counted].astype(float)
    filled = smooth.fill_gaps(pose)
    # frames where every joint the rig uses is measured or filled across a short gap, before the rig
    # step draws the rest across longer gaps (skeleton.rig_joint_positions)
    measured = np.isfinite(filled.points[:, _RIG_SOURCE_COLUMNS]).all(axis=(1, 2))
    smoothed = smooth.smooth(filled, smoother)
    rig_positions = skeleton.rig_joint_positions(smoothed)
    index = {name: i for i, name in enumerate(RIG_JOINTS)}
    bones = [(name, parent) for name, parent in RIG_PARENTS.items() if parent is not None]
    lengths = np.stack([np.linalg.norm(rig_positions[:, index[b]] - rig_positions[:, index[p]], axis=1)
                        for b, p in bones], axis=1) * 1000.0       # (F, bones), mm
    reprojection = result.mean_error_px.reshape(F, -1)
    return {
        "pose": pose,
        "result": result,
        "jitter": jitter,
        "missing": missing,
        "bone_lengths": lengths,
        "measured": measured,
        "reprojection": reprojection,
    }


# ---- block sums, so a resample is a weighted sum ----------------------------------------------------

def _blocks(n_frames: int, block: int) -> np.ndarray:
    """Block number of every frame; the last block may be shorter."""
    return np.arange(n_frames) // max(1, block)


def _mean_sums(values: np.ndarray, block_of: np.ndarray, n_blocks: int) -> tuple[np.ndarray, np.ndarray]:
    """Per block: sum and count of the finite values (values is (F, ...))."""
    flat = values.reshape(len(values), -1)
    ok = np.isfinite(flat)
    s = np.zeros(n_blocks)
    c = np.zeros(n_blocks)
    np.add.at(s, block_of, np.where(ok, flat, 0.0).sum(axis=1))
    np.add.at(c, block_of, ok.sum(axis=1))
    return s, c


def _mean_from(sums: tuple[np.ndarray, np.ndarray], weights: np.ndarray) -> np.ndarray:
    """Mean for each row of weights (resamples x blocks, how often each block was drawn)."""
    s, c = sums
    total_c = weights @ c
    with np.errstate(invalid="ignore", divide="ignore"):
        return np.where(total_c > 0, (weights @ s) / total_c, np.nan)


def _spread_sums(lengths: np.ndarray, block_of: np.ndarray, n_blocks: int) -> tuple[np.ndarray, ...]:
    """Per block and bone: count, sum and sum of squares of the finite lengths."""
    ok = np.isfinite(lengths)
    x = np.where(ok, lengths, 0.0)
    nb = lengths.shape[1]
    n = np.zeros((n_blocks, nb))
    s = np.zeros((n_blocks, nb))
    q = np.zeros((n_blocks, nb))
    np.add.at(n, block_of, ok)
    np.add.at(s, block_of, x)
    np.add.at(q, block_of, x * x)
    return n, s, q


def _spread_from(sums: tuple[np.ndarray, ...], weights: np.ndarray) -> np.ndarray:
    """Mean over bones of each bone's population standard deviation (np.std), for each row of weights."""
    n, s, q = (weights @ a for a in sums)
    with np.errstate(invalid="ignore", divide="ignore"):
        mean = s / n
        var = np.maximum(q / n - mean * mean, 0.0)
        std = np.where(n > 0, np.sqrt(var), np.nan)
    has = np.isfinite(std)
    count = has.sum(axis=1)
    return np.where(count > 0, np.where(has, std, 0.0).sum(axis=1) / np.maximum(count, 1), np.nan)


def _bootstrap_weights(n_blocks: int, resamples: int, seed: int) -> np.ndarray:
    """(resamples, n_blocks): how many times each block was drawn in each resample."""
    rng = np.random.default_rng(seed)
    draws = rng.integers(0, n_blocks, size=(resamples, n_blocks))
    w = np.zeros((resamples, n_blocks))
    np.add.at(w, (np.repeat(np.arange(resamples), n_blocks), draws.ravel()), 1.0)
    return w


def _empty_score() -> dict:
    return {"A": None, "C": None, "difference": None, "percent": None,
            "low": None, "high": None, "verdict": None, "range_reason": None}


def _verdict(low: float, high: float, percent: float | None, min_percent: float) -> str:
    """
    The rule in the module docstring: a side of zero, then the size. The side
    comes from the resamples and the size from the whole take; if the two
    disagree in sign (possible for the bone spread, which is not a plain
    mean), the answer is "unclear".
    """
    if high < 0 and (percent is None or percent < 0):
        return "better" if percent is not None and percent <= -min_percent else "slightly_better"
    if low > 0 and (percent is None or percent > 0):
        return "worse" if percent is not None and percent >= min_percent else "slightly_worse"
    return "unclear"


def _difference(stat_a, stat_c, full: np.ndarray, boot: np.ndarray | None,
                min_percent: float = MIN_EFFECT_PERCENT) -> dict:
    """C minus A at the full take, with the middle 95% of the resamples and a verdict."""
    a = float(stat_a(full)[0])
    c = float(stat_c(full)[0])
    out = _empty_score()
    out.update({"A": _num(a), "C": _num(c), "difference": _num(c - a),
                "percent": _num((c - a) / a * 100.0) if np.isfinite(a) and a != 0 else None})
    if not (np.isfinite(a) and np.isfinite(c)):
        return out
    if boot is None:
        out["range_reason"] = "short"
        return out
    diffs = stat_c(boot) - stat_a(boot)
    diffs = diffs[np.isfinite(diffs)]
    if len(diffs) < len(boot) * MIN_RESAMPLE_SHARE:
        out["range_reason"] = "sparse"
        return out
    low, high = (float(v) for v in np.percentile(diffs, [2.5, 97.5]))
    out["low"], out["high"] = low, high
    out["verdict"] = _verdict(low, high, out["percent"], min_percent)
    return out


def _num(v) -> float | None:
    return float(v) if v is not None and np.isfinite(v) else None


# ---- the comparison ------------------------------------------------------------------------------

def compare(out_path: str, calibration_path: str, smoother: str = config.SMOOTHER,
            resamples: int = RESAMPLES, seed: int = SEED) -> dict:
    """Runs A and C on the finished run's files and returns the report (see the module docstring)."""
    if smoother not in smooth.SMOOTHERS:
        raise SystemExit(f"smoother must be one of {smooth.SMOOTHERS}, got {smoother!r}")
    keypoints, rig, detector = load_run(out_path, calibration_path)
    ids = [c.camera_id for c in rig.cameras]
    n = len(ids)
    F = len(keypoints[0].timestamps)
    if F < 3:
        raise SystemExit(f"The take has {F} frame(s) on the shared timeline; too short to compare.")
    names = joints_provided(detector)
    counted = [MEDIAPIPE_JOINTS.index(j) for j in names]
    print(f"Comparing today's method with C on {n} phones, {F} frames ({detector} joints)", flush=True)

    values = {}
    for m in METHODS:
        print(f"Triangulating with {METHODS[m]}", flush=True)
        values[m] = method_values(keypoints, rig, ARMS[m], counted, smoother)

    held = {}
    skipped = {}
    if n >= 3:
        for m in METHODS:
            print(f"Leaving one phone out at a time ({METHODS[m]})", flush=True)
            held[m], skipped[m] = held_out_errors(keypoints, rig, ARMS[m])
        both = np.isfinite(held["A"]) & np.isfinite(held["C"])
        for m in METHODS:
            held[m] = np.where(both, held[m], np.nan)

    block = max(1, int(round(BLOCK_S * config.TARGET_FPS)))
    block_of = _blocks(F, block)
    n_blocks = int(block_of[-1]) + 1
    full = np.ones((1, n_blocks))
    # a range needs MIN_BLOCKS whole blocks (a short last block does not count towards it)
    boot = _bootstrap_weights(n_blocks, resamples, seed) if F >= MIN_BLOCKS * block else None

    def mean_stat(arr, scale=1.0):
        sums = _mean_sums(arr, block_of, n_blocks)
        return lambda w: _mean_from(sums, w) * scale

    def spread_stat(lengths):
        sums = _spread_sums(lengths, block_of, n_blocks)
        return lambda w: _spread_from(sums, w)

    ja, jc = values["A"]["jitter"], values["C"]["jitter"]
    common = np.isfinite(ja) & np.isfinite(jc)
    both_measured = values["A"]["measured"] & values["C"]["measured"]
    bone = {m: np.where(both_measured[:, None], values[m]["bone_lengths"], np.nan) for m in METHODS}
    scores = {
        "jitter_mm": _difference(mean_stat(np.where(common, ja, np.nan)), mean_stat(np.where(common, jc, np.nan)),
                                 full, boot),
        "bone_spread_mm": _difference(spread_stat(bone["A"]), spread_stat(bone["C"]), full, boot),
    }
    scores["jitter_mm"]["points"] = int(common.sum())
    scores["bone_spread_mm"]["frames"] = int(both_measured.sum())
    ma, mc = values["A"]["missing"], values["C"]["missing"]
    missing = _empty_score()
    missing.update({"A": _num(ma.mean() * 100.0), "C": _num(mc.mean() * 100.0),
                    "difference": _num((mc.mean() - ma.mean()) * 100.0),
                    "percent": _num((mc.mean() - ma.mean()) / ma.mean() * 100.0) if ma.mean() > 0 else None,
                    "info_only": True,
                    "c_adds": int(((ma == 1) & (mc == 0)).sum()), "c_drops": int(((ma == 0) & (mc == 1)).sum())})
    scores["missing_percent"] = missing
    # A exactly as the run computes it, so a reader can check the comparison read this run
    a_all = values["A"]["bone_lengths"]
    run_numbers = {
        "jitter_mm": metrics.jitter_mm(values["A"]["pose"].points),
        "bone_spread_mm": _num(float(np.mean([np.std(b[np.isfinite(b)]) for b in a_all.T if np.isfinite(b).any()]))),
        "missing_percent": _num(ma.mean() * 100.0),
    }
    held_out = {"available": n >= 3, "reason": None, "per_camera": {}, "points": 0, "robust_ran": False}
    if n >= 3:
        # (n, F, J) -> (F, n*J) so the block sums run over frames
        stat = {m: mean_stat(np.moveaxis(held[m], 0, 1)) for m in METHODS}
        scores["held_out_px"] = _difference(stat["A"], stat["C"], full, boot)
        held_out["points"] = int(np.isfinite(held["A"]).sum())
        scores["held_out_px"]["points"] = held_out["points"]
        held_out["robust_ran"] = not all(skipped["C"])
        for k, cid in enumerate(ids):
            held_out["per_camera"][cid] = {
                "A": _num(np.nanmean(held["A"][k])) if np.isfinite(held["A"][k]).any() else None,
                "C": _num(np.nanmean(held["C"][k])) if np.isfinite(held["C"][k]).any() else None,
                "points": int(np.isfinite(held["A"][k]).sum()),
            }
        if held_out["points"] == 0:
            held_out["reason"] = "no joint was seen by the left-out phone and triangulated from the others"
    else:
        held_out["reason"] = (f"needs 3 or more phones; with {n}, hiding one leaves one, "
                              "and a 3D point needs two")
        scores["held_out_px"] = _empty_score()

    def summary(m):
        r = values[m]["result"]
        rep = values[m]["reprojection"]
        return {
            "label": METHODS[m],
            "reprojection_px": _num(np.nanmean(rep)) if np.isfinite(rep).any() else None,
            "robust_skipped": bool(r.robust_skipped),
            "noise_px": dict(zip(ids, [None if v is None else float(v) for v in r.noise_scale_px])) or None,
        }

    notes = []
    if n == 3:
        notes.append("With 3 phones, hiding one leaves two, and C cannot tell which of two phones is the "
                     "odd one out: the hide-one-phone score tests only C's depth (distance) correction. The "
                     "other scores use all 3 phones and so reflect all of C.")
    if n == 2:
        notes.append("With 2 phones C cannot play down a phone that disagrees; only its depth correction runs.")
    if values["C"]["result"].robust_skipped and n > 2:
        notes.append("C found too few joints seen by 3 or more phones to estimate each phone's noise, "
                     "so its reweighting did not run on this take.")
    if boot is None:
        notes.append(f"The take is shorter than {MIN_BLOCKS * BLOCK_S:g} s, so no ranges are given.")
    frames_used = scores["bone_spread_mm"]["frames"]
    if frames_used < F:
        notes.append(f"Bone length wobble uses the {frames_used} of {F} frames where every joint was measured (or filled "
                     "across a short gap) by "
                     "both methods; on the others a joint is drawn across a gap, which changes bone lengths by itself.")
    notes.append("One take is not enough to decide D-004: compare several takes, with each detector.")

    return {
        "schema": SCHEMA,
        "created": datetime.now().astimezone().isoformat(timespec="seconds"),
        "out": str(out_path),
        "calibration": str(calibration_path),
        "detector": detector,
        "smoother": smoother,
        "cameras": ids,
        "frames": F,
        "fps": config.TARGET_FPS,
        "block_frames": block,
        "resamples": resamples if boot is not None else 0,
        "min_effect_percent": MIN_EFFECT_PERCENT,
        "run_numbers": run_numbers,
        "methods": {m: summary(m) for m in METHODS},
        "scores": {k: scores[k] for k in SCORES},
        "held_out": held_out,
        "notes": notes,
    }


def _fmt(v, digits=2) -> str:
    return "-" if v is None else f"{v:.{digits}f}"


_WORDS = {"better": "C better", "worse": "C worse", "slightly_better": "C slightly better (under the bar)",
          "slightly_worse": "C slightly worse (under the bar)", "unclear": "no clear difference", None: ""}


def print_table(report: dict) -> None:
    labels = {"held_out_px": "Hide one phone (px)", "jitter_mm": "Jitter before smoothing (mm/frame^2)",
              "bone_spread_mm": "Bone length spread (mm)", "missing_percent": "Joints missing (%)"}
    print(f"{'Score':40s} {'today':>9s} {'C':>9s} {'C - today':>10s}  range")
    for key in SCORES:
        s = report["scores"][key]
        rng = f"{_fmt(s['low'])} to {_fmt(s['high'])}" if s["low"] is not None else "-"
        word = (f"information only: C adds {s['c_adds']}, drops {s['c_drops']} joint-frames" if s.get("info_only")
                else _WORDS[s["verdict"]])
        print(f"{labels[key]:40s} {_fmt(s['A']):>9s} {_fmt(s['C']):>9s} {_fmt(s['difference']):>10s}  {rng}  {word}")
    for note in report["notes"]:
        print(f"Note: {note}")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="Compare today's triangulation with C (D-004) on a finished take's saved files.")
    parser.add_argument("--out", required=True, help="The run's out3d.json (its stage files sit next to it).")
    parser.add_argument("--calibration", required=True, help="The run's calibration.json.")
    parser.add_argument("--smoother", choices=list(smooth.SMOOTHERS), default=config.SMOOTHER,
                        help=f"The smoother the run used, for the bone-length score (default {config.SMOOTHER}).")
    args = parser.parse_args(argv)
    report = compare(args.out, args.calibration, args.smoother)
    path = comparison_path(args.out)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(report, indent=2), encoding="utf-8")
    tmp.replace(path)
    print_table(report)
    print(f"Saved triangulation comparison to {path}", flush=True)


if __name__ == "__main__":
    main(sys.argv[1:])
