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
TRIANGULATION_MIN_CONFIDENCE are ignored; as in triangulate.py, a NaN score
is not below it, so that view is kept, and a weighted option gives it
weight 1), the rule that a joint needs two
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

Robust reweighting works per axis: each view's x row and y row get their own
Huber (or Cauchy) weight from that axis's reprojection error, the textbook
one-dimensional case. The threshold is tune * s for each camera, with tune
= 1.345 (MathWorks robustfit and statsmodels HuberT defaults: about 95%
efficient under Gaussian error) and s an estimate of the camera's pixel
noise per axis: MAD / 0.6745 of its signed x and y residuals after a first
pass over all the points passed in, a fit in pixels (equal weights, with
the depth correction). A fit absorbs part of the noise, and not evenly: a
row with leverage h (its diagonal entry of the fit's hat matrix,
J (J'J)^-1 J' with J the pixel Jacobian of the joint's rows) keeps only
1 - h of its noise variance, and a near phone's rows have less leverage than
a far phone's. So each residual is divided by sqrt(1 - h) (the internally
studentized residual), and only joints seen by 3 or more cameras are used:
a 2-view fit leaves 1 degree of freedom in 4, far too little to read the
noise from. A camera with fewer than
MIN_NOISE_SAMPLES such residuals gets no estimate and is not reweighted;
when no camera has one (two phones), robust reweighting is skipped and
Result.robust_skipped says so (the depth correction still applies). A
fixed threshold_px needs no estimate. The leverage correction is standard
least-squares reasoning (the residual covariance is variance x (I - hat
matrix)); we have not read a source that applies it to triangulation. A
single factor sqrt(2n / (2n - 3)) per joint, tried first, is right only
when every phone is at the same distance. One s per camera rather than per point (three or four views
are too few for a median) is our choice, not the sources'.

The correction assumes every view of a joint has the same noise. When they
do not (the uneven score models S1 and S2), the equal-weight first fit
spreads a noisy view's error onto the other views' residuals, so each
phone's estimate follows roughly the average noise across the views of its
joints, not its own typical view: 1.15 to 1.5 times each phone's typical
noise under S1 and S2 in our checks (2026-11-16), so C and D then cut off at
about 1.55 to 2.0 times the typical noise rather than 1.345. The experiment
report prints each phone's estimate next to its true noise and reruns C and
D with the true noise (Options.noise_px) to show how much this moves them.

A joint whose phones are almost in the same place has its depth set mostly
by noise, and its residuals then overstate the noise; the first fit can
even land behind the cameras (phones at 0 and plus or minus 0.5 degrees,
4 m, 3 px: estimate about 100 px). Such joints are left out of the
estimate: the widest angle between two of the joint's sight lines (the
rays through its observed pixels) must be at least MIN_RAY_ANGLE_DEG. The
angle comes from the observations, not from the fit, so a fit that went
wrong cannot pass it. The floor comes from a sweep of three phones at 0 and
plus or minus a degrees, 4 m, 2026-11-16: the estimate stays within 5% of
its wide-spread value down to a = 0.4 (widest angle about 0.8 degrees) at
1.5 px and down to a = 1.5 (about 3 degrees) at 3 px; 5 degrees leaves a
margin over both, and every joint seen by 3 phones on the experiment's
layouts is far wider (cameras 40 degrees or more apart).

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
MIN_NOISE_SAMPLES = 20    # residuals (x and y counted apart) a camera needs for its noise estimate
NOISE_FIT_ROUNDS = 5      # depth-correction rounds of the first pass that the noise is read from
MIN_RAY_ANGLE_DEG = 5.0   # widest angle between a joint's sight lines for it to enter the noise estimate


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
    noise_px          a given pixel noise per camera instead of the estimate
                      (threshold = tune * noise_px[i]); the experiment uses
                      it for the true-noise settings check
    depth_correction  rescale each view by focal length / depth (Hartley and
                      Sturm), so views are compared in pixels
    """
    weights: str = "none"
    drop_worst: bool = True
    robust: str = "none"
    robust_rounds: int = 5
    tune: float = HUBER_TUNE
    threshold_px: float | None = None
    noise_px: tuple[float, ...] | None = None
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
        if self.noise_px is not None:
            if self.robust == "none":
                raise ValueError("noise_px sets a robust threshold; choose a robust loss")
            if self.threshold_px is not None:
                raise ValueError("give noise_px or threshold_px, not both")
            if not all(np.isfinite(v) and v > 0 for v in self.noise_px):
                raise ValueError(f"noise_px must be finite and positive, got {self.noise_px!r}")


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
    robust_weight: np.ndarray       # mean of the two axis weights below, 0 where not used
    robust_weight_axes: np.ndarray  # (n_cams, n_points, 2) robust weight of the x and y rows at the
                                    # final points (1 when not robust), 0 where not used
    residual_px: np.ndarray         # final reprojection error in pixels, NaN where not used
    mean_error_px: np.ndarray       # (n_points,) mean over used views, NaN under 2 views
    failed: np.ndarray              # (n_points,) dropped by the final check or too few views
    views_dropped: int = 0
    noise_scale_px: list = field(default_factory=list)     # per camera, robust options only; None: no estimate
    threshold_px: list = field(default_factory=list)       # per camera, robust options only; None: not reweighted
    robust_skipped: bool = False    # robust option asked for, but no camera had a noise estimate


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
    points, NaN where missing; row_weight (n_cams, N) for both of a view's
    rows, or (n_cams, N, 2) for its x row and y row apart; a view counts only
    if both its weights are finite and above 0. Returns (N, 3), NaN where
    fewer than two views have weight.
    """
    n_cams, n = norm.shape[:2]
    row_weight = np.asarray(row_weight, float)
    if row_weight.ndim == 2:
        row_weight = np.repeat(row_weight[..., None], 2, axis=-1)
    ok = np.isfinite(norm[..., 0]) & np.all(np.isfinite(row_weight) & (row_weight > 0), axis=-1)
    w = np.where(ok[..., None], row_weight, 0.0)
    x = np.where(ok, norm[..., 0], 0.0)
    y = np.where(ok, norm[..., 1], 0.0)
    # rows (n_cams, N, 2, 4): x * M[2] - M[0] and y * M[2] - M[1]
    rx = x[..., None] * M[:, None, 2, :] - M[:, None, 0, :]
    ry = y[..., None] * M[:, None, 2, :] - M[:, None, 1, :]
    A = np.stack([rx, ry], axis=2) * w[..., None]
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


def _pixel_jacobian(points3d: np.ndarray, cameras: list[Camera]) -> np.ndarray:
    """(n_cams, N, 2, 3): d(pixel x, pixel y) / d(X, Y, Z) of each camera at each point."""
    n = len(points3d)
    J = np.zeros((len(cameras), n, 2, 3))
    with np.errstate(invalid="ignore", divide="ignore"):
        for i, c in enumerate(cameras):
            R, K = np.asarray(c.R, float), np.asarray(c.K, float)
            Xc = points3d @ R.T + np.asarray(c.t, float)
            z = Xc[:, 2:3]
            dx = (R[0][None, :] - Xc[:, 0:1] / z * R[2][None, :]) / z      # d(x/z)/dX
            dy = (R[1][None, :] - Xc[:, 1:2] / z * R[2][None, :]) / z      # d(y/z)/dX
            J[i, :, 0, :] = K[0, 0] * dx + K[0, 1] * dy
            J[i, :, 1, :] = K[1, 1] * dy
    return J


def _leverage(points3d: np.ndarray, used: np.ndarray, cameras: list[Camera]) -> np.ndarray:
    """
    Leverage of each view's x and y row (n_cams, N, 2) in an equal-weight
    pixel fit of each point: the diagonal of J (J'J)^-1 J', with J the 2 x 3
    pixel Jacobians of the views in used, at points3d. 0 where not used or
    where the point cannot be fitted (fewer than 2 views, or J'J singular).
    """
    J = _pixel_jacobian(points3d, cameras)
    J = np.where(used[..., None, None] & np.isfinite(J), J, 0.0)
    JtJ = np.einsum("cnka,cnkb->nab", J, J)
    ok = (used.sum(axis=0) >= 2) & (np.abs(np.linalg.det(JtJ)) > 1e-12 * np.einsum("naa->n", JtJ) ** 3)
    inv = np.zeros_like(JtJ)
    inv[ok] = np.linalg.inv(JtJ[ok])
    h = np.einsum("cnka,nab,cnkb->cnk", J, inv, J)
    return np.where(used[..., None] & ok[None, :, None], h, 0.0)


def _ray_angle_deg(points: np.ndarray, used: np.ndarray, cameras: list[Camera]) -> np.ndarray:
    """
    (N,) the widest angle in degrees between the sight lines (world-frame rays
    through the observed pixels) of any two views in used; 0 with fewer than
    2 views.
    """
    n_cams, n = used.shape
    rays = np.zeros((n_cams, n, 3))
    for i, c in enumerate(cameras):
        K, R = np.asarray(c.K, float), np.asarray(c.R, float)
        h = np.concatenate([np.nan_to_num(points[i]), np.ones((n, 1))], axis=1)
        d = np.linalg.solve(K, h.T).T @ R                       # R' K^-1 [u, v, 1], as rows
        rays[i] = d / np.linalg.norm(d, axis=1, keepdims=True)
    widest = np.zeros(n)
    for i in range(n_cams):
        for j in range(i + 1, n_cams):
            cos = np.clip(np.einsum("na,na->n", rays[i], rays[j]), -1.0, 1.0)
            widest = np.where(used[i] & used[j], np.maximum(widest, np.degrees(np.arccos(cos))), widest)
    return widest


def _noise_scale(r: np.ndarray, used: np.ndarray, h: np.ndarray) -> list:
    """
    Per camera: the pixel noise per axis, from signed residuals r (n_cams,
    N, 2) of an equal-weight pixel fit, each divided by sqrt(1 - its
    leverage h), taken from joints seen by 3 or more cameras (see the module
    docstring). None where a camera has fewer than MIN_NOISE_SAMPLES.
    """
    n = used.sum(axis=0)
    with np.errstate(invalid="ignore", divide="ignore"):
        studentized = r / np.sqrt(1.0 - h)
    out = []
    for i in range(r.shape[0]):
        keep = used[i] & (n >= 3) & (h[i] > 0).all(axis=-1)
        v = studentized[i][keep].ravel()
        v = v[np.isfinite(v)]
        out.append(float(np.median(np.abs(v - np.median(v))) / MAD_TO_SIGMA) if v.size >= MIN_NOISE_SAMPLES else None)
    return out


def _mean_error(err: np.ndarray) -> np.ndarray:
    """Mean over the views present; NaN under two views (as aniposelib's mean=True)."""
    n = np.sum(np.isfinite(err), axis=0)
    with np.errstate(invalid="ignore", divide="ignore"):
        m = np.nansum(err, axis=0) / n
    return np.where(n >= 2, m, np.nan)


def _robust_weight(err, k, loss):
    """IRLS weights: Huber min(1, k / e), Cauchy 1 / (1 + (e / k)^2); 0 where e is NaN."""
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
    # as triangulate.py: confidence < the gate, so a NaN score is not gated
    gated = has_point & (confidence < options.min_confidence)
    points[gated] = np.nan
    used = has_point & ~gated

    if options.weights == "none":
        base = np.ones((n_cams, n))
    else:
        # a view with no score (NaN) passed the gate as today; with nothing to scale it by it counts fully
        base = np.clip(np.nan_to_num(confidence, nan=1.0), 0.0, None) ** (2 if options.weights == "confidence_squared" else 1)
    base = np.where(used, base, 0.0)

    M = _extrinsics(cameras)
    norm = _normalise(points, cameras)
    focal = _focal(cameras)[:, None]
    robust_axes = np.repeat(np.where(used, 1.0, 0.0)[..., None], 2, axis=-1)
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
    robust_skipped = False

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
        if options.threshold_px is not None:
            thresholds = [float(options.threshold_px)] * n_cams
        elif options.noise_px is not None:
            if len(options.noise_px) != n_cams:
                raise ValueError(f"noise_px has {len(options.noise_px)} values for {n_cams} cameras")
            noise_scale = [float(v) for v in options.noise_px]
            thresholds = [options.tune * s for s in noise_scale]
        else:
            # an equal-weight fit in pixels: plain DLT, then rows rescaled by focal length / depth
            first = _solve(norm, np.where(used, 1.0, 0.0), M)
            for _ in range(NOISE_FIT_ROUNDS):
                _, depth = project(first, cameras)
                with np.errstate(divide="ignore", invalid="ignore"):
                    first = _solve(norm, np.where(used, focal / np.abs(depth), 0.0), M)
            r, _, _ = _residuals(first, points, used, cameras)
            # joints whose sight lines are nearly parallel leave the estimate (module docstring)
            wide = _ray_angle_deg(points, used, cameras) >= MIN_RAY_ANGLE_DEG
            noise_scale = _noise_scale(r, used & wide[None, :], _leverage(first, used, cameras))
            thresholds = [None if s is None else options.tune * s for s in noise_scale]
            robust_skipped = all(t is None for t in thresholds)
        # a camera with no threshold is not reweighted (infinite threshold: every weight 1)
        k = np.array([np.inf if t is None else t for t in thresholds], float)[:, None, None]

        def irls(cols, mask):
            """Reweighting rounds for the points cols, from a fresh start on the views in mask."""
            nm, pt, b = norm[:, cols], points[:, cols], base[:, cols]
            q = _solve(nm, np.where(mask, b, 0.0), M)
            for _ in range(rounds):
                rr, _, depth = _residuals(q, pt, mask, cameras)
                w_axes = _robust_weight(np.abs(rr), k, options.robust)
                row = b[..., None] * np.sqrt(w_axes)
                if options.depth_correction:
                    with np.errstate(divide="ignore", invalid="ignore"):
                        row = row * (focal / np.abs(depth))[..., None]
                q = _solve(nm, np.where(mask[..., None], row, 0.0), M)
            return q

        p3 = irls(slice(None), used)
        # a view still over the limit after reweighting is dropped by today's rule (worst first, only
        # while the joint keeps more than 2 views), and the joint is solved again from a fresh start
        # without it, so neither its weights nor its depth factors carry over: a monotone loss such as
        # Huber never takes a gross outlier's pull to zero, and a dropped view should not shape the
        # answer. Keeping today's floor of 2 views means a robust option never loses a joint that
        # today's method would keep for that reason alone.
        for _ in range(n_cams - 2):
            _, err, _ = _residuals(p3, points, used, cameras)
            bad = (np.nanmax(np.nan_to_num(err, nan=-1.0), axis=0) > options.max_error_px) & (used.sum(axis=0) > 2)
            if not bad.any():
                break
            worst = np.nanargmax(np.nan_to_num(err[:, bad], nan=-1.0), axis=0)
            views_dropped += int(bad.sum())
            used = used.copy()
            used[worst, np.flatnonzero(bad)] = False
            cols = np.flatnonzero(bad)
            p3[cols] = irls(cols, used[:, cols])
        # the weights reported are those the final points give, so they describe the final answer
        rr, _, _ = _residuals(p3, points, used, cameras)
        robust_axes = _robust_weight(np.abs(rr), k, options.robust)

    _, err, _ = _residuals(p3, points, used, cameras)
    mean_err = _mean_error(err)
    failed = ~(mean_err < options.max_error_px)
    p3 = p3.copy()
    p3[failed] = np.nan
    num_views = used.sum(axis=0)
    num_views[failed] = 0
    return Result(points3d=p3, num_views=num_views, used=used, gated=gated,
                  base_weight=np.where(used, base, 0.0),
                  robust_weight=np.where(used, robust_axes.mean(axis=-1), 0.0),
                  robust_weight_axes=np.where(used[..., None], robust_axes, 0.0),
                  residual_px=np.where(used, err, np.nan), mean_error_px=mean_err, failed=failed,
                  views_dropped=views_dropped, noise_scale_px=noise_scale, threshold_px=thresholds,
                  robust_skipped=robust_skipped)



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
