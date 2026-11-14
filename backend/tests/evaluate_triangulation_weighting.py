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
from dataclasses import asdict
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


# ---- measuring ---------------------------------------------------------------------

def fair_set(errors: dict) -> np.ndarray:
    """Joints (bool, same shape) every version kept."""
    return np.logical_and.reduce([np.isfinite(e) for e in errors.values()])


def error_summary(err: np.ndarray, mask: np.ndarray) -> dict:
    """MPJPE (mean), median and 95th percentile in mm over mask, plus MPJPE per joint group. err (F, J) metres."""
    e = err[mask] * 1000
    out = {"mpjpe_mm": float(e.mean()) if e.size else None,
           "median_mm": float(np.median(e)) if e.size else None,
           "p95_mm": float(np.quantile(e, 0.95)) if e.size else None}
    if err.shape[-1] != len(MEDIAPIPE_JOINTS):
        return out                   # not a whole skeleton: no per-group breakdown
    for g, names in JOINT_GROUPS.items():
        cols = [JOINT_INDEX[n] for n in names]
        sub = (err[:, cols] * 1000)[mask[:, cols]]
        out[f"{g}_mm"] = float(sub.mean()) if sub.size else None
    return out


def diagnostics(result: wt.Result, labels: dict) -> dict:
    has_point = labels["visible"] & ~labels["dropout"]
    out = {
        "gated_pct": float(result.gated.sum() / max(1, has_point.sum()) * 100),
        "views_dropped": int(result.views_dropped),
        "mean_reprojection_px": float(np.nanmean(result.mean_error_px[~result.failed]))
        if (~result.failed).any() else None,
        "noise_scale_px": result.noise_scale_px,
        "threshold_px": result.threshold_px,
    }
    for name in ("outlier", "swap"):
        m = labels[name] & result.used
        out[f"{name}_views_used"] = int(m.sum())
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
    if task["side_checks"]:
        arms.update(wt.SIDE_CHECKS)
    errors, results = {}, {}
    for name, opts in arms.items():
        r = wt.triangulate_points(pts, conf, scene.rig().cameras, opts)
        results[name] = r
        errors[name] = joint_errors(r.points3d.reshape(*shape, 3), truth)
    fair = fair_set({a: errors[a] for a in MAIN_ARMS})
    out = {"task": task, "fair_pct": float(fair.mean() * 100), "arms": {}}
    for name in arms:
        e = errors[name]
        rec = {"missing_pct": float(np.isnan(e).mean() * 100),
               "own": error_summary(e, np.isfinite(e)),
               "diag": diagnostics(results[name], labels)}
        al, _, _ = aligned_mpjpe(results[name].points3d.reshape(*shape, 3), truth)
        rec["own"]["aligned_mpjpe_mm"] = al * 1000
        if name in MAIN_ARMS:
            rec["fair"] = error_summary(e, fair)
        else:
            pair = np.isfinite(e) & np.isfinite(errors["A"])
            rec["pair_vs_A"] = {"mpjpe_mm": float(e[pair].mean() * 1000), "A_mpjpe_mm": float(errors["A"][pair].mean() * 1000)}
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
        raw, _ = wt.triangulate_sequence_weighted(kps, rig, opts)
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

    summary = {"part1": {}, "part2": {}, "side": {}, "verdicts": {}, "s3": {}}
    for key, recs in sorted(cells1.items()):
        recs = sorted(recs, key=lambda r: r["task"]["seed"])
        cell = {"seeds": len(recs), "fair_pct": float(np.mean([r["fair_pct"] for r in recs])), "arms": {}}
        mp = {a: np.array([r["arms"][a]["fair"]["mpjpe_mm"] for r in recs], float) for a in MAIN_ARMS}
        for a in MAIN_ARMS:
            arm = {"mpjpe_mm": float(np.mean(mp[a])),
                   "p95_mm": float(np.mean([r["arms"][a]["fair"]["p95_mm"] for r in recs])),
                   "missing_pct": float(np.mean([r["arms"][a]["missing_pct"] for r in recs])),
                   "aligned_own_mm": float(np.mean([r["arms"][a]["own"]["aligned_mpjpe_mm"] for r in recs])),
                   "gated_pct": float(np.mean([r["arms"][a]["diag"]["gated_pct"] for r in recs])),
                   "views_dropped": float(np.mean([r["arms"][a]["diag"]["views_dropped"] for r in recs]))}
            for g in JOINT_GROUPS:
                arm[f"{g}_mm"] = float(np.mean([r["arms"][a]["fair"][f"{g}_mm"] for r in recs]))
            for name in ("outlier", "swap", "clean"):
                w = [r["arms"][a]["diag"][f"{name}_weight_median"] for r in recs]
                w = [x for x in w if x is not None]
                arm[f"{name}_weight_median"] = float(np.median(w)) if w else None
            if a != "A":
                arm["change"] = paired_change(mp[a], mp["A"], rng)
                arm["missing_change_pp"] = arm["missing_pct"] - float(np.mean([r["arms"]["A"]["missing_pct"] for r in recs]))
            cell["arms"][a] = arm
        cell["interaction"] = interaction(mp["A"], mp["B"], mp["C"], mp["D"], rng)
        summary["part1"]["|".join(key)] = cell
        side_names = [n for n in recs[0]["arms"] if n not in MAIN_ARMS]
        if side_names:
            side = {}
            for n in side_names:
                v = np.array([r["arms"][n]["pair_vs_A"]["mpjpe_mm"] for r in recs])
                ref = np.array([r["arms"][n]["pair_vs_A"]["A_mpjpe_mm"] for r in recs])
                side[n] = {"mpjpe_mm": float(v.mean()), "A_mpjpe_mm": float(ref.mean()),
                           "missing_pct": float(np.mean([r["arms"][n]["missing_pct"] for r in recs])),
                           "change": paired_change(v, ref, rng)}
            summary["side"]["|".join(key)] = side

    for key, recs in sorted(cells2.items()):
        ok = [r for r in recs if "calibration_failed" not in r and all("failed" not in r["arms"].get(a, {"failed": 1})
                                                                        for a in MAIN_ARMS)]
        cell = {"seeds": len(recs), "calibrations_failed": len(recs) - len(ok), "arms": {}}
        if ok:
            ok = sorted(ok, key=lambda r: r["task"]["seed"])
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
                             "D_change": summary["part1"][k]["arms"]["D"]["change"]})
        lowest = next((r["link"] for r in rows if r["B_helps"]), None)
        summary["s3"][level] = {"rows": rows, "lowest_link_where_B_helps": lowest}
    return summary


# ---- the report ---------------------------------------------------------------------

def _ch(change: dict | None) -> str:
    if not change or not change.get("n"):
        return "n/a"
    lo, hi = change["ci95_pct"]
    return f"{change['mean_mm']:+.2f} mm ({change['mean_pct']:+.1f}% [{lo:+.1f}, {hi:+.1f}])"


def _f(x, fmt="{:.2f}"):
    return "n/a" if x is None else fmt.format(x)


def markdown(summary: dict, meta: dict) -> str:
    out = [f"# D-004 triangulation weighting: {meta['run']}", "",
           f"Commit {meta['commit']}, {meta['started']}, {meta['seconds']:.0f} s on {meta['jobs']} workers. "
           f"Routine: {'short (quick run)' if meta['quick'] else 'full'}. Part I seeds {meta['seeds1']}, part II seeds {meta['seeds2']}.",
           "", "Changes are against A on the joints every version kept, mean over seeds with a 95% paired bootstrap range.", ""]
    out += ["## Equivalence check (done check 3)", ""] + [f"- {line}" for line in meta["equivalence"]] + [""]
    models = sorted({k.split("|")[0] for k in summary["part1"] if not k.startswith("S3")})
    for model in models:
        out += [f"## {model}", "",
                "| level | layout | version | I: MPJPE mm | I: change vs A | I: p95 mm | I: missing % | "
                "II: aligned mm | II: change vs A | II: smoothed mm | calibration adds mm | II: calib px | II: cam err cm (rigid fit) | II: height err cm |",
                "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
        for level in LEVELS:
            for layout in LAYOUTS:
                k = f"{model}|{layout}|{level}"
                if k not in summary["part1"]:
                    continue
                c1, c2 = summary["part1"][k], summary["part2"].get(k, {})
                for a in MAIN_ARMS:
                    a1 = c1["arms"][a]
                    a2 = c2.get("arms", {}).get(a, {})
                    out.append(
                        f"| {level} | {layout} | {a} | {a1['mpjpe_mm']:.2f} | {_ch(a1.get('change')) if a != 'A' else ''} | "
                        f"{a1['p95_mm']:.1f} | {a1['missing_pct']:.2f} | {_f(a2.get('aligned_raw_fair_mm'))} | "
                        f"{_ch(a2.get('change')) if a != 'A' and a2 else ''} | {_f(a2.get('aligned_smoothed_mm'))} | "
                        f"{_f(a2.get('calibration_adds_mm'))} | {_f(c2.get('calib_px'))} | {_f(a2.get('cam_err_aligned_cm'), '{:.1f}')} | "
                        f"{_f(a2.get('height_err_cm'), '{:+.1f}')} |")
        out.append("")
        v = summary["verdicts"].get(model)
        if v:
            out += [f"Decision rule for {model} (L3, realistic, true cameras):", ""]
            for a, r in v.items():
                note = "" if r["resolvable"] else f" (95% range half-width {r['ci95_half_width_pct']:.1f}%: too wide to resolve the 3% bar; add seeds)"
                out.append(f"- {a}: helps {'yes' if r['helps'] else 'no'}, safe {'yes' if r['safe'] else 'no'}, "
                           f"confirmed with calibration {'yes' if r['confirmed'] else 'no'} "
                           f"(part II: {r['part2_direction'] or 'n/a'}){note}")
            k = f"{model}|L3|realistic"
            it = summary["part1"][k]["interaction"]
            if it.get("n"):
                out.append(f"- interaction (D - C) - (B - A): {it['mean_pct']:+.1f}% [{it['ci95_pct'][0]:+.1f}, {it['ci95_pct'][1]:+.1f}]")
            out.append("")
    out += ["## S3: RTMPose-like link sweep on L3 (B and D against A)", "",
            "| level | link | B change | D change |", "|---|---|---|---|"]
    for level, s in summary["s3"].items():
        for r in s["rows"]:
            out.append(f"| {level} | {r['link']} | {_ch(r['B_change'])} | {_ch(r['D_change'])} |")
    for level, s in summary["s3"].items():
        out.append(f"\nLowest link where B helps ({level}): {s['lowest_link_where_B_helps']}")
    out += ["", "## Settings checks (L3, true cameras; each against A on the joints both kept)", "",
            "| model | level | check | MPJPE mm | change vs A | missing % |", "|---|---|---|---|---|---|"]
    for k, side in summary["side"].items():
        model, _, level = k.split("|")
        for n, s in side.items():
            out.append(f"| {model} | {level} | {n} | {s['mpjpe_mm']:.2f} | {_ch(s['change'])} | {s['missing_pct']:.2f} |")
    out += ["", "## Diagnostics (part I, L3)", "",
            "| model | level | version | gated % | views dropped | outlier view weight | swap view weight | clean view weight | torso | arms | legs | head |",
            "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for k, c in summary["part1"].items():
        model, layout, level = k.split("|")
        if layout != "L3" or model.startswith("S3"):
            continue
        for a in MAIN_ARMS:
            x = c["arms"][a]
            out.append(f"| {model} | {level} | {a} | {x['gated_pct']:.1f} | {x['views_dropped']:.0f} | "
                       f"{_f(x['outlier_weight_median'])} | {_f(x['swap_weight_median'])} | {_f(x['clean_weight_median'])} | "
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
