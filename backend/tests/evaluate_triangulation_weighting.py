"""
D-004 experiment: does weighting each phone's view by detector confidence,
robust reweighting, both or neither lower the 3D joint error? Run on the
synthetic scene, where the true joints are known, with fake detector scores
that behave like MediaPipe's and RTMPose's.

    cd backend
    python -m tests.evaluate_triangulation_weighting --quick     # about a minute, a smoke test
    python -m tests.evaluate_triangulation_weighting             # the full experiment
    heavy-run python -m tests.evaluate_triangulation_weighting   # on claude-dev (memory gate)

Writes backend/output/d004/<run>.json (every number measured) and
<run>.md (the tables and the verdicts); backend/output is ignored by git.

The plan, written before any run, is in Gianni's work folder
(2026-11-08-triangulation-weighting-experiment-plan.md, revised
2026-11-14). In short:

Versions (stage2_reconstruct/weighted_triangulation.py): A today (plain
DLT, drop the worst view over 15 px), B confidence-weighted, C robust
(Huber IRLS with the depth correction), D weighted and robust. A 2 by 2
design: A-B is weighting alone, A-C robust handling alone, and the
interaction (D - C) - (B - A) says whether they add up.

Score models (tests/synthetic_scene.py Noise): S0 today's (uniform scores,
even noise: the control), S1 MediaPipe-like (follows occlusion only), S2
RTMPose-like (follows the pixel spread, link 0.7), S3 the RTMPose-like
link swept from 0 to 1.

Part I triangulates on the true cameras, so any error is the
triangulation's. Part II calibrates from the performer first (seeded, once
per scene, shared by every version), then runs both of stage 2's
triangulation calls as run_pipeline does. "Calibration adds" is part II's
aligned error minus part I's for the same version and scene.

Comparisons are paired: every version sees exactly the same data, the error
is measured on the joints every version kept (the fair set), and the
per-seed differences from A are resampled over seeds (paired bootstrap,
1000 resamples; Koehn 2004).

The fair-set error is also split by joint class: clean joints, joints
where some view that reaches triangulation (has a point and passes the
shared gate) carries an outlier, and joints where one carries a left/right
swap (a joint with both counts in both). These are 1 to 3% of joints but
can decide the mean, and the 95th percentile cannot see them; the report
adds a 99th percentile too.

Decision rule (fixed before the run), per score model, on L3 at the
realistic level, true cameras:
  helps      MPJPE at least 3% below A's, the 95% range excludes zero, and
             no more than 0.5 percentage points more joints missing
  safe       in every layout and noise level, the 90% range of the change
             stays below +1% (Lakens 2017: not finding harm is not evidence
             of no harm)
  confirmed  part II shows a gain in the same direction
If the 95% range is wider than +-3%, the seeds cannot resolve the bar and
the report says so before any verdict is read.

C and D set their robust cut-off from an estimate of each phone's noise,
which reads high when a joint's views have uneven noise (S1, S2; see
weighted_triangulation.py). The report prints each phone's estimate next
to its true noise from the scene, and on the L3 cells reruns C and D with
the true noise to show whether the estimate changes the "helps" test.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import subprocess
import time
import warnings
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, replace
from multiprocessing import get_context
from pathlib import Path

import numpy as np

from mocap_pipeline import config
from mocap_pipeline.joints import JOINT_INDEX, MEDIAPIPE_JOINTS
from mocap_pipeline.run_pipeline import OUTPUT_DIR
from mocap_pipeline.stage2_reconstruct import weighted_triangulation as wt
from tests.synthetic_scene import (PERFORMER_HEIGHT_M, Noise, Routine, Scene, aligned_mpjpe, camera_centre,
                                   joint_errors, observe, rigid_align)

MAIN_ARMS = ["A", "B", "C", "D"]
SHORT = Routine(stand_s=2.0, walk_s=6.0, perform_s=3.0)

LAYOUTS = {
    "L2": dict(angles_deg=(-35.0, 35.0), distance_m=4.0),
    "L3": dict(angles_deg=(0.0, -60.0, 60.0), distance_m=4.0),
    "L4": dict(angles_deg=(-20.0, -65.0, 20.0, 65.0), distance_m=4.0),
    "L3u": dict(angles_deg=(0.0, -60.0, 60.0), distance_m=(2.5, 4.0, 5.5)),
}
LEVELS = {
    "realistic": dict(pixel_sigma=1.5, outlier=0.005, swap=0.005, dropout=0.02),
    "stressed": dict(pixel_sigma=3.0, outlier=0.03, swap=0.01, dropout=0.02),
}
UNEVEN = dict(spread_lognormal_sigma=0.5, occlusion_gain=2.0)
S3_LINKS = [0.0, 0.25, 0.5, 0.75, 1.0]

JOINT_GROUPS = {
    "torso": ["LEFT_SHOULDER", "RIGHT_SHOULDER", "LEFT_HIP", "RIGHT_HIP"],
    "arms": [f"{s}_{j}" for s in ("LEFT", "RIGHT") for j in ("ELBOW", "WRIST", "PINKY", "INDEX", "THUMB")],
    "legs": [f"{s}_{j}" for s in ("LEFT", "RIGHT") for j in ("KNEE", "ANKLE", "HEEL", "FOOT_INDEX")],
}
JOINT_GROUPS["head"] = [n for n in MEDIAPIPE_JOINTS if not any(n in g for g in JOINT_GROUPS.values())]
JOINT_CLASSES = ("clean", "outlier", "swap")
# settings checks that need the scene's truth, so the runner builds them per scene (L3 cells only)
TRUE_CUTOFF = {"C": "C, true-noise cut-off", "D": "D, true-noise cut-off"}

# the decision rule, fixed before the run (plan section 6, revised 2026-11-14)
HELPS_PCT = -3.0
SAFE_PCT = 1.0
MISSING_PP = 0.5
BOOTSTRAP = 1000


def noise_for(model: str, level: str, link: float | None = None) -> Noise:
    """The Noise of one score model at one level."""
    base = LEVELS[level]
    if model == "S0":
        return Noise(**base)
    if model == "S1":
        return Noise(**base, **UNEVEN, score_model="occlusion")
    if model == "S2":
        return Noise(**base, **UNEVEN, score_model="spread", score_link=0.7, outlier_low_score=0.5)
    if model == "S3":
        return Noise(**base, **UNEVEN, score_model="spread", score_link=link, outlier_low_score=0.5)
    raise ValueError(model)


def make_scene(task: dict) -> Scene:
    routine = SHORT if task["quick"] else Routine()
    return Scene(routine=routine, noise=noise_for(task["model"], task["level"], task.get("link")),
                 seed=task["seed"], **LAYOUTS[task["layout"]])


def observe_scene(scene: Scene):
    """(n_cams, N, 2) points, (n_cams, N) confidence and labels, exactly as synced_keypoints draws them."""
    pts3 = scene.truth()
    pts, conf, labels = [], [], []
    for i, cam in enumerate(scene.rig().cameras):
        lab = {}
        p, c = observe(pts3, cam, scene.width, scene.height, scene.noise, scene._rng(i),
                       extra_rng=scene._extra_rng(i), labels=lab)
        pts.append(p.reshape(-1, 2)); conf.append(c.reshape(-1))
        labels.append({k: np.asarray(v).reshape(-1) for k, v in lab.items()})
    stacked = {k: np.stack([lab[k] for lab in labels]) for k in labels[0]}
    return np.stack(pts), np.stack(conf), stacked


def true_noise_px(points: np.ndarray, confidence: np.ndarray, scene: Scene) -> list:
    """
    Each phone's true pixel noise per axis: MAD / 0.6745 of (observed pixel
    minus the exact projection of the true joint), x and y pooled, on the
    views the noise estimate reads (a point, not below the shared gate, on a
    joint seen by 3 or more phones). None where a phone has fewer than
    wt.MIN_NOISE_SAMPLES such values.
    """
    cams = scene.rig().cameras
    exact, _ = wt.project(scene.truth().reshape(-1, 3), cams)
    used = np.isfinite(points[..., 0]) & ~(confidence < config.TRIANGULATION_MIN_CONFIDENCE)
    three = used.sum(axis=0) >= 3
    out = []
    for i in range(len(cams)):
        e = (points[i] - exact[i])[used[i] & three].ravel()
        e = e[np.isfinite(e)]
        out.append(float(np.median(np.abs(e - np.median(e))) / wt.MAD_TO_SIGMA) if e.size >= wt.MIN_NOISE_SAMPLES else None)
    return out


# ---- measuring ---------------------------------------------------------------------

def fair_set(errors: dict) -> np.ndarray:
    """Joints (bool, same shape) every version kept."""
    return np.logical_and.reduce([np.isfinite(e) for e in errors.values()])


def joint_classes(points: np.ndarray, confidence: np.ndarray, labels: dict,
                  min_confidence: float = config.TRIANGULATION_MIN_CONFIDENCE) -> dict:
    """
    Joint classes, each (N,) bool, from views (n_cams, N) that reach
    triangulation (a point, and not below the shared gate): "outlier" if any
    such view is an outlier, "swap" if any is a swap (a joint can be both),
    "clean" if neither. The same for every version.
    """
    reaches = np.isfinite(points[..., 0]) & ~(confidence < min_confidence)
    outlier = (labels["outlier"] & reaches).any(axis=0)
    swap = (labels["swap"] & reaches).any(axis=0)
    return {"clean": ~outlier & ~swap, "outlier": outlier, "swap": swap}


def error_summary(err: np.ndarray, mask: np.ndarray, classes: dict | None = None) -> dict:
    """
    MPJPE (mean), median, 95th and 99th percentile in mm over mask, plus MPJPE
    per joint group and, given classes (name -> bool like err), MPJPE and the
    joint count per class. err (F, J) metres.
    """
    e = err[mask] * 1000
    out = {"mpjpe_mm": float(e.mean()) if e.size else None,
           "median_mm": float(np.median(e)) if e.size else None,
           "p95_mm": float(np.quantile(e, 0.95)) if e.size else None,
           "p99_mm": float(np.quantile(e, 0.99)) if e.size else None}
    if classes is not None:
        out["classes"] = {}
        for name, cls in classes.items():
            sub = err[mask & cls] * 1000
            out["classes"][name] = {"mpjpe_mm": float(sub.mean()) if sub.size else None, "n": int(sub.size)}
    if err.shape[-1] != len(MEDIAPIPE_JOINTS):
        return out                   # not a whole skeleton: no per-group breakdown
    for g, names in JOINT_GROUPS.items():
        cols = [JOINT_INDEX[n] for n in names]
        sub = (err[:, cols] * 1000)[mask[:, cols]]
        out[f"{g}_mm"] = float(sub.mean()) if sub.size else None
    return out


def diagnostics(result: wt.Result, labels: dict) -> dict:
    """
    Gate share, drops and noise estimate, and per view class (outlier, swap,
    clean): the median weight of the views still used, and for outliers and
    swaps the share of those that passed the gate which were dropped.
    """
    has_point = labels["visible"] & ~labels["dropout"]
    passed = has_point & ~result.gated
    out = {
        "gated_pct": float(result.gated.sum() / max(1, has_point.sum()) * 100),
        "views_dropped": int(result.views_dropped),
        "mean_reprojection_px": float(np.nanmean(result.mean_error_px[~result.failed]))
        if (~result.failed).any() else None,
        "noise_scale_px": result.noise_scale_px,
        "threshold_px": result.threshold_px,
        "robust_skipped": bool(result.robust_skipped),
    }
    for name in ("outlier", "swap"):
        m = labels[name] & result.used
        reached = labels[name] & passed
        out[f"{name}_views_used"] = int(m.sum())
        out[f"{name}_dropped_pct"] = float((reached & ~result.used).sum() / reached.sum() * 100) if reached.any() else None
        out[f"{name}_weight_median"] = float(np.median(result.robust_weight[m] * result.base_weight[m])) if m.any() else None
    clean = result.used & ~labels["outlier"] & ~labels["swap"]
    out["clean_weight_median"] = float(np.median(result.robust_weight[clean] * result.base_weight[clean])) if clean.any() else None
    return out


def run_part1(task: dict) -> dict:
    """Every version on the true cameras of one scene."""
    warnings.filterwarnings("ignore")
    scene = make_scene(task)
    pts, conf, labels = observe_scene(scene)
    truth = scene.truth()
    shape = truth.shape[:2]
    arms = dict((a, wt.ARMS[a]) for a in MAIN_ARMS)
    true_noise = true_noise_px(pts, conf, scene)
    if task["side_checks"]:
        arms.update(wt.SIDE_CHECKS)
        if all(s is not None for s in true_noise):
            arms.update({TRUE_CUTOFF[a]: replace(wt.ARMS[a], noise_px=tuple(true_noise)) for a in TRUE_CUTOFF})
    errors, results = {}, {}
    for name, opts in arms.items():
        r = wt.triangulate_points(pts, conf, scene.rig().cameras, opts)
        results[name] = r
        errors[name] = joint_errors(r.points3d.reshape(*shape, 3), truth)
    fair = fair_set({a: errors[a] for a in MAIN_ARMS})
    classes = {k: v.reshape(shape) for k, v in joint_classes(pts, conf, labels).items()}
    out = {"task": task, "fair_pct": float(fair.mean() * 100), "true_noise_px": true_noise,
           "class_pct": {k: float((v & fair).sum() / max(1, fair.sum()) * 100) for k, v in classes.items()},
           "arms": {}}
    for name in arms:
        e = errors[name]
        rec = {"missing_pct": float(np.isnan(e).mean() * 100),
               "own": error_summary(e, np.isfinite(e)),
               "diag": diagnostics(results[name], labels)}
        al, _, _ = aligned_mpjpe(results[name].points3d.reshape(*shape, 3), truth)
        rec["own"]["aligned_mpjpe_mm"] = al * 1000
        if name in MAIN_ARMS:
            rec["fair"] = error_summary(e, fair, classes)
        else:
            pair = np.isfinite(e) & np.isfinite(errors["A"])
            rec["pair_vs_A"] = {"mpjpe_mm": float(e[pair].mean() * 1000), "A_mpjpe_mm": float(errors["A"][pair].mean() * 1000)}
            if name in TRUE_CUTOFF.values():
                # on the joints every main version kept, as the main versions' changes are
                f = fair & np.isfinite(e)
                rec["fair_vs_A"] = {"mpjpe_mm": float(e[f].mean() * 1000), "A_mpjpe_mm": float(errors["A"][f].mean() * 1000)}
        out["arms"][name] = rec
    return out


def _aligned_centre_error_cm(est: np.ndarray, true: np.ndarray) -> float:
    R, t = rigid_align(est, true)
    return float(np.linalg.norm(est @ R.T + t - true, axis=1).mean() * 100)


def _seed_calibration(seed: int) -> None:
    """As tests/test_synthetic_pipeline.py: import jax first (it draws from np.random), then seed."""
    try:
        import jax  # noqa: F401
    except ImportError:
        pass
    np.random.seed(seed)


def run_part2(task: dict) -> dict:
    """Calibrate once from the performer, then every version through stage 2's two triangulation calls."""
    warnings.filterwarnings("ignore")
    from mocap_pipeline.stage2_reconstruct import calibrate, scale_floor, smooth

    scene = make_scene(task)
    kps = scene.synced_keypoints()
    _seed_calibration(task["seed"])
    t0 = time.time()
    try:
        rig0 = calibrate.calibrate_rig(kps)
    except Exception as exc:          # a failed calibration is a result, not a crash
        return {"task": task, "calibration_failed": f"{type(exc).__name__}: {exc}"}
    out = {"task": task, "calib_s": time.time() - t0,
           "calib_px": float(np.mean(list(rig0.reprojection_error_px.values()))), "arms": {}}
    truth = scene.truth_in_pipeline_frame()
    A, origin = scene.pipeline_frame()
    true_c = np.array([(camera_centre(c) - origin) @ A.T for c in scene.rig().cameras])
    st = slice(0, int(scene.routine.stand_s * config.TARGET_FPS))
    raw_points = {}
    for name in MAIN_ARMS:
        opts = wt.ARMS[name]
        rough, _ = wt.triangulate_sequence_weighted(kps, rig0, opts)
        try:
            rig = scale_floor.make_metric(rig0, rough, PERFORMER_HEIGHT_M)
        except Exception as exc:
            out["arms"][name] = {"failed": f"{type(exc).__name__}: {exc}"}
            continue
        raw, raw_result = wt.triangulate_sequence_weighted(kps, rig, opts)
        smoothed = smooth.smooth(smooth.fill_gaps(raw))
        raw_points[name] = raw.points
        al_raw, _, _ = aligned_mpjpe(raw.points, truth)
        al_s, _, _ = aligned_mpjpe(smoothed.points, truth)
        heel = (smoothed.points[st, JOINT_INDEX["LEFT_HEEL"]] + smoothed.points[st, JOINT_INDEX["RIGHT_HEEL"]]) / 2
        ear = (smoothed.points[st, JOINT_INDEX["LEFT_EAR"]] + smoothed.points[st, JOINT_INDEX["RIGHT_EAR"]]) / 2
        height = np.nanmedian(np.linalg.norm(ear - heel, axis=1)) + config.HEAD_TOP_ABOVE_EARS_M + config.HEEL_ABOVE_FLOOR_M
        est_c = np.array([camera_centre(c) for c in rig.cameras])
        out["arms"][name] = {
            "aligned_raw_mm": al_raw * 1000,
            "aligned_smoothed_mm": al_s * 1000,
            "world_frame_mm": float(np.nanmean(joint_errors(smoothed.points, truth)) * 1000),
            "height_err_cm": float((height - PERFORMER_HEIGHT_M) * 100),
            # in the pipeline frame (dominated by the floor-origin fault, #82) and after the best rigid
            # fit of the camera centres (the calibration's own error)
            "cam_err_cm": float(np.linalg.norm(est_c - true_c, axis=1).mean() * 100),
            "cam_err_aligned_cm": _aligned_centre_error_cm(est_c, true_c),
            "missing_pct": float(np.isnan(raw.points[..., 0]).mean() * 100),
            "robust_skipped": bool(raw_result.robust_skipped),
        }
    # aligned error on the joints every version kept, each version aligned on that same set
    if len(raw_points) == len(MAIN_ARMS):
        fair = np.logical_and.reduce([np.isfinite(p[..., 0]) for p in raw_points.values()])
        for name, p in raw_points.items():
            q = np.where(fair[..., None], p, np.nan)
            al, _, _ = aligned_mpjpe(q, truth)
            out["arms"][name]["aligned_raw_fair_mm"] = al * 1000
    return out


# ---- statistics --------------------------------------------------------------------

def paired_change(values: np.ndarray, reference: np.ndarray, rng: np.random.Generator, resamples=BOOTSTRAP) -> dict:
    """
    Per-seed change of values from reference, in mm and percent of the
    reference, with 95% and 90% bootstrap ranges over seeds (paired: the
    same seeds are resampled for both).
    """
    v, r = np.asarray(values, float), np.asarray(reference, float)
    ok = np.isfinite(v) & np.isfinite(r)
    v, r = v[ok], r[ok]
    if v.size == 0:
        return {"n": 0}
    d_mm, d_pct = v - r, 100 * (v - r) / r
    idx = rng.integers(0, v.size, size=(resamples, v.size))
    boot = d_pct[idx].mean(axis=1)
    return {"n": int(v.size), "mean_mm": float(d_mm.mean()), "mean_pct": float(d_pct.mean()),
            "ci95_pct": [float(np.quantile(boot, 0.025)), float(np.quantile(boot, 0.975))],
            "ci90_pct": [float(np.quantile(boot, 0.05)), float(np.quantile(boot, 0.95))]}


def interaction(a, b, c, d, rng, resamples=BOOTSTRAP) -> dict:
    """(D - C) - (B - A) per seed, in percent of A, with a 95% bootstrap range."""
    a, b, c, d = (np.asarray(x, float) for x in (a, b, c, d))
    ok = np.isfinite(a) & np.isfinite(b) & np.isfinite(c) & np.isfinite(d)
    x = 100 * ((d - c) - (b - a))[ok] / a[ok]
    if x.size == 0:
        return {"n": 0}
    boot = x[rng.integers(0, x.size, size=(resamples, x.size))].mean(axis=1)
    return {"n": int(x.size), "mean_pct": float(x.mean()),
            "ci95_pct": [float(np.quantile(boot, 0.025)), float(np.quantile(boot, 0.975))]}


def verdict(main: dict, others: list[dict], missing_pp: float, confirm_mm: float | None) -> dict:
    """Apply the decision rule to one version's changes from A (see the module docstring)."""
    if main.get("n", 0) == 0:
        return {"helps": False, "safe": False, "confirmed": False, "resolvable": False}
    lo, hi = main["ci95_pct"]
    helps = main["mean_pct"] <= HELPS_PCT and hi < 0 and missing_pp <= MISSING_PP
    safe = all(o.get("n", 0) > 0 and o["ci90_pct"][1] < SAFE_PCT for o in [main] + others)
    return {"helps": bool(helps), "safe": bool(safe),
            "confirmed": bool(helps and confirm_mm is not None and confirm_mm < 0),
            "part2_direction": None if confirm_mm is None else ("gain" if confirm_mm < 0 else "loss"),
            "resolvable": bool((hi - lo) / 2 <= abs(HELPS_PCT)),
            "ci95_half_width_pct": float((hi - lo) / 2)}


def summarise(part1: list[dict], part2: list[dict]) -> dict:
    rng = np.random.default_rng(0)
    cells1, cells2 = {}, {}
    for rec in part1:
        t = rec["task"]
        key = (t["model"] if t["model"] != "S3" else f"S3@{t['link']}", t["layout"], t["level"])
        cells1.setdefault(key, []).append(rec)
    for rec in part2:
        t = rec["task"]
        cells2.setdefault((t["model"], t["layout"], t["level"]), []).append(rec)

    summary = {"part1": {}, "part2": {}, "side": {}, "verdicts": {}, "s3": {}, "noise": {}, "true_cutoff": {}}
    for key, recs in sorted(cells1.items()):
        recs = sorted(recs, key=lambda r: r["task"]["seed"])
        cell = {"seeds": len(recs), "fair_pct": float(np.mean([r["fair_pct"] for r in recs])),
                "class_pct": {c: float(np.mean([r["class_pct"][c] for r in recs])) for c in JOINT_CLASSES},
                "arms": {}}
        mp = {a: np.array([r["arms"][a]["fair"]["mpjpe_mm"] for r in recs], float) for a in MAIN_ARMS}
        for a in MAIN_ARMS:
            arm = {"mpjpe_mm": float(np.mean(mp[a])),
                   "p95_mm": float(np.mean([r["arms"][a]["fair"]["p95_mm"] for r in recs])),
                   "p99_mm": float(np.mean([r["arms"][a]["fair"]["p99_mm"] for r in recs])),
                   "missing_pct": float(np.mean([r["arms"][a]["missing_pct"] for r in recs])),
                   "aligned_own_mm": float(np.mean([r["arms"][a]["own"]["aligned_mpjpe_mm"] for r in recs])),
                   "gated_pct": float(np.mean([r["arms"][a]["diag"]["gated_pct"] for r in recs])),
                   "views_dropped": float(np.mean([r["arms"][a]["diag"]["views_dropped"] for r in recs]))}
            for g in JOINT_GROUPS:
                arm[f"{g}_mm"] = float(np.mean([r["arms"][a]["fair"][f"{g}_mm"] for r in recs]))
            for c in JOINT_CLASSES:
                # mean over the seeds that have joints of this class
                v = [r["arms"][a]["fair"]["classes"][c]["mpjpe_mm"] for r in recs]
                v = [x for x in v if x is not None]
                arm[f"{c}_mm"] = float(np.mean(v)) if v else None
                arm[f"{c}_joint_pct"] = cell["class_pct"][c]
            for name in ("outlier", "swap", "clean"):
                w = [r["arms"][a]["diag"][f"{name}_weight_median"] for r in recs]
                w = [x for x in w if x is not None]
                arm[f"{name}_weight_median"] = float(np.median(w)) if w else None
            for name in ("outlier", "swap"):
                d = [r["arms"][a]["diag"][f"{name}_dropped_pct"] for r in recs]
                d = [x for x in d if x is not None]
                arm[f"{name}_dropped_pct"] = float(np.mean(d)) if d else None
            arm["robust_skipped_seeds"] = int(sum(r["arms"][a]["diag"]["robust_skipped"] for r in recs))
            if a != "A":
                arm["change"] = paired_change(mp[a], mp["A"], rng)
                arm["missing_change_pp"] = arm["missing_pct"] - float(np.mean([r["arms"]["A"]["missing_pct"] for r in recs]))
            cell["arms"][a] = arm
        cell["interaction"] = interaction(mp["A"], mp["B"], mp["C"], mp["D"], rng)
        summary["part1"]["|".join(key)] = cell
        # the estimate is read from C (D's is the same: same first fit); the true value from the scene
        est = [r["arms"]["C"]["diag"]["noise_scale_px"] for r in recs]
        true = [r.get("true_noise_px") for r in recs]
        n_cams = len(est[0])
        noise = {"estimate_px": [], "true_px": [], "ratio": []}
        for i in range(n_cams):
            e = [x[i] for x in est if x[i] is not None]
            t = [x[i] for x in true if x is not None and x[i] is not None]
            q = [a[i] / b[i] for a, b in zip(est, true) if b is not None and a[i] is not None and b[i] is not None]
            noise["estimate_px"].append(float(np.mean(e)) if e else None)
            noise["true_px"].append(float(np.mean(t)) if t else None)
            noise["ratio"].append(float(np.mean(q)) if q else None)
        summary["noise"]["|".join(key)] = noise
        side_names = [n for n in recs[0]["arms"] if n not in MAIN_ARMS and all(n in r["arms"] for r in recs)]
        if side_names:
            side = {}
            for n in side_names:
                v = np.array([r["arms"][n]["pair_vs_A"]["mpjpe_mm"] for r in recs])
                ref = np.array([r["arms"][n]["pair_vs_A"]["A_mpjpe_mm"] for r in recs])
                side[n] = {"mpjpe_mm": float(v.mean()), "A_mpjpe_mm": float(ref.mean()),
                           "missing_pct": float(np.mean([r["arms"][n]["missing_pct"] for r in recs])),
                           "change": paired_change(v, ref, rng)}
            summary["side"]["|".join(key)] = side
            if all(TRUE_CUTOFF[a] in side for a in TRUE_CUTOFF):
                tc = {}
                a_missing = float(np.mean([r["arms"]["A"]["missing_pct"] for r in recs]))
                for a, n in TRUE_CUTOFF.items():
                    v = np.array([r["arms"][n]["fair_vs_A"]["mpjpe_mm"] for r in recs])
                    ref = np.array([r["arms"][n]["fair_vs_A"]["A_mpjpe_mm"] for r in recs])
                    ch = paired_change(v, ref, rng)
                    miss_pp = side[n]["missing_pct"] - a_missing
                    main = cell["arms"][a]
                    tc[a] = {"estimate": {"change": main["change"],
                                          "helps": verdict(main["change"], [], main["missing_change_pp"], None)["helps"]},
                             "true": {"change": ch, "helps": verdict(ch, [], miss_pp, None)["helps"]}}
                summary["true_cutoff"]["|".join(key)] = tc

    for key, recs in sorted(cells2.items()):
        ok = [r for r in recs if "calibration_failed" not in r and all("failed" not in r["arms"].get(a, {"failed": 1})
                                                                        for a in MAIN_ARMS)]
        calib_failed = sum("calibration_failed" in r for r in recs)
        ok = sorted(ok, key=lambda r: r["task"]["seed"])
        cell = {"seeds": len(recs), "seeds_used": len(ok), "seeds_used_list": [r["task"]["seed"] for r in ok],
                "calibrations_failed": calib_failed, "scale_failed": len(recs) - len(ok) - calib_failed,
                "arms": {}}
        if ok:
            cell["calib_px"] = float(np.mean([r["calib_px"] for r in ok]))
            fair = {a: np.array([r["arms"][a]["aligned_raw_fair_mm"] for r in ok]) for a in MAIN_ARMS}
            p1 = {}
            k1 = "|".join(key)
            if k1 in summary["part1"]:
                seeds = {r["task"]["seed"] for r in ok}
                p1recs = {r["task"]["seed"]: r for r in cells1[key] if r["task"]["seed"] in seeds}
                for a in MAIN_ARMS:
                    p1[a] = np.array([p1recs[r["task"]["seed"]]["arms"][a]["own"]["aligned_mpjpe_mm"]
                                      if r["task"]["seed"] in p1recs else np.nan for r in ok])
            for a in MAIN_ARMS:
                arm = {k: float(np.mean([r["arms"][a][k] for r in ok]))
                       for k in ("aligned_raw_mm", "aligned_smoothed_mm", "world_frame_mm", "height_err_cm",
                                 "cam_err_cm", "cam_err_aligned_cm", "missing_pct")}
                arm["aligned_raw_fair_mm"] = float(fair[a].mean())
                if a in p1:
                    own = np.array([r["arms"][a]["aligned_raw_mm"] for r in ok])
                    arm["calibration_adds_mm"] = float(np.nanmean(own - p1[a]))
                arm["robust_skipped_seeds"] = int(sum(r["arms"][a].get("robust_skipped", False) for r in ok))
                if a != "A":
                    arm["change"] = paired_change(fair[a], fair["A"], rng)
                cell["arms"][a] = arm
        summary["part2"]["|".join(key)] = cell

    # the decision rule, per score model and version
    for model in ("S0", "S1", "S2"):
        main_key = f"{model}|L3|realistic"
        if main_key not in summary["part1"]:
            continue
        summary["verdicts"][model] = {}
        for a in ("B", "C", "D"):
            main = summary["part1"][main_key]["arms"][a]
            others = [summary["part1"][k]["arms"][a]["change"] for k in summary["part1"]
                      if k.startswith(model + "|") and k != main_key]
            p2 = summary["part2"].get(main_key, {}).get("arms", {}).get(a, {}).get("change")
            summary["verdicts"][model][a] = verdict(main["change"], others, main["missing_change_pp"],
                                                    p2["mean_mm"] if p2 and p2.get("n") else None)

    # the S3 bar: the link at which B starts to help on L3
    for level in LEVELS:
        rows = []
        for link in S3_LINKS:
            k = f"S3@{link}|L3|{level}"
            if k in summary["part1"]:
                arm = summary["part1"][k]["arms"]["B"]
                v = verdict(arm["change"], [], arm["missing_change_pp"], None)
                rows.append({"link": link, "B_change": arm["change"], "B_helps": v["helps"],
                             "D_change": summary["part1"][k]["arms"]["D"]["change"],
                             "gated_pct": summary["part1"][k]["arms"]["A"]["gated_pct"]})
        if rows:
            summary["s3"][level] = {"rows": rows, "lowest_link_B_helps_from": lowest_link_b_helps_from(rows)}
    return summary


def lowest_link_b_helps_from(rows: list[dict]) -> float | None:
    """
    The lowest link from which B helps at that link and at every stronger
    one (the plan's "link value above which B beats A"); None if B does not
    help at the strongest link swept.
    """
    lowest = None
    for r in sorted(rows, key=lambda r: r["link"], reverse=True):
        if not r["B_helps"]:
            break
        lowest = r["link"]
    return lowest


# ---- the report ---------------------------------------------------------------------

def _ch(change: dict | None) -> str:
    if not change or not change.get("n"):
        return "n/a"
    lo, hi = change["ci95_pct"]
    return f"{change['mean_mm']:+.2f} mm ({change['mean_pct']:+.1f}% [{lo:+.1f}, {hi:+.1f}])"


def _f(x, fmt="{:.2f}"):
    return "n/a" if x is None else fmt.format(x)


def _failures(calib: int, scale: int) -> str:
    return (f"{calib} calibration{'' if calib == 1 else 's'} failed, "
            f"{scale} scale step{'' if scale == 1 else 's'} failed")


def _used_cell(c2: dict) -> str:
    """Part II scenes used of requested, with why the others are missing."""
    if not c2:
        return ""
    text = f"{c2['seeds_used']} of {c2['seeds']}"
    if c2["seeds_used"] < c2["seeds"]:
        text += f" ({_failures(c2['calibrations_failed'], c2['scale_failed'])})"
    return text


def _seeds_line(summary: dict, meta: dict) -> str:
    part = meta.get("part", "both")
    p1 = f"Part I seeds {meta['seeds1']}." if part in ("1", "both") else "Part I not run."
    if part not in ("2", "both"):
        return p1 + " Part II not run."
    cells = summary["part2"].values()
    asked = sum(c["seeds"] for c in cells)
    used = sum(c["seeds_used"] for c in cells)
    calib = sum(c["calibrations_failed"] for c in cells)
    scale = sum(c["scale_failed"] for c in cells)
    return (f"{p1} Part II seeds {meta['seeds2']} per cell; Part II scenes used: {used} of {asked} "
            f"({_failures(calib, scale)}; a scene that fails for one version is left out for all).")


NOT_REWEIGHTED = ("\"Not reweighted\": no phone had a noise estimate (fewer than 20 usable residuals from joints "
                  "seen by 3 or more phones; with 2 phones there are none), so the robust step was skipped; C there "
                  "is the depth correction alone and D is B with it.")


def markdown(summary: dict, meta: dict) -> str:
    out = [f"# D-004 triangulation weighting: {meta['run']}", "",
           f"Commit {meta['commit']}, {meta['started']}, {meta['seconds']:.0f} s on {meta['jobs']} workers. "
           f"Routine: {'short (quick run)' if meta['quick'] else 'full'}. {_seeds_line(summary, meta)}",
           "", "Changes are against A on the joints every version kept (part II: each version aligned on that "
           "same set), mean over seeds with a 95% paired bootstrap range. Columns marked \"own joints\" use each "
           "version's own joints instead.", ""]
    out += ["## Equivalence check (done check 3)", ""] + [f"- {line}" for line in meta["equivalence"]] + [""]
    keys = list(summary["part1"]) + list(summary["part2"])
    models = sorted({k.split("|")[0] for k in keys if not k.startswith("S3")})
    for model in models:
        any_marked = False
        out += [f"## {model}", "",
                "| level | layout | version | I: MPJPE mm | I: change vs A | I: p95 mm | I: p99 mm | I: missing % | "
                "II: scenes used | II: aligned mm | II: change vs A | II: smoothed mm (own joints) | "
                "calibration adds mm (own joints) | II: calib px | II: cam err cm (rigid fit) | II: height err cm |",
                "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
        for level in LEVELS:
            for layout in LAYOUTS:
                k = f"{model}|{layout}|{level}"
                if k not in summary["part1"] and k not in summary["part2"]:
                    continue
                c1, c2 = summary["part1"].get(k, {}), summary["part2"].get(k, {})
                for a in MAIN_ARMS:
                    a1 = c1.get("arms", {}).get(a, {})
                    a2 = c2.get("arms", {}).get(a, {})
                    used = _used_cell(c2)
                    skipped = [f"{x['robust_skipped_seeds']} of {n} seeds in {part}"
                               for x, n, part in ((a1, c1.get("seeds"), "I"), (a2, c2.get("seeds_used"), "II"))
                               if x.get("robust_skipped_seeds")]
                    name = a + (f" (not reweighted: {', '.join(skipped)})" if skipped else "")
                    any_marked = any_marked or bool(skipped)
                    out.append(
                        f"| {level} | {layout} | {name} | {_f(a1.get('mpjpe_mm'))} | "
                        f"{_ch(a1.get('change')) if a != 'A' and a1 else ''} | "
                        f"{_f(a1.get('p95_mm'), '{:.1f}')} | {_f(a1.get('p99_mm'), '{:.1f}')} | {_f(a1.get('missing_pct'))} | "
                        f"{used} | {_f(a2.get('aligned_raw_fair_mm'))} | "
                        f"{_ch(a2.get('change')) if a != 'A' and a2 else ''} | {_f(a2.get('aligned_smoothed_mm'))} | "
                        f"{_f(a2.get('calibration_adds_mm'))} | {_f(c2.get('calib_px'))} | {_f(a2.get('cam_err_aligned_cm'), '{:.1f}')} | "
                        f"{_f(a2.get('height_err_cm'), '{:+.1f}')} |")
        out += [""]
        if any_marked:
            out += [NOT_REWEIGHTED, ""]
        v = summary["verdicts"].get(model)
        if v:
            out += [f"Decision rule for {model} (L3, realistic, true cameras):", ""]
            for a, r in v.items():
                if "ci95_half_width_pct" in r:
                    note = (f" (95% range half-width {r['ci95_half_width_pct']:.1f}%"
                            f"{'' if r['resolvable'] else ': too wide to resolve the 3% bar; add seeds'})")
                else:
                    note = " (no seeds to compare)"
                out.append(f"- {a}: helps {'yes' if r['helps'] else 'no'}, safe {'yes' if r['safe'] else 'no'}, "
                           f"confirmed with calibration {'yes' if r['confirmed'] else 'no'} "
                           f"(part II: {r['part2_direction'] or 'n/a'}){note}")
            k = f"{model}|L3|realistic"
            it = summary["part1"][k]["interaction"]
            if it.get("n"):
                out.append(f"- interaction (D - C) - (B - A): {it['mean_pct']:+.1f}% [{it['ci95_pct'][0]:+.1f}, {it['ci95_pct'][1]:+.1f}]")
            out.append("")
        rows = [(k, c) for k, c in summary["part1"].items() if k.startswith(model + "|")]
        if rows:
            out += [f"MPJPE by joint class for {model} (part I, joints every version kept; a joint is an outlier or "
                    "swap joint if any view that passes the gate carries one):", "",
                    "| level | layout | version | clean mm | outlier joints mm | swap joints mm | outlier joints % | swap joints % |",
                    "|---|---|---|---|---|---|---|---|"]
            for level in LEVELS:
                for layout in LAYOUTS:
                    c = summary["part1"].get(f"{model}|{layout}|{level}")
                    if not c:
                        continue
                    for a in MAIN_ARMS:
                        x = c["arms"][a]
                        out.append(f"| {level} | {layout} | {a} | {_f(x['clean_mm'])} | {_f(x['outlier_mm'], '{:.1f}')} | "
                                   f"{_f(x['swap_mm'], '{:.1f}')} | {x['outlier_joint_pct']:.2f} | {x['swap_joint_pct']:.2f} |")
            out.append("")
    if summary["s3"]:
        out += ["## S3: RTMPose-like link sweep on L3 (B and D against A)", "",
                "The gate share is the share of views with a point that the shared 0.5 gate removes, for every version.", "",
                "| level | link | gated % | B change | D change |", "|---|---|---|---|---|"]
        for level, s in summary["s3"].items():
            for r in s["rows"]:
                out.append(f"| {level} | {r['link']} | {r['gated_pct']:.1f} | {_ch(r['B_change'])} | {_ch(r['D_change'])} |")
        for level, s in summary["s3"].items():
            out.append(f"\nLowest link from which B helps at that link and every stronger one ({level}): "
                       f"{_f(s['lowest_link_B_helps_from'], '{}')}")
    if summary["noise"]:
        out += ["", "## Noise estimate per phone (part I)", "",
                "Each phone's pixel noise per axis as C and D estimate it (the same for both) and as the scene's "
                "truth gives it (the typical error of the views the estimate reads), mean over seeds; the ratio is "
                "the mean over seeds of estimate / true. When a joint's views have uneven noise (S1, S2), the "
                "estimate follows roughly the average noise across the views of each phone's joints, not the "
                "phone's own typical view, so it reads high and C and D cut off later than 1.345 times the typical "
                "noise. \"Estimate against the true cut-off\" below shows what that changes.", "",
                "| model | layout | level | per phone: estimate / true px (ratio) |", "|---|---|---|---|"]
        for k, nz in summary["noise"].items():
            model, layout, level = k.split("|")
            cells = [f"{_f(e)} / {_f(t)} ({_f(q)})" for e, t, q in zip(nz["estimate_px"], nz["true_px"], nz["ratio"])]
            out.append(f"| {model} | {layout} | {level} | {'; '.join(cells)} |")
    if summary["true_cutoff"]:
        out += ["", "## Estimate against the true cut-off (L3, true cameras)", "",
                "C and D with the estimated noise (as in the main tables) and with each phone's true noise "
                "(Options.noise_px), both against A on the joints every main version kept. \"Helps\" is the "
                "decision rule's first test (change at most -3%, range below 0, missing within 0.5 points); "
                "\"safe\" and \"confirmed\" are not re-run, as they need the other cells and part II.", "",
                "| model | level | version | change vs A, estimate | helps | change vs A, true cut-off | helps |",
                "|---|---|---|---|---|---|---|"]
        for k, tc in summary["true_cutoff"].items():
            model, _, level = k.split("|")
            for a, r in tc.items():
                out.append(f"| {model} | {level} | {a} | {_ch(r['estimate']['change'])} | "
                           f"{'yes' if r['estimate']['helps'] else 'no'} | {_ch(r['true']['change'])} | "
                           f"{'yes' if r['true']['helps'] else 'no'} |")
    if summary["side"]:
        out += ["", "## Settings checks (L3, true cameras; each against A on the joints both kept)", "",
                "| model | level | check | MPJPE mm | change vs A | missing % |", "|---|---|---|---|---|---|"]
        for k, side in summary["side"].items():
            model, _, level = k.split("|")
            for n, s in side.items():
                out.append(f"| {model} | {level} | {n} | {s['mpjpe_mm']:.2f} | {_ch(s['change'])} | {s['missing_pct']:.2f} |")
    diag = [(k, c) for k, c in summary["part1"].items() if k.split("|")[1] == "L3" and not k.startswith("S3")]
    if diag:
        out += ["", "## Diagnostics (part I, L3)", "",
                "Weights are medians over views still used (robust weight times confidence weight; a view's robust "
                "weight is the mean of its x and y weights, so one down-weighted axis shows as half its loss); the dropped "
                "shares are of the outlier or swap views that passed the gate. \"Robust skipped\" counts seeds in "
                "which no phone had a noise estimate (fewer than 20 usable residuals from joints seen by 3 or more "
                "phones on every phone).", "",
                "| model | level | version | gated % | views dropped | outlier view weight (views still used) | "
                "outlier views dropped % | swap view weight (views still used) | swap views dropped % | "
                "clean view weight (views still used) | robust skipped | torso | arms | legs | head |",
                "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
        for k, c in diag:
            model, layout, level = k.split("|")
            for a in MAIN_ARMS:
                x = c["arms"][a]
                out.append(f"| {model} | {level} | {a} | {x['gated_pct']:.1f} | {x['views_dropped']:.0f} | "
                           f"{_f(x['outlier_weight_median'])} | {_f(x['outlier_dropped_pct'], '{:.0f}')} | "
                           f"{_f(x['swap_weight_median'])} | {_f(x['swap_dropped_pct'], '{:.0f}')} | "
                           f"{_f(x['clean_weight_median'])} | {x['robust_skipped_seeds']} | "
                           f"{x['torso_mm']:.2f} | {x['arms_mm']:.2f} | {x['legs_mm']:.2f} | {x['head_mm']:.2f} |")
    return "\n".join(out) + "\n"


# ---- running ------------------------------------------------------------------------

def equivalence_lines(quick: bool) -> list[str]:
    """Version A in the new code against today's triangulate_sequence, on every layout (done check 3)."""
    from mocap_pipeline.stage2_reconstruct import triangulate
    lines = []
    for layout in LAYOUTS:
        scene = make_scene({"quick": quick, "model": "S0", "level": "realistic", "seed": 0, "layout": layout})
        kps, rig = scene.synced_keypoints(), scene.rig()
        today = triangulate.triangulate_sequence(kps, rig)
        ours, _ = wt.triangulate_sequence_weighted(kps, rig, wt.ARMS["A"])
        same_holes = bool(np.array_equal(np.isnan(today.points), np.isnan(ours.points)))
        diff = float(np.nanmax(np.abs(today.points - ours.points)) * 1000)
        views = bool(np.array_equal(today.num_views, ours.num_views))
        ok = same_holes and views and diff < 0.001
        lines.append(f"{layout}: max difference {diff:.2e} mm, same missing joints {same_holes}, "
                     f"same views counted {views}: {'PASS' if ok else 'FAIL'}")
    return lines


def tasks(quick: bool, seeds1: int, seeds2: int, part: str) -> tuple[list[dict], list[dict]]:
    t1, t2 = [], []
    if part in ("1", "both"):
        for model in ("S0", "S1", "S2"):
            for layout in LAYOUTS:
                for level in LEVELS:
                    for seed in range(seeds1):
                        t1.append({"quick": quick, "model": model, "layout": layout, "level": level, "seed": seed,
                                   "side_checks": layout == "L3"})
        for link in S3_LINKS:
            for level in LEVELS:
                for seed in range(seeds1):
                    t1.append({"quick": quick, "model": "S3", "link": link, "layout": "L3", "level": level,
                               "seed": seed, "side_checks": False})
    if part in ("2", "both"):
        for model in ("S0", "S1", "S2"):
            # the quick run is a smoke test: calibration (about 3 s each) only on the main layout
            for layout in (["L3"] if quick else LAYOUTS):
                for level in LEVELS:
                    for seed in range(seeds2):
                        t2.append({"quick": quick, "model": model, "layout": layout, "level": level, "seed": seed})
    return t1, t2


def _worker_init():
    import sys
    warnings.filterwarnings("ignore")
    sys.stdout = open(os.devnull, "w")       # the pipeline's progress lines, once per calibration
    os.environ.setdefault("OMP_NUM_THREADS", "1")


def run(quick: bool, seeds1: int, seeds2: int, part: str = "both", jobs: int = 4) -> tuple[dict, dict]:
    """Run the experiment and return (records, summary)."""
    t1, t2 = tasks(quick, seeds1, seeds2, part)
    if jobs > 1:
        with ProcessPoolExecutor(max_workers=jobs, mp_context=get_context("spawn"), initializer=_worker_init) as ex:
            r2 = list(ex.map(run_part2, t2, chunksize=1))
            r1 = list(ex.map(run_part1, t1, chunksize=4))
    else:
        r1 = [run_part1(t) for t in t1]
        r2 = [run_part2(t) for t in t2]
    return {"part1": r1, "part2": r2}, summarise(r1, r2)


def _commit() -> str:
    try:
        return subprocess.run(["git", "rev-parse", "--short", "HEAD"], capture_output=True, text=True,
                              cwd=Path(__file__).parent).stdout.strip() or "unknown"
    except OSError:
        return "unknown"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--quick", action="store_true",
                        help="smoke test: short routine, 3 seeds (part I), 2 seeds on L3 only (part II)")
    parser.add_argument("--part", choices=["1", "2", "both"], default="both")
    parser.add_argument("--seeds1", type=int, help="part I seeds (default 20, quick 3)")
    parser.add_argument("--seeds2", type=int, help="part II seeds (default 10, quick 2)")
    parser.add_argument("--jobs", type=int, default=min(4, os.cpu_count() or 1), help="worker processes (default 4)")
    parser.add_argument("--out", default=str(OUTPUT_DIR / "d004"), help="output folder (default backend/output/d004)")
    args = parser.parse_args()
    warnings.filterwarnings("ignore")
    seeds1 = args.seeds1 or (3 if args.quick else 20)
    seeds2 = args.seeds2 or (2 if args.quick else 10)

    started = time.strftime("%Y-%m-%d %H:%M:%S %Z")
    run_name = time.strftime("%Y%m%d-%H%M%S") + ("-quick" if args.quick else "")
    t0 = time.time()
    equivalence = equivalence_lines(args.quick)
    for line in equivalence:
        print("equivalence", line)
    records, summary = run(args.quick, seeds1, seeds2, args.part, args.jobs)
    meta = {"run": run_name, "commit": _commit(), "started": started, "seconds": time.time() - t0,
            "jobs": args.jobs, "quick": args.quick, "seeds1": seeds1, "seeds2": seeds2, "part": args.part,
            "equivalence": equivalence, "python": platform.python_version(), "numpy": np.__version__,
            "options": {k: asdict(v) for k, v in {**wt.ARMS, **wt.SIDE_CHECKS}.items()},
            "true_cutoff_checks": {n: f"{a} with noise_px = each phone's true noise in that scene (L3 cells)"
                                   for a, n in TRUE_CUTOFF.items()},
            "rule": {"helps_pct": HELPS_PCT, "safe_pct": SAFE_PCT, "missing_pp": MISSING_PP, "bootstrap": BOOTSTRAP}}
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{run_name}.json").write_text(json.dumps({"meta": meta, "summary": summary, "records": records}, default=float))
    report = markdown(summary, meta)
    (out / f"{run_name}.md").write_text(report)
    print(report)
    print(f"wrote {out / (run_name + '.json')} and {out / (run_name + '.md')} in {meta['seconds']:.0f} s")


if __name__ == "__main__":
    main()
