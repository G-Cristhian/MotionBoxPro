"""
Do more phones help? Run the synthetic scene under many camera layouts and many random draws,
and report each kind of error on its own, with its spread across draws.

    cd backend
    python -m tests.evaluate_layouts --quick         # a few layouts and seeds, about a minute
    python -m tests.evaluate_layouts                 # the full matrix, about 20 to 30 minutes
    python -m tests.evaluate_layouts --out DIR       # somewhere other than backend/output/layouts-<time>/

Why a separate benchmark (tests/evaluate_synthetic.py stays as it is): that one prints one row per
layout from one random draw, its "aligned" error keeps the take's single scale error, and its 3 and
4 phone layouts are not like for like. This one fixes all three.

Errors, kept apart (all in millimetres unless named otherwise):
  tri_*      triangulation alone, on the true cameras: no calibration, scale or floor. Pure per-joint
             error. Mean, median, 95th percentile, by joint group, and the share of joints missing.
  shape_mm   after calibration, scale and floor, compared with the truth after the best alignment
             that may rotate, shift AND rescale: the shape error alone.
  scale_err_pct  the take's one scale error, in percent (positive: the result came out too big).
  aligned_mm today's "aligned" number (rotate and shift only, so it carries the scale error), kept
             so results can be compared with evaluate_synthetic.py.
  frame_mm, rot_deg, shift_cm   error in the pipeline's own world frame and the rotation and shift
             the alignment needed: dominated by where the floor origin lands (issue #82).
  height_cm, calib_px, cam_cm, missing_pct   as in evaluate_synthetic.py.

Layouts keep the outer pair at -60 and 60 degrees. The N family adds one phone at a time to the
same take (each phone's noise is drawn from its own stream, so the shared phones see exactly the
same thing). The E family spaces the phones evenly. C3 and C4 move camera 0, which sets the
pipeline's forward axis, to -60 degrees, to see whether the frame rotation follows it.

Each draw (seed) fixes both the detector noise and the calibration's random choices, so every
number here is repeatable. Comparisons between layouts are paired on the same seed, and computed
on the joints both layouts kept, so a layout cannot look better by losing hard joints. Ranges are
95% bootstrap ranges over seeds. There is no pass/fail line: the report says what was measured.

Results: results.jsonl (one line per run, written as each run finishes, so an interrupted run
loses little and --resume carries on), errors.npz (per-joint errors, for the paired comparisons)
and report.md, all in the output folder.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import multiprocessing as mp
import os
import sys
import time
import warnings
from pathlib import Path

import numpy as np

# One numeric thread per worker process: four workers on six cores (the machine-load rule).
for _var in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ.setdefault(_var, "1")

from mocap_pipeline.joints import JOINT_INDEX  # noqa: E402
from mocap_pipeline.run_pipeline import OUTPUT_DIR  # noqa: E402
from mocap_pipeline.stage2_reconstruct import triangulate  # noqa: E402
from tests.evaluate_synthetic import measure, run_stage2  # noqa: E402
from tests.synthetic_scene import REALISTIC, Noise, Routine, Scene, joint_errors, similarity_align  # noqa: E402

LAYOUTS = {
    "P2": (-60, 60),                        # two phones, the outer pair alone
    "P2-35": (-35, 35),                     # two phones, evaluate_synthetic's layout
    "N3": (0, -60, 60),                     # the protocol's three phones (also the even 3)
    "N4": (0, -60, 60, 30),
    "N5": (0, -60, 60, 30, -30),            # same positions as an even 5
    "N6": (0, -60, 60, 30, -30, 15),
    "E4": (-20, -60, 20, 60),
    "E6": (-12, -60, -36, 12, 36, 60),
    "C3": (-60, 0, 60),                     # N3 with camera 0 at -60
    "C4": (-60, -20, 20, 60),               # E4 with camera 0 at -60
}

NOISE = {
    "none": Noise(),
    "realistic": REALISTIC,
    "harsh": Noise(pixel_sigma=3.0, dropout=0.02, outlier=0.005),
}

# Paired comparisons the report makes: (first, second, what it answers)
COMPARISONS = [
    ("P2", "N3", "two phones, then a third straight ahead"),
    ("N3", "N4", "one more phone (at 30)"),
    ("N4", "N5", "one more phone (at -30)"),
    ("N5", "N6", "one more phone (at 15)"),
    ("N3", "E4", "three phones against four evenly spaced"),
    ("E4", "E6", "four evenly spaced against six"),
    ("N3", "C3", "camera 0 straight ahead against at -60 (same phones)"),
    ("E4", "C4", "camera 0 at -20 against at -60 (same phones)"),
]

GROUPS = {
    "head": ["NOSE", "EYE", "EAR", "MOUTH"],
    "torso": ["SHOULDER", "HIP"],
    "arms": ["ELBOW", "WRIST", "PINKY", "INDEX", "THUMB"],
    "legs": ["KNEE", "ANKLE", "HEEL", "FOOT_INDEX"],
}


def _group_indices(words):
    return sorted(i for name, i in JOINT_INDEX.items()
                  if any(w in name for w in words) and not (words == GROUPS["arms"] and "FOOT_INDEX" in name))


GROUP_INDEX = {g: _group_indices(w) for g, w in GROUPS.items()}

FULL = Routine()
QUICK = Routine(stand_s=2.0, walk_s=6.0, perform_s=3.0)


# ---- one run -------------------------------------------------------------------------------

def run_one(layout: str, noise: str, seed: int, routine: Routine):
    """Every number for one layout, noise level and seed. Returns (scalars, per-joint error arrays)."""
    scene = Scene(routine=routine, angles_deg=LAYOUTS[layout], noise=NOISE[noise], seed=seed)

    # triangulation alone, on the exact cameras, in the scene's own frame
    kps = scene.synced_keypoints()
    tri = triangulate.triangulate_sequence(kps, scene.rig())
    tri_err = joint_errors(tri.points, scene.truth()) * 1000
    m = {
        "tri_mm": float(np.nanmean(tri_err)),
        "tri_median_mm": float(np.nanmedian(tri_err)),
        "tri_p95_mm": float(np.nanpercentile(tri_err, 95)),
        "tri_missing_pct": float(np.isnan(tri_err).mean() * 100),
    }
    for g, idx in GROUP_INDEX.items():
        m[f"tri_{g}_mm"] = float(np.nanmean(tri_err[:, idx]))

    # the whole of stage 2, calibrated from the performer, with this seed's calibration draws
    pose, rig = run_stage2(scene, calibration_seed=seed)
    m.update(measure(scene, pose, rig))
    truth = scene.truth_in_pipeline_frame()
    s, R, t = similarity_align(pose.points, truth)
    shape_err = joint_errors(s * pose.points @ R.T + t, truth) * 1000
    m["shape_mm"] = float(np.nanmean(shape_err))
    m["scale_err_pct"] = (1.0 / s - 1.0) * 100
    return m, {"tri_err": tri_err.astype(np.float32), "shape_err": shape_err.astype(np.float32)}


def _worker(job):
    layout, noise, seed, quick = job
    warnings.filterwarnings("ignore")
    t0 = time.time()
    try:
        m, arrays = run_one(layout, noise, seed, QUICK if quick else FULL)
    except Exception as e:  # one failed calibration must not lose the rest of the matrix
        return job, {"error": f"{type(e).__name__}: {e}"}, None, time.time() - t0
    return job, m, arrays, time.time() - t0


# ---- statistics ----------------------------------------------------------------------------

def bootstrap_range(values, n_boot: int = 10000, seed: int = 0):
    """95% bootstrap range of the mean (percentile method)."""
    v = np.asarray(values, float)
    v = v[np.isfinite(v)]
    if len(v) == 0:
        return (float("nan"), float("nan"))
    if len(v) == 1:
        return (float(v[0]), float(v[0]))
    rng = np.random.default_rng(seed)
    means = v[rng.integers(0, len(v), (n_boot, len(v)))].mean(axis=1)
    return float(np.percentile(means, 2.5)), float(np.percentile(means, 97.5))


def common_mean_difference(a, b):
    """Mean of b minus mean of a, over the entries both have (joints both runs kept)."""
    a, b = np.asarray(a, float), np.asarray(b, float)
    ok = np.isfinite(a) & np.isfinite(b)
    return float(b[ok].mean() - a[ok].mean())


# ---- the matrix ----------------------------------------------------------------------------

def jobs_for(quick: bool):
    if quick:
        layouts = ["P2", "N3", "N4", "C3"]
        seeds = {"none": 1, "realistic": 3, "harsh": 0}
    else:
        layouts = list(LAYOUTS)
        seeds = {"none": 5, "realistic": 20, "harsh": 20}
    return [(lay, noise, s, quick) for noise, n in seeds.items() for lay in layouts for s in range(n)]


def key_of(job):
    layout, noise, seed, _ = job
    return f"{layout}|{noise}|{seed}"


def run_matrix(out: Path, quick: bool, workers: int, resume: bool):
    out.mkdir(parents=True, exist_ok=True)
    results_path, arrays_dir = out / "results.jsonl", out / "errors"
    arrays_dir.mkdir(exist_ok=True)
    done = {}
    if resume and results_path.exists():
        for line in results_path.read_text().splitlines():
            r = json.loads(line)
            if "error" not in r["metrics"] and (arrays_dir / f"{r['key'].replace('|', '_')}.npz").exists():
                done[r["key"]] = r
    jobs = [j for j in jobs_for(quick) if key_of(j) not in done]
    print(f"{len(done)} runs already done, {len(jobs)} to go, {workers} worker processes", flush=True)
    t_start = time.time()
    with open(results_path, "a") as fh, mp.get_context("spawn").Pool(workers) as pool:
        for i, (job, m, arrays, secs) in enumerate(pool.imap_unordered(_worker, jobs), 1):
            k = key_of(job)
            rec = {"key": k, "layout": job[0], "noise": job[1], "seed": job[2], "seconds": round(secs, 2),
                   "metrics": m}
            fh.write(json.dumps(rec) + "\n")
            fh.flush()
            if arrays is not None:
                np.savez_compressed(arrays_dir / f"{k.replace('|', '_')}.npz", **arrays)
            done[k] = rec                    # failures too, so the report lists them
            status = m.get("error", f"tri {m['tri_mm']:.1f} mm, shape {m['shape_mm']:.1f} mm") if m else "?"
            print(f"[{i}/{len(jobs)}] {k}: {status} ({secs:.0f} s, {time.time() - t_start:.0f} s elapsed)",
                  flush=True)
    return done


def load_arrays(out: Path, key: str):
    with np.load(out / "errors" / f"{key.replace('|', '_')}.npz") as z:
        return {k: z[k] for k in z.files}


# ---- the report ----------------------------------------------------------------------------

SUMMARY_COLUMNS = [
    ("tri_mm", "triangulation, true cameras (mm)", 1),
    ("tri_p95_mm", "its 95th percentile (mm)", 1),
    ("tri_missing_pct", "missing, true cameras (%)", 3),
    ("shape_mm", "shape after calibration (mm)", 1),
    ("scale_err_pct", "scale error (%)", 2),
    ("aligned_mm", "old 'aligned' (mm)", 1),
    ("rot_deg", "frame rotation (deg)", 2),
    ("frame_mm", "in frame (mm, #82)", 0),
    ("height_cm", "height error (cm)", 1),
    ("calib_px", "calibration error (px)", 2),
    ("missing_pct", "missing after stage 2 (%)", 3),
]


def _fmt(values, decimals):
    v = np.asarray(values, float)
    v = v[np.isfinite(v)]
    if len(v) == 0:
        return "n/a"
    lo, hi = bootstrap_range(v)
    if len(v) == 1:
        return f"{v[0]:.{decimals}f}"
    return f"{v.mean():.{decimals}f} [{lo:.{decimals}f}, {hi:.{decimals}f}]"


def write_report(out: Path, done: dict, quick: bool) -> str:
    by = {}
    failures = []
    for r in done.values():
        if "error" in r["metrics"]:
            failures.append(r)
            continue
        by.setdefault((r["layout"], r["noise"]), []).append(r)
    lines = [f"# Camera-layout benchmark, {dt.datetime.now().strftime('%Y-%m-%d %H:%M')}", "",
             f"Routine: {'short (2 + 6 + 3 s)' if quick else 'full protocol (3 + 12 + 10 s)'}. "
             "Every cell: mean over seeds, then the 95% bootstrap range of that mean in brackets. "
             "No pass/fail line; read the ranges.", ""]
    for noise in NOISE:
        cells = [(lay, by[(lay, noise)]) for lay in LAYOUTS if (lay, noise) in by]
        if not cells:
            continue
        lines += [f"## Noise: {noise} ({NOISE[noise]})", "",
                  "| layout | angles | seeds | " + " | ".join(c[1] for c in SUMMARY_COLUMNS) + " |",
                  "|" + "---|" * (3 + len(SUMMARY_COLUMNS))]
        for lay, rs in cells:
            row = [lay, " ".join(str(a) for a in LAYOUTS[lay]), str(len(rs))]
            row += [_fmt([r["metrics"][k] for r in rs], d) for k, _, d in SUMMARY_COLUMNS]
            lines.append("| " + " | ".join(row) + " |")
        lines.append("")

    lines += ["## Paired comparisons (second minus first, same seeds)", "",
              "Triangulation and shape differences are over the joints both layouts kept. "
              "Negative means the second layout's error is lower. "
              "'Range includes 0' means these seeds cannot tell the two apart.", "",
              "| noise | first | second | question | seeds | triangulation diff (mm) | shape diff (mm) "
              "| scale error diff (pct points) | frame rotation diff (deg) | range includes 0 (tri / shape) |",
              "|---|---|---|---|---|---|---|---|---|---|"]
    for noise in NOISE:
        for a, b, question in COMPARISONS:
            ra = {r["seed"]: r for r in by.get((a, noise), [])}
            rb = {r["seed"]: r for r in by.get((b, noise), [])}
            seeds = sorted(set(ra) & set(rb))
            if not seeds:
                continue
            tri_d, shape_d, scale_d, rot_d = [], [], [], []
            for s in seeds:
                xa, xb = load_arrays(out, ra[s]["key"]), load_arrays(out, rb[s]["key"])
                tri_d.append(common_mean_difference(xa["tri_err"], xb["tri_err"]))
                shape_d.append(common_mean_difference(xa["shape_err"], xb["shape_err"]))
                scale_d.append(abs(rb[s]["metrics"]["scale_err_pct"]) - abs(ra[s]["metrics"]["scale_err_pct"]))
                rot_d.append(rb[s]["metrics"]["rot_deg"] - ra[s]["metrics"]["rot_deg"])

            def includes_zero(v):
                if len(v) < 2:
                    return "one seed"
                lo, hi = bootstrap_range(v)
                return "yes" if lo <= 0 <= hi else "no"
            lines.append(f"| {noise} | {a} | {b} | {question} | {len(seeds)} | {_fmt(tri_d, 2)} | {_fmt(shape_d, 2)} "
                         f"| {_fmt(scale_d, 3)} | {_fmt(rot_d, 2)} | {includes_zero(tri_d)} / {includes_zero(shape_d)} |")
    lines += ["", "Scale error diff compares sizes (absolute values): negative means the second layout's scale "
              "came out closer to the truth.", ""]
    if failures:
        lines += ["## Runs that failed", ""] + [f"- {r['key']}: {r['metrics']['error']}" for r in failures] + [""]
    seconds = [r["seconds"] for r in done.values()]
    lines += [f"{len(done)} runs, {sum(seconds) / 60:.0f} processor-minutes. Raw numbers: results.jsonl; "
              "per-joint errors: errors/.", ""]
    text = "\n".join(lines)
    (out / "report.md").write_text(text)
    return text


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--quick", action="store_true", help="four layouts, a few seeds, short routine")
    parser.add_argument("--workers", type=int, default=4, help="worker processes (default 4, the machine-load rule)")
    parser.add_argument("--out", help="output folder (default backend/output/layouts-<time>)")
    parser.add_argument("--resume", action="store_true", help="carry on in --out, skipping finished runs")
    parser.add_argument("--report-only", action="store_true", help="rewrite report.md from --out without running")
    args = parser.parse_args()
    if (args.resume or args.report_only) and not args.out:
        parser.error("--resume and --report-only need --out")
    out = Path(args.out) if args.out else Path(OUTPUT_DIR) / f"layouts-{dt.datetime.now():%Y%m%d-%H%M%S}"
    if args.report_only:
        done = {}
        for line in (out / "results.jsonl").read_text().splitlines():
            r = json.loads(line)
            done[r["key"]] = r
    else:
        done = run_matrix(out, args.quick, args.workers, args.resume)
    print(write_report(out, done, args.quick))
    print(f"\nwritten to {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
