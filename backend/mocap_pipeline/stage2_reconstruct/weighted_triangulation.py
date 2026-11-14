"""
Confidence-weighted and robust triangulation, for the D-004 experiment.

NOT USED BY THE PIPELINE. triangulate.py keeps today's method (unweighted
DLT through aniposelib, then dropping the worst view while it is more than
MAX_REPROJECTION_ERROR_PX off) until decision D-004 is made. This module
lets tests/evaluate_triangulation_weighting.py compare that method with the
alternatives on exactly the same data:

  A  today: plain DLT, drop the worst view while it is over the limit
  B  confidence-weighted DLT (weight = the clipped score, as Pose2Sim does),
     same drop loop
  C  robust: a few rounds of iteratively reweighted least squares on each
     view's reprojection error (Huber), with Hartley and Sturm's depth
     correction, instead of the drop loop
  D  B and C together

Every option shares today's confidence gate (views below
TRIANGULATION_MIN_CONFIDENCE are ignored), the rule that a joint needs two
views, and the final step that drops a joint still more than
MAX_REPROJECTION_ERROR_PX off. With weighting and reweighting off, the
result matches triangulate_sequence to well under a micrometre
(tests/test_weighted_triangulation.py checks it).

The DLT works in normalised image coordinates, as aniposelib does: each
view adds two rows, x * M[2] - M[0] and y * M[2] - M[1], with M = [R | t],
and the 3D point is the last right singular vector. A weight multiplies a
view's two rows, so in the least squares it counts squared.

Plain DLT minimises an algebraic error in which each view's pixel error is
scaled by its depth over its focal length, so a far phone counts more than
a near one. The depth correction (Hartley and Sturm 1997, "Triangulation",
section 5.2) rescales each view's rows by focal length / depth from the
previous estimate, which turns the algebraic error into pixels.

The robust threshold is tune * s for each camera, where s = MAD / 0.6745 of
that camera's signed x and y residuals after a first unweighted pass over
all the points passed in, and tune = 1.345 (MathWorks robustfit and
statsmodels HuberT defaults: about 95% efficient under Gaussian error).
Using per-axis residuals and one s per camera rather than per point (three
or four views are too few for a median) is our choice, not the sources'.

numpy only: no jax, no aniposelib, no OpenCV.
"""
from __future__ import annotations

from dataclasses import dataclass, field, replace

import numpy as np

from .. import config
from ..schemas import Camera, CameraRig, Keypoints2D, Pose3D

HUBER_TUNE = 1.345        # robustfit / statsmodels default for Huber
CAUCHY_TUNE = 2.385       # robustfit default for Cauchy
MAD_TO_SIGMA = 0.6745     # median absolute deviation of a unit Gaussian


@dataclass(frozen=True)
class Options:
    """
    weights           "none", "confidence" (the clipped score) or
                      "confidence_squared"
    drop_worst        today's loop: while a joint has more than 2 views and
                      its worst view is over max_error_px, drop that view and
                      solve again
    robust            "none", "huber" or "cauchy": iteratively reweighted
                      least squares on each view's reprojection error
    robust_rounds     rounds of reweighting (robust and/or depth correction)
    tune              robust threshold = tune * each camera's noise estimate
    threshold_px      a fixed robust threshold in pixels instead
    depth_correction  rescale each view by focal length / depth (Hartley and
                      Sturm), so views are compared in pixels
    """
    weights: str = "none"
    drop_worst: bool = True
    robust: str = "none"
    robust_rounds: int = 5
    tune: float = HUBER_TUNE
    threshold_px: float | None = None
    depth_correction: bool = False
    min_confidence: float = config.TRIANGULATION_MIN_CONFIDENCE
    max_error_px: float = config.MAX_REPROJECTION_ERROR_PX

    def __post_init__(self):
        if self.weights not in ("none", "confidence", "confidence_squared"):
            raise ValueError(f"unknown weights {self.weights!r}")
        if self.robust not in ("none", "huber", "cauchy"):
            raise ValueError(f"unknown robust loss {self.robust!r}")
        if self.robust != "none" and self.drop_worst:
            raise ValueError("robust reweighting replaces the drop-worst loop; switch drop_worst off")


_C = Options(drop_worst=False, robust="huber", depth_correction=True)
ARMS = {
    "A": Options(),
    "B": Options(weights="confidence"),
    "C": _C,
    "D": replace(_C, weights="confidence"),
}
# settings checks for the report's side table (true cameras only)
SIDE_CHECKS = {
    "A2 (A + depth correction)": Options(depth_correction=True),
    "D, half threshold": replace(ARMS["D"], tune=HUBER_TUNE / 2),
    "D, double threshold": replace(ARMS["D"], tune=HUBER_TUNE * 2),
    "D, fixed 5 px": replace(ARMS["D"], threshold_px=5.0),
    "D, Cauchy loss": replace(ARMS["D"], robust="cauchy", tune=CAUCHY_TUNE),
    "B, weight = score squared": Options(weights="confidence_squared"),
}


@dataclass
class Result:
    """Everything one call measured; arrays are (n_cams, n_points) unless noted."""
    points3d: np.ndarray            # (n_points, 3), NaN where the joint failed
    num_views: np.ndarray           # (n_points,) views used at the end, 0 where failed
    used: np.ndarray                # bool: view passed the gate and was not dropped
    gated: np.ndarray               # bool: view had a point but its confidence was under the gate
    base_weight: np.ndarray         # the confidence weight (1 when unweighted), 0 where not used
    robust_weight: np.ndarray       # final robust weight (1 when not robust), 0 where not used
    residual_px: np.ndarray         # final reprojection error in pixels, NaN where not used
    mean_error_px: np.ndarray       # (n_points,) mean over used views, NaN under 2 views
    failed: np.ndarray              # (n_points,) dropped by the final check or too few views
    views_dropped: int = 0
    noise_scale_px: list = field(default_factory=list)     # per camera, robust options only
    threshold_px: list = field(default_factory=list)       # per camera, robust options only


# ---- geometry ------------------------------------------------------------------------

def _extrinsics(cameras: list[Camera]) -> np.ndarray:
    """(n_cams, 3, 4) [R | t]."""
    return np.stack([np.hstack([np.asarray(c.R, float), np.asarray(c.t, float).reshape(3, 1)]) for c in cameras])


def _normalise(points: np.ndarray, cameras: list[Camera]) -> np.ndarray:
    """Pixels -> normalised image coordinates, K^-1 [u v 1] (pinhole, no distortion)."""
    out = np.empty_like(points, dtype=float)
    for i, c in enumerate(cameras):
        K = np.asarray(c.K, float)
        y = (points[i, :, 1] - K[1, 2]) / K[1, 1]
        x = (points[i, :, 0] - K[0, 2] - K[0, 1] * y) / K[0, 0]
        out[i, :, 0], out[i, :, 1] = x, y
    return out


def project(points3d: np.ndarray, cameras: list[Camera]) -> tuple[np.ndarray, np.ndarray]:
    """(n_points, 3) -> pixels (n_cams, n_points, 2) and depth (n_cams, n_points)."""
    pix, depth = [], []
    for c in cameras:
        X = points3d @ np.asarray(c.R, float).T + np.asarray(c.t, float)
        z = X[:, 2]
        with np.errstate(divide="ignore", invalid="ignore"):
            h = X @ np.asarray(c.K, float).T
            pix.append(h[:, :2] / h[:, 2:3])
        depth.append(z)
    return np.stack(pix), np.stack(depth)


def _focal(cameras: list[Camera]) -> np.ndarray:
    return np.array([(c.K[0][0] + c.K[1][1]) / 2 for c in cameras], dtype=float)


def _solve(norm: np.ndarray, row_weight: np.ndarray, M: np.ndarray) -> np.ndarray:
    """
    Weighted DLT for every point at once. norm (n_cams, N, 2) normalised
    points, NaN where missing; row_weight (n_cams, N), 0 to leave a view out.
    Returns (N, 3), NaN where fewer than two views have weight.
    """
    n_cams, n = norm.shape[:2]
    ok = np.isfinite(norm[..., 0]) & np.isfinite(row_weight) & (row_weight > 0)
    w = np.where(ok, row_weight, 0.0)
    x = np.where(ok, norm[..., 0], 0.0)
    y = np.where(ok, norm[..., 1], 0.0)
    # rows (n_cams, N, 2, 4): x * M[2] - M[0] and y * M[2] - M[1]
    rx = x[..., None] * M[:, None, 2, :] - M[:, None, 0, :]
    ry = y[..., None] * M[:, None, 2, :] - M[:, None, 1, :]
    A = np.stack([rx, ry], axis=2) * w[..., None, None]
    A = A.transpose(1, 0, 2, 3).reshape(n, 2 * n_cams, 4)
    out = np.full((n, 3), np.nan)
    good = ok.sum(axis=0) >= 2
    if good.any():
        _, _, vh = np.linalg.svd(A[good], full_matrices=True)
        h = vh[:, -1, :]
        with np.errstate(divide="ignore", invalid="ignore"):
            out[good] = h[:, :3] / h[:, 3:4]
    return out


def dlt(points: np.ndarray, cameras: list[Camera], weights: np.ndarray | None = None) -> np.ndarray:
    """
    Plain or weighted DLT: points (n_cams, N, 2) pixels, NaN where missing;
    weights (n_cams, N) multiply each view's rows (None = all 1). (N, 3).
    """
    points = np.asarray(points, float)
    w = np.ones(points.shape[:2]) if weights is None else np.asarray(weights, float)
    return _solve(_normalise(points, cameras), w, _extrinsics(cameras))


# ---- the methods -------------------------------------------------------------------

def _residuals(points3d, points, used, cameras):
    """Signed residuals (n_cams, N, 2), their norm, and depth; NaN where not used."""
    pix, depth = project(points3d, cameras)
    r = points - pix
    r[~used] = np.nan
    return r, np.linalg.norm(r, axis=-1), depth


def _mean_error(err: np.ndarray) -> np.ndarray:
    """Mean over the views present; NaN under two views (as aniposelib's mean=True)."""
    n = np.sum(np.isfinite(err), axis=0)
    with np.errstate(invalid="ignore", divide="ignore"):
        m = np.nansum(err, axis=0) / n
    return np.where(n >= 2, m, np.nan)


def _robust_weight(err, k, loss):
    """IRLS weights: Huber min(1, k / e), Cauchy 1 / (1 + (e / k)^2)."""
    with np.errstate(invalid="ignore", divide="ignore"):
        if loss == "huber":
            w = np.where(err <= k, 1.0, k / err)
        else:
            w = 1.0 / (1.0 + (err / k) ** 2)
    return np.where(np.isfinite(err), w, 0.0)


def triangulate_points(points: np.ndarray, confidence: np.ndarray, cameras: list[Camera],
                       options: Options = Options()) -> Result:
    """
    points (n_cams, N, 2) pixels with NaN where missing, confidence
    (n_cams, N). One call should hold a whole take: the robust noise
    estimate pools every point passed in.
    """
    points = np.asarray(points, float).copy()
    confidence = np.asarray(confidence, float)
    n_cams, n = points.shape[:2]
    has_point = np.isfinite(points[..., 0])
    gated = has_point & ~(confidence >= options.min_confidence)
    points[gated] = np.nan
    used = has_point & ~gated

    if options.weights == "none":
        base = np.ones((n_cams, n))
    else:
        base = np.clip(confidence, 0.0, None) ** (2 if options.weights == "confidence_squared" else 1)
    base = np.where(used, base, 0.0)

    M = _extrinsics(cameras)
    norm = _normalise(points, cameras)
    focal = _focal(cameras)[:, None]
    robust_w = np.where(used, 1.0, 0.0)
    rounds = options.robust_rounds if (options.robust != "none" or options.depth_correction) else 0

    def solve(row_weight, mask):
        """Solve with depth correction rounds if asked (robust rounds are done by the caller)."""
        p3 = _solve(norm, np.where(mask, row_weight, 0.0), M)
        if options.depth_correction and options.robust == "none":
            for _ in range(rounds):
                _, depth = project(p3, cameras)
                with np.errstate(divide="ignore", invalid="ignore"):
                    scale = focal / np.abs(depth)
                p3 = _solve(norm, np.where(mask, row_weight * scale, 0.0), M)
        return p3

    views_dropped = 0
    noise_scale, thresholds = [], []

    if options.robust == "none":
        p3 = solve(base, used)
        if options.drop_worst:
            # today's loop (triangulate.py): with 3+ cameras, a joint mis-detected in one camera is
            # fixed by leaving that view out
            for _ in range(n_cams - 2):
                _, err, _ = _residuals(p3, points, used, cameras)
                n_views = used.sum(axis=0)
                bad = (np.nanmax(np.nan_to_num(err, nan=-1.0), axis=0) > options.max_error_px) & (n_views > 2)
                if not bad.any():
                    break
                worst = np.nanargmax(np.nan_to_num(err[:, bad], nan=-1.0), axis=0)
                views_dropped += int(bad.sum())
                used = used.copy()
                used[worst, np.flatnonzero(bad)] = False
                # each point is solved on its own, so solving all and keeping the joints that lost a
                # view is the same as solving those joints alone (triangulate.py solves only them)
                p3[bad] = solve(base, used)[bad]
    else:
        # noise estimate per camera from a first unweighted pass
        first = _solve(norm, np.where(used, 1.0, 0.0), M)
        r, _, _ = _residuals(first, points, used, cameras)
        for i in range(n_cams):
            v = r[i][np.isfinite(r[i])]
            s = float(np.median(np.abs(v - np.median(v))) / MAD_TO_SIGMA) if v.size else float("nan")
            noise_scale.append(s)
            thresholds.append(options.threshold_px if options.threshold_px is not None else options.tune * s)
        k = np.asarray(thresholds, float)[:, None]

        p3 = _solve(norm, base, M)
        row = base
        for _ in range(rounds):
            _, err, depth = _residuals(p3, points, used, cameras)
            robust_w = np.where(used, _robust_weight(err, k, options.robust), 0.0)
            row = base * np.sqrt(robust_w)
            if options.depth_correction:
                with np.errstate(divide="ignore", invalid="ignore"):
                    row = row * focal / np.abs(depth)
            p3 = _solve(norm, np.where(used, row, 0.0), M)
        # a view still over the limit after reweighting is dropped by today's rule (worst first, only
        # while the joint keeps more than 2 views), and the joint is solved again without it: a
        # monotone loss such as Huber never takes a gross outlier's pull to zero, and a dropped view
        # should not shape the answer. Keeping today's floor of 2 views means a robust option never
        # loses a joint that today's method would keep for that reason alone.
        for _ in range(n_cams - 2):
            _, err, _ = _residuals(p3, points, used, cameras)
            bad = (np.nanmax(np.nan_to_num(err, nan=-1.0), axis=0) > options.max_error_px) & (used.sum(axis=0) > 2)
            if not bad.any():
                break
            worst = np.nanargmax(np.nan_to_num(err[:, bad], nan=-1.0), axis=0)
            views_dropped += int(bad.sum())
            used = used.copy()
            used[worst, np.flatnonzero(bad)] = False
            p3[bad] = _solve(norm, np.where(used, row, 0.0), M)[bad]

    _, err, _ = _residuals(p3, points, used, cameras)
    mean_err = _mean_error(err)
    failed = ~(mean_err < options.max_error_px)
    p3 = p3.copy()
    p3[failed] = np.nan
    num_views = used.sum(axis=0)
    num_views[failed] = 0
    return Result(points3d=p3, num_views=num_views, used=used, gated=gated,
                  base_weight=np.where(used, base, 0.0), robust_weight=np.where(used, robust_w, 0.0),
                  residual_px=np.where(used, err, np.nan), mean_error_px=mean_err, failed=failed,
                  views_dropped=views_dropped, noise_scale_px=noise_scale, threshold_px=thresholds)



def triangulate_sequence_weighted(keypoints: list[Keypoints2D], rig: CameraRig,
                                  options: Options = Options()) -> tuple[Pose3D, Result]:
    """triangulate.triangulate_sequence with the options above; also returns the full Result."""
    points = np.stack([kp.points for kp in keypoints])            # (n_cams, F, J, 2)
    confidence = np.stack([kp.confidence for kp in keypoints])    # (n_cams, F, J)
    n_cams, n_frames, n_joints, _ = points.shape
    result = triangulate_points(points.reshape(n_cams, -1, 2), confidence.reshape(n_cams, -1),
                                rig.cameras, options)
    pose = Pose3D(fps=keypoints[0].fps, points=result.points3d.reshape(n_frames, n_joints, 3),
                  num_views=result.num_views.reshape(n_frames, n_joints))
    return pose, result
