"""
The helpers behind the camera-layout benchmark (tests/evaluate_layouts.py):
scale-free alignment, repeatable calibration, nested layouts, and the
summary statistics. The benchmark itself is run by hand, like
tests/evaluate_synthetic.py.
"""
import numpy as np
import pytest

from mocap_pipeline.stage2_reconstruct import calibrate
from tests import evaluate_layouts
from tests.synthetic_scene import (REALISTIC, Noise, Routine, Scene, aligned_mpjpe, seed_calibration,
                                   similarity_aligned_mpjpe)

TINY = Routine(stand_s=2.0, walk_s=3.0, perform_s=1.0)


def _rotation(axis, deg):
    axis = np.asarray(axis, float) / np.linalg.norm(axis)
    a = np.radians(deg)
    K = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
    return np.eye(3) + np.sin(a) * K + (1 - np.cos(a)) * K @ K


def test_similarity_alignment_removes_scale_that_rigid_alignment_keeps():
    truth = Scene(routine=TINY).truth()
    copy = 1.004 * truth @ _rotation((0.3, 1.0, 0.2), 25).T + np.array([0.4, -0.1, 2.0])
    err, scale = similarity_aligned_mpjpe(copy, truth)
    assert err < 1e-9
    assert scale == pytest.approx(1 / 1.004, rel=1e-4)        # the factor that maps the estimate onto the truth
    rigid, _, _ = aligned_mpjpe(copy, truth)
    assert rigid > 1e-3                                        # a 0.4% scale error is millimetres to rigid alignment


def test_similarity_alignment_ignores_missing_joints():
    truth = Scene(routine=TINY).truth()
    copy = 0.99 * truth.copy()
    copy[5, 3] = np.nan
    copy[10:20, 7] = np.nan
    err, scale = similarity_aligned_mpjpe(copy, truth)
    assert err < 1e-9 and scale == pytest.approx(1 / 0.99, rel=1e-6)


def test_realistic_noise_is_defined_once():
    from tests import evaluate_synthetic, test_desktop_tester, test_metrics, test_synthetic_pipeline
    for module in (evaluate_synthetic, test_desktop_tester, test_metrics, test_synthetic_pipeline):
        assert module.REALISTIC is REALISTIC
    assert REALISTIC == Noise(pixel_sigma=1.5, dropout=0.02, outlier=0.005)


def test_seeded_calibration_is_repeatable():
    scene = Scene(routine=TINY, noise=REALISTIC)
    kps = scene.synced_keypoints()
    rigs = []
    for _ in range(2):
        np.random.seed(12345)            # whatever ran before
        np.random.random(17)
        seed_calibration(3)
        rigs.append(calibrate.calibrate_rig(kps))
    for a, b in zip(rigs[0].cameras, rigs[1].cameras):
        np.testing.assert_array_equal(a.R, b.R)
        np.testing.assert_array_equal(a.t, b.t)


def test_nested_layouts_give_the_shared_phones_the_same_view():
    small = Scene(routine=TINY, angles_deg=(0, -60, 60), noise=REALISTIC, seed=4)
    big = Scene(routine=TINY, angles_deg=(0, -60, 60, 30), noise=REALISTIC, seed=4)
    for a, b in zip(small.synced_keypoints(), big.synced_keypoints()):
        np.testing.assert_array_equal(a.points, b.points)
        np.testing.assert_array_equal(a.confidence, b.confidence)


def test_every_layout_is_distinct_and_keeps_the_outer_pair():
    seen = set()
    for name, angles in evaluate_layouts.LAYOUTS.items():
        key = frozenset(angles), angles[0]
        assert key not in seen, f"{name} repeats another layout"
        seen.add(key)
        if len(angles) >= 3:
            assert {-60, 60} <= set(angles), name


def test_bootstrap_range_covers_the_mean_and_shrinks_with_more_seeds():
    rng = np.random.default_rng(0)
    few = rng.normal(2.0, 1.0, 5)
    many = rng.normal(2.0, 1.0, 200)
    lo, hi = evaluate_layouts.bootstrap_range(few)
    assert lo < few.mean() < hi
    lo2, hi2 = evaluate_layouts.bootstrap_range(many)
    assert lo2 < 2.0 < hi2
    assert hi2 - lo2 < hi - lo
    assert evaluate_layouts.bootstrap_range(np.array([1.5])) == (1.5, 1.5)


def test_paired_difference_uses_only_joints_both_runs_kept():
    a = np.array([[1.0, 2.0, np.nan], [1.0, 1.0, 1.0]])
    b = np.array([[0.5, np.nan, 3.0], [1.0, 1.0, 1.0]])
    # common entries: a = 1, 1, 1, 1 (mean 1.0) and b = 0.5, 1, 1, 1 (mean 0.875)
    assert evaluate_layouts.common_mean_difference(a, b) == pytest.approx(0.875 - 1.0)


def test_one_run_reports_every_number():
    m, arrays = evaluate_layouts.run_one("N3", "realistic", 0, TINY)
    for key in ("tri_mm", "tri_median_mm", "tri_p95_mm", "tri_missing_pct", "shape_mm", "scale_err_pct",
                "aligned_mm", "frame_mm", "rot_deg", "shift_cm", "height_cm", "calib_px", "cam_cm",
                "missing_pct", "tri_torso_mm", "tri_arms_mm", "tri_legs_mm", "tri_head_mm"):
        assert key in m and np.isfinite(m[key]), key
    assert m["tri_mm"] < m["aligned_mm"] + 5          # triangulation on the true cameras is not worse than calibrated
    assert set(arrays) == {"tri_err", "shape_err"}
