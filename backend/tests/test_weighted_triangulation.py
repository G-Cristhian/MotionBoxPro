"""
D-004 experiment: the synthetic scene's detector score models and the
weighted / robust triangulator (stage2_reconstruct/weighted_triangulation.py).

The plan is _share/work/CS472_Mocap/2026-11-08-triangulation-weighting-
experiment-plan.md, revised 2026-11-14 (not in the repo). The experiment
runner is tests/evaluate_triangulation_weighting.py.
"""
import numpy as np
import pytest
from scipy.stats import spearmanr

from mocap_pipeline.joints import JOINT_INDEX, MEDIAPIPE_JOINTS
from tests.synthetic_scene import MIRROR_JOINT, Noise, Routine, Scene, observe

SHORT = Routine(stand_s=2.0, walk_s=6.0, perform_s=3.0)
REALISTIC = Noise(pixel_sigma=1.5, dropout=0.02, outlier=0.005)


def _observe_all(scene, labels=False):
    """observe() for every camera of the scene, with labels if asked."""
    out = []
    pts3 = scene.truth()
    for i, cam in enumerate(scene.rig().cameras):
        lab = {} if labels else None
        px, conf = observe(pts3, cam, scene.width, scene.height, scene.noise, scene._rng(i),
                           extra_rng=scene._extra_rng(i), labels=lab)
        out.append((px, conf, lab))
    return out


# ---- slice 1: today's scene is unchanged ---------------------------------------------

@pytest.mark.parametrize("angles", [(0, -60, 60), (-35, 35), (-20, -65, 20, 65)])
@pytest.mark.parametrize("seed", [0, 3])
def test_new_options_switched_off_reproduce_todays_observations(angles, seed):
    """
    Noise with every new option explicitly at its off value draws exactly what
    Noise() with only today's fields draws, bit for bit, so seeded tests and
    benchmark rows do not move.
    """
    today = Scene(routine=SHORT, angles_deg=angles, noise=REALISTIC, seed=seed)
    off = Scene(routine=SHORT, angles_deg=angles, seed=seed,
                noise=Noise(pixel_sigma=1.5, dropout=0.02, outlier=0.005, spread_lognormal_sigma=0.0,
                            occlusion_gain=0.0, score_model="uniform", swap=0.0, outlier_low_score=0.0))
    for a, b in zip(today.synced_keypoints(), off.synced_keypoints()):
        np.testing.assert_array_equal(a.points, b.points)
        np.testing.assert_array_equal(a.confidence, b.confidence)


def test_new_options_do_not_shift_todays_draws():
    """Turning the score model on changes the scores but leaves dropouts and outliers where they were."""
    base = Scene(routine=SHORT, noise=REALISTIC, seed=1)
    scored = Scene(routine=SHORT, seed=1, noise=Noise(pixel_sigma=1.5, dropout=0.02, outlier=0.005,
                                                      score_model="spread", score_link=0.7))
    for a, b in zip(base.synced_keypoints(), scored.synced_keypoints()):
        np.testing.assert_array_equal(a.points, b.points)
        np.testing.assert_array_equal(a.confidence == 0, b.confidence == 0)
        assert not np.array_equal(a.confidence, b.confidence)


def test_distance_per_camera():
    scene = Scene(routine=SHORT, distance_m=(2.5, 4.0, 5.5))
    from tests.synthetic_scene import camera_centre
    for cam, d in zip(scene.rig().cameras, (2.5, 4.0, 5.5)):
        c = camera_centre(cam)
        assert abs(np.hypot(c[0], c[2]) - d) < 1e-9
    one = Scene(routine=SHORT, distance_m=4.0).rig()
    same = Scene(routine=SHORT, distance_m=(4.0, 4.0, 4.0)).rig()
    for a, b in zip(one.cameras, same.cameras):
        np.testing.assert_array_equal(a.t, b.t)


# ---- slice 2: the score models behave as the plan specifies ---------------------------

UNEVEN = dict(pixel_sigma=1.5, spread_lognormal_sigma=0.5, occlusion_gain=2.0)


def _pooled(scene, key):
    """Visible, clean (no outlier, swap or dropout) views pooled over cameras: score and a label array."""
    scores, values = [], []
    for px, conf, lab in _observe_all(scene, labels=True):
        clean = lab["visible"] & ~lab["outlier"] & ~lab["swap"] & ~lab["dropout"]
        scores.append(conf[clean])
        values.append(lab[key][clean])
    return np.concatenate(scores), np.concatenate(values)


def test_uneven_error_follows_the_spread():
    """The pixel error's size grows with the spread the scene says it drew."""
    scene = Scene(routine=SHORT, noise=Noise(**UNEVEN), seed=2)
    pts3 = scene.truth()
    errs, spreads = [], []
    for i, (px, conf, lab) in enumerate(_observe_all(scene, labels=True)):
        from tests.synthetic_scene import project
        exact, _ = project(pts3, scene.rig().cameras[i], scene.width, scene.height)
        e = np.linalg.norm(px - exact, axis=-1)
        ok = lab["visible"]
        errs.append(e[ok]); spreads.append(lab["spread"][ok])
    errs, spreads = np.concatenate(errs), np.concatenate(spreads)
    # a 2D Gaussian with spread s per axis has mean distance s * sqrt(pi / 2)
    assert abs(np.mean(errs / spreads) - np.sqrt(np.pi / 2)) < 0.02
    assert spearmanr(errs, spreads).statistic > 0.4
    assert spreads.min() >= 0 and np.ptp(spreads) > 3.0


def test_occlusion_hides_the_far_side_and_never_the_nose():
    scene = Scene(routine=SHORT, noise=Noise(**UNEVEN), seed=0)
    (_, _, lab0), (_, _, lab1), (_, _, lab2) = _observe_all(scene, labels=True)
    occ = [lab0["occlusion"], lab1["occlusion"], lab2["occlusion"]]
    nose = JOINT_INDEX["NOSE"]
    for o in occ:
        assert (o[:, nose] == 0).all()
        assert o.min() >= 0 and o.max() <= 1
    # standing still facing camera 0 (first frame): camera 1 at -60 degrees is on the performer's
    # right (world -X), so it is the left side that is hidden from it, and the reverse for camera 2
    le, re = JOINT_INDEX["LEFT_ELBOW"], JOINT_INDEX["RIGHT_ELBOW"]
    assert occ[1][0, le] > 0.8 and occ[1][0, re] == 0
    assert occ[2][0, re] > 0.8 and occ[2][0, le] == 0
    assert occ[0][0, le] < 0.05 and occ[0][0, re] < 0.05


def test_rtmpose_like_score_falls_as_the_spread_rises():
    scene = Scene(routine=SHORT, noise=Noise(**UNEVEN, score_model="spread", score_link=0.7), seed=0)
    score, spread = _pooled(scene, "spread")
    assert spearmanr(score, spread).statistic < -0.5
    assert score.max() <= 1.0 and score.min() >= 0.0
    assert np.mean(score == 1.0) > 0.05            # raw scores above 1 are clipped, as backends.py does


def test_mediapipe_like_score_follows_occlusion_not_the_rest_of_the_spread():
    scene = Scene(routine=SHORT, noise=Noise(**UNEVEN, score_model="occlusion"), seed=0)
    score, occlusion = _pooled(scene, "occlusion")
    _, rest = _pooled(scene, "spread_random")
    assert spearmanr(score, occlusion).statistic < -0.5
    assert abs(spearmanr(score, rest).statistic) < 0.05


def test_score_link_zero_shows_no_relation():
    scene = Scene(routine=SHORT, noise=Noise(**UNEVEN, score_model="spread", score_link=0.0), seed=0)
    score, spread = _pooled(scene, "spread")
    assert abs(spearmanr(score, spread).statistic) < 0.05


def test_score_link_one_is_a_perfect_ranking():
    scene = Scene(routine=SHORT, noise=Noise(**UNEVEN, score_model="spread", score_link=1.0), seed=0)
    score, spread = _pooled(scene, "spread")
    unclipped = score < 1.0
    assert spearmanr(score[unclipped], spread[unclipped]).statistic < -0.999


def test_swaps_land_on_the_mirror_joint():
    scene = Scene(routine=SHORT, noise=Noise(swap=0.05), seed=0)
    pts3 = scene.truth()
    from tests.synthetic_scene import project
    n_swaps = 0
    for i, (px, conf, lab) in enumerate(_observe_all(scene, labels=True)):
        exact, _ = project(pts3, scene.rig().cameras[i], scene.width, scene.height)
        f, j = np.nonzero(lab["swap"])
        n_swaps += len(f)
        mirror = np.array([MIRROR_JOINT[k] for k in j])
        np.testing.assert_allclose(px[f, j], exact[f, mirror], atol=1e-9)
        assert all(MEDIAPIPE_JOINTS[k] != "NOSE" for k in j)
        assert (conf[f, j] >= 0.85).all()          # confident: today's uniform score
    assert n_swaps > 100


def test_confident_outliers_score_like_clean_unhidden_views():
    common = dict(UNEVEN, outlier=0.05, score_model="spread", score_link=0.7)
    confident = Scene(routine=SHORT, noise=Noise(**common, outlier_low_score=0.0), seed=0)
    out_scores, clean_scores = [], []
    for px, conf, lab in _observe_all(confident, labels=True):
        out_scores.append(conf[lab["outlier"]])
        unhidden = lab["visible"] & (lab["occlusion"] == 0) & ~lab["outlier"] & ~lab["swap"]
        clean_scores.append(conf[unhidden])
    out_scores, clean_scores = np.concatenate(out_scores), np.concatenate(clean_scores)
    # same distribution as a clean view with no occlusion and the median random spread
    assert abs(np.median(out_scores) - np.median(clean_scores)) < 0.03

    low = Scene(routine=SHORT, noise=Noise(**common, outlier_low_score=0.5), seed=0)
    low_scores, flagged = [], []
    for px, conf, lab in _observe_all(low, labels=True):
        low_scores.append(conf[lab["outlier"]])
        flagged.append(lab["outlier_low_score"][lab["outlier"]])
    low_scores, flagged = np.concatenate(low_scores), np.concatenate(flagged)
    assert 0.4 < flagged.mean() < 0.6
    assert np.median(low_scores[flagged]) < np.median(low_scores[~flagged]) - 0.2


# ---- slice 3: the weighted DLT is correct -----------------------------------------------

import subprocess
import sys
from dataclasses import replace

from mocap_pipeline.stage2_reconstruct import triangulate
from mocap_pipeline.stage2_reconstruct import weighted_triangulation as wt
from tests.synthetic_scene import joint_errors, mpjpe


def _stacked(scene):
    kps = scene.synced_keypoints()
    return np.stack([k.points for k in kps]), np.stack([k.confidence for k in kps]), kps


def test_module_needs_numpy_only():
    """No jax and no aniposelib: the experiment's triangulation runs anywhere numpy does."""
    code = ("import sys; import mocap_pipeline.stage2_reconstruct.weighted_triangulation; "
            "bad = [m for m in ('jax', 'aniposelib', 'cv2') if m in sys.modules]; assert not bad, bad")
    subprocess.run([sys.executable, "-c", code], check=True)


@pytest.mark.parametrize("arm", ["A", "B", "C", "D"])
def test_every_arm_is_exact_without_noise(arm):
    scene = Scene(routine=SHORT)
    pose, _ = wt.triangulate_sequence_weighted(scene.synced_keypoints(), scene.rig(), wt.ARMS[arm])
    err = joint_errors(pose.points, scene.truth())
    assert not np.isnan(err).any()
    assert np.nanmax(err) < 1e-4
    assert (pose.num_views == 3).all()


def test_plain_dlt_matches_aniposelib():
    from mocap_pipeline.stage2_reconstruct.calibrate import rig_to_group
    scene = Scene(routine=SHORT, angles_deg=(-20, -65, 20, 65), noise=REALISTIC, seed=4)
    points, _, _ = _stacked(scene)
    p2 = points.reshape(points.shape[0], -1, 2)
    ours = wt.dlt(p2, scene.rig().cameras)
    theirs = rig_to_group(scene.rig()).triangulate(p2)
    np.testing.assert_array_equal(np.isnan(ours), np.isnan(theirs))
    assert np.nanmax(np.abs(ours - theirs)) < 1e-6        # 0.001 mm


def test_scaling_every_weight_changes_nothing():
    scene = Scene(routine=SHORT, noise=Noise(**UNEVEN, score_model="spread"), seed=1)
    points, conf, _ = _stacked(scene)
    p2, c2 = points.reshape(3, -1, 2), conf.reshape(3, -1)
    a = wt.dlt(p2, scene.rig().cameras, c2)
    b = wt.dlt(p2, scene.rig().cameras, 7.5 * c2)
    assert np.nanmax(np.abs(a - b)) < 1e-9


def test_a_zero_weight_is_the_same_as_removing_the_view():
    scene = Scene(routine=SHORT, noise=REALISTIC, seed=2)
    points, _, _ = _stacked(scene)
    p2 = points.reshape(3, -1, 2)
    w = np.ones(p2.shape[:2])
    w[1, ::3] = 0.0
    removed = p2.copy()
    removed[1, ::3] = np.nan
    a = wt.dlt(p2, scene.rig().cameras, w)
    b = wt.dlt(removed, scene.rig().cameras)
    np.testing.assert_array_equal(np.isnan(a), np.isnan(b))
    assert np.nanmax(np.abs(a - b)) < 1e-9


def test_fewer_than_two_views_gives_a_missing_joint():
    scene = Scene(routine=SHORT)
    points, conf, kps = _stacked(scene)
    p2 = points.reshape(3, -1, 2).copy()
    p2[1:, 5] = np.nan                     # one view left
    p2[:, 9] = np.nan                      # none left
    w = np.ones(p2.shape[:2])
    w[0, 11] = w[1, 11] = 0.0              # one view with weight
    out = wt.dlt(p2, scene.rig().cameras, w)
    assert np.isnan(out[[5, 9, 11]]).all()
    assert np.isfinite(out[[0, 1, 2, 6]]).all()


# ---- slice 4: today's method is reproduced -----------------------------------------------

@pytest.mark.parametrize("angles", [(-35, 35), (0, -60, 60), (-20, -65, 20, 65)])
def test_option_a_reproduces_todays_triangulation(angles):
    """Weighting off and the drop-worst loop on gives triangulate_sequence's result (done check 3)."""
    scene = Scene(routine=SHORT, angles_deg=angles, noise=Noise(pixel_sigma=1.5, dropout=0.02, outlier=0.02), seed=5)
    kps, rig = scene.synced_keypoints(), scene.rig()
    today = triangulate.triangulate_sequence(kps, rig)
    ours, result = wt.triangulate_sequence_weighted(kps, rig, wt.ARMS["A"])
    np.testing.assert_array_equal(np.isnan(today.points), np.isnan(ours.points))
    assert np.nanmax(np.abs(today.points - ours.points)) < 1e-6
    np.testing.assert_array_equal(today.num_views, ours.num_views)
    if len(angles) > 2:
        assert result.views_dropped > 0         # the loop was exercised, not skipped


# ---- slice 5: robust reweighting ---------------------------------------------------------

@pytest.mark.parametrize("arm", ["C", "D"])
def test_robust_arms_handle_a_single_outlier_view_as_today_must(arm):
    """The same bar as test_synthetic_pipeline's test_three_cameras_reject_a_single_outlier_view."""
    scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=1.0, outlier=0.01, outlier_px=60.0))
    pose, _ = wt.triangulate_sequence_weighted(scene.synced_keypoints(), scene.rig(), wt.ARMS[arm])
    err = joint_errors(pose.points, scene.truth())
    assert np.nanquantile(err, 0.99) < 0.02
    assert np.isnan(err).mean() < 0.01


def test_robust_weights_fall_on_outlier_views():
    scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=1.0, outlier=0.02, outlier_px=40.0), seed=3)
    labels = [{} for _ in range(3)]
    pts3 = scene.truth()
    obs = [observe(pts3, cam, scene.width, scene.height, scene.noise, scene._rng(i),
                   extra_rng=scene._extra_rng(i), labels=labels[i]) for i, cam in enumerate(scene.rig().cameras)]
    p2 = np.stack([o[0] for o in obs]).reshape(3, -1, 2)
    c2 = np.stack([o[1] for o in obs]).reshape(3, -1)
    out = wt.triangulate_points(p2, c2, scene.rig().cameras, wt.ARMS["C"])
    outlier = np.stack([lab["outlier"] for lab in labels]).reshape(3, -1)
    assert np.median(out.robust_weight[outlier]) < 0.2
    assert np.median(out.robust_weight[~outlier & np.isfinite(p2[..., 0])]) > 0.9


def test_depth_correction_converges_in_the_stated_rounds():
    scene = Scene(routine=SHORT, distance_m=(2.5, 4.0, 5.5), noise=Noise(pixel_sigma=1.5), seed=0)
    points, conf, _ = _stacked(scene)
    p2, c2 = points.reshape(3, -1, 2), conf.reshape(3, -1)
    depth_only = wt.Options(drop_worst=False, depth_correction=True)
    four = wt.triangulate_points(p2, c2, scene.rig().cameras, replace(depth_only, robust_rounds=4)).points3d
    five = wt.triangulate_points(p2, c2, scene.rig().cameras, replace(depth_only, robust_rounds=5)).points3d
    assert np.nanmax(np.abs(four - five)) < 1e-6
    # and it moves the answer: plain DLT is not already the geometric optimum with unequal distances
    plain = wt.dlt(p2, scene.rig().cameras)
    assert np.nanmax(np.abs(plain - five)) > 1e-5


def test_noise_scale_and_threshold():
    scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=2.0), seed=0)
    points, conf, _ = _stacked(scene)
    p2, c2 = points.reshape(3, -1, 2), conf.reshape(3, -1)
    out = wt.triangulate_points(p2, c2, scene.rig().cameras, wt.ARMS["C"])
    # corrected for what the fit absorbs (test_noise_scale_estimates_the_true_noise holds the tight bound)
    assert all(0.8 * 2.0 < s < 1.2 * 2.0 for s in out.noise_scale_px)
    np.testing.assert_allclose(out.threshold_px, 1.345 * np.asarray(out.noise_scale_px))
    fixed = wt.triangulate_points(p2, c2, scene.rig().cameras, replace(wt.ARMS["C"], threshold_px=5.0))
    np.testing.assert_allclose(fixed.threshold_px, 5.0)


def test_exact_data_stays_exact_with_every_side_check():
    scene = Scene(routine=SHORT)
    for name, opts in wt.SIDE_CHECKS.items():
        pose, _ = wt.triangulate_sequence_weighted(scene.synced_keypoints(), scene.rig(), opts)
        assert np.nanmax(joint_errors(pose.points, scene.truth())) < 1e-4, name


# ---- slice 6: the experiment runner ------------------------------------------------------

from tests import evaluate_triangulation_weighting as ev


def test_fair_set_keeps_only_joints_every_version_kept():
    nan = np.nan
    errors = {"A": np.array([[0.01, nan, 0.02], [0.03, 0.04, 0.05]]),
              "B": np.array([[0.01, 0.02, nan], [0.03, 0.04, 0.05]]),
              "C": np.array([[0.02, 0.02, 0.02], [nan, 0.04, 0.05]])}
    np.testing.assert_array_equal(ev.fair_set(errors), [[True, False, False], [False, True, True]])
    s = ev.error_summary(errors["A"], ev.fair_set(errors))
    assert s["mpjpe_mm"] == pytest.approx((10 + 40 + 50) / 3)


def test_paired_change_and_its_range():
    rng = np.random.default_rng(0)
    ref = np.array([10.0, 20.0, 30.0, 40.0])
    same = ev.paired_change(0.9 * ref, ref, rng)
    assert same["mean_pct"] == pytest.approx(-10.0)
    assert same["ci95_pct"] == pytest.approx([-10.0, -10.0])           # identical per-seed change: no spread
    mixed = ev.paired_change(ref + np.array([-1.0, 1.0, -1.0, 1.0]), ref, rng)
    assert mixed["mean_mm"] == pytest.approx(0.0)
    lo, hi = mixed["ci95_pct"]
    assert lo < 0 < hi
    assert mixed["ci90_pct"][0] >= lo and mixed["ci90_pct"][1] <= hi


def test_decision_rule():
    good = {"n": 20, "mean_pct": -5.0, "mean_mm": -0.2, "ci95_pct": [-6.0, -4.0], "ci90_pct": [-5.8, -4.2]}
    v = ev.verdict(good, [dict(good, ci90_pct=[-1.0, 0.5])], missing_pp=0.1, confirm_mm=-0.1)
    assert v == dict(v, helps=True, safe=True, confirmed=True, resolvable=True)
    assert not ev.verdict(good, [], missing_pp=0.6, confirm_mm=None)["helps"]               # loses joints
    assert not ev.verdict(dict(good, mean_pct=-2.0), [], 0.0, None)["helps"]               # under 3%
    assert not ev.verdict(dict(good, ci95_pct=[-9.0, 0.5]), [], 0.0, None)["helps"]         # range crosses 0
    assert not ev.verdict(good, [dict(good, ci90_pct=[-1.0, 1.2])], 0.0, None)["safe"]     # 1% worse possible
    assert not ev.verdict(good, [], 0.0, 0.3)["confirmed"]
    assert not ev.verdict(dict(good, mean_pct=-1.0), [], 0.0, -0.3)["confirmed"]          # no gain to confirm
    assert not ev.verdict(dict(good, ci95_pct=[-12.0, -0.5]), [], 0.0, None)["resolvable"]


def test_runner_end_to_end_on_one_cell():
    """Part I and part II on two seeds of one cell, summarised; the full runs are in the report."""
    t1 = [{"quick": True, "model": "S2", "layout": "L3", "level": "realistic", "seed": s, "side_checks": True}
          for s in (0, 1)]
    t2 = [{"quick": True, "model": "S2", "layout": "L3", "level": "realistic", "seed": s} for s in (0, 1)]
    r1 = [ev.run_part1(t) for t in t1]
    r2 = [ev.run_part2(t) for t in t2]
    assert r2[0]["arms"]["A"] == ev.run_part2(t2[0])["arms"]["A"]      # calibration is seeded: repeatable
    summary = ev.summarise(r1, r2)
    cell = summary["part1"]["S2|L3|realistic"]
    assert set(cell["arms"]) == set("ABCD") and cell["arms"]["B"]["change"]["n"] == 2
    assert set(summary["side"]["S2|L3|realistic"]) == set(wt.SIDE_CHECKS)
    p2 = summary["part2"]["S2|L3|realistic"]
    assert p2["calibrations_failed"] == 0 and "calibration_adds_mm" in p2["arms"]["D"]
    assert set(summary["verdicts"]["S2"]) == {"B", "C", "D"}
    report = ev.markdown(summary, {"run": "t", "commit": "x", "started": "now", "seconds": 1.0, "jobs": 1,
                                   "quick": True, "seeds1": 2, "seeds2": 2, "equivalence": ["L3: PASS"]})
    assert "## S2" in report and "Decision rule for S2" in report


# ---- slice 7: fixes from the scan of 3feb583 (2026-11-14) ----------------------------------
# Finding numbers refer to _share/work/CS472_Mocap/2026-11-14-d004-scan-results.md.

CLEAN = Noise(pixel_sigma=1.5)


def _flat(scene):
    points, conf, _ = _stacked(scene)
    n = points.shape[0]
    return points.reshape(n, -1, 2), conf.reshape(n, -1)


@pytest.mark.parametrize("angles,distance", [((0, -60, 60), 4.0), ((-20, -65, 20, 65), 4.0),
                                             ((0, -60, 60), (2.5, 4.0, 5.5))])
def test_noise_scale_estimates_the_true_noise(angles, distance, lo=0.9, hi=1.1):
    """
    Finding 1 and rescan finding 1: each residual is corrected for what the fit
    absorbed of it, so s is each phone's pixel noise itself, also with phones at
    different distances (a single factor per joint read 1.42, 0.99 and 0.78 there).
    """
    scene = Scene(routine=SHORT, angles_deg=angles, distance_m=distance, noise=Noise(pixel_sigma=2.0), seed=0)
    p2, c2 = _flat(scene)
    out = wt.triangulate_points(p2, c2, scene.rig().cameras, wt.ARMS["C"])
    assert not out.robust_skipped
    assert all(lo * 2.0 < s < hi * 2.0 for s in out.noise_scale_px), out.noise_scale_px
    np.testing.assert_allclose(out.threshold_px, 1.345 * np.asarray(out.noise_scale_px))


def test_robust_reweighting_is_skipped_without_joints_seen_three_times():
    """Finding 1: two phones give no joint with 3 views, so there is no noise estimate and no reweighting."""
    scene = Scene(routine=SHORT, angles_deg=(-35, 35), noise=CLEAN, seed=0)
    p2, c2 = _flat(scene)
    out = wt.triangulate_points(p2, c2, scene.rig().cameras, wt.ARMS["C"])
    assert out.robust_skipped
    assert out.noise_scale_px == [None, None] and out.threshold_px == [None, None]
    assert (out.robust_weight[out.used] == 1.0).all()
    assert (out.robust_weight_axes[out.used] == 1.0).all()
    # a fixed threshold needs no estimate, so it still reweights
    fixed = wt.triangulate_points(p2, c2, scene.rig().cameras, replace(wt.ARMS["C"], threshold_px=1.0))
    assert not fixed.robust_skipped and (fixed.robust_weight[fixed.used] < 1.0).any()


def test_robust_costs_little_on_clean_data():
    """Finding 1: with no outliers, C should be about as good as A (it was 1.7% worse on 3 phones)."""
    ratios = []
    for seed in (0, 1):
        scene = Scene(routine=SHORT, noise=CLEAN, seed=seed)
        p2, c2 = _flat(scene)
        truth = scene.truth().reshape(-1, 3)
        a = wt.triangulate_points(p2, c2, scene.rig().cameras, wt.ARMS["A"]).points3d
        c = wt.triangulate_points(p2, c2, scene.rig().cameras, wt.ARMS["C"]).points3d
        ratios.append(np.nanmean(np.linalg.norm(c - truth, axis=1)) / np.nanmean(np.linalg.norm(a - truth, axis=1)))
    assert np.mean(ratios) < 1.01, ratios


def _with_x_errors(scene, cam=1, every=7, px=10.0):
    """Clean points with a pure x error on one camera's every 7th point (under the 15 px drop limit)."""
    p2, c2 = _flat(scene)
    hit = np.zeros(p2.shape[:2], dtype=bool)
    hit[cam, ::every] = True
    hit &= np.isfinite(p2[..., 0])
    p2 = p2.copy()
    p2[hit, 0] += px
    return p2, c2, hit


def test_robust_weights_are_per_axis():
    """Finding 1: an error along x down-weights that view's x equation, not its y equation."""
    scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=0.5), seed=0)
    p2, c2, hit = _with_x_errors(scene)
    out = wt.triangulate_points(p2, c2, scene.rig().cameras, wt.ARMS["C"])
    w = out.robust_weight_axes
    assert w.shape == p2.shape
    assert np.median(w[hit & out.used][:, 0]) < 0.3
    assert np.median(w[hit & out.used][:, 1]) == 1.0
    np.testing.assert_allclose(out.robust_weight[out.used], w[out.used].mean(axis=-1))


def _huber(e, k):
    return np.where(e <= k, 1.0, k / e)


def test_reported_robust_weights_follow_the_final_points():
    """Finding 1 (Fable's note): the weights reported are those of the final solve, not one round older."""
    scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=0.5), seed=1)
    p2, c2, _ = _with_x_errors(scene)
    cams = scene.rig().cameras
    out = wt.triangulate_points(p2, c2, cams, wt.ARMS["C"])
    pix, _ = wt.project(out.points3d, cams)
    e = np.abs(p2 - pix)
    k = np.asarray(out.threshold_px, float)[:, None, None]
    ok = out.used & ~out.failed[None, :]
    expected = _huber(e, k)
    np.testing.assert_allclose(out.robust_weight_axes[ok], expected[ok], atol=1e-6)
    assert (out.robust_weight_axes[ok] < 0.5).any()           # not trivially all ones


def test_a_dropped_view_is_solved_again_as_if_it_had_never_been_there():
    """Finding 1: after the drop, weights and depth factors are recomputed, not carried over."""
    scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=1.0, outlier=0.02, outlier_px=60.0), seed=2)
    p2, c2 = _flat(scene)
    cams = scene.rig().cameras
    opts = replace(wt.ARMS["C"], threshold_px=3.0)             # a fixed threshold: no pooled estimate to move
    out = wt.triangulate_points(p2, c2, cams, opts)
    dropped = np.isfinite(p2[..., 0]) & ~out.gated & ~out.used
    assert out.views_dropped > 0 and dropped.any()
    removed = p2.copy()
    removed[dropped] = np.nan
    again = wt.triangulate_points(removed, c2, cams, opts)
    np.testing.assert_array_equal(np.isnan(out.points3d), np.isnan(again.points3d))
    assert np.nanmax(np.abs(out.points3d - again.points3d)) < 1e-9


def test_huber_and_cauchy_weight_formulas():
    """Finding 4: the IRLS weight formulas themselves."""
    e = np.array([0.0, 0.5, 1.0, 2.0, 4.0, np.nan])
    np.testing.assert_allclose(wt._robust_weight(e, 1.0, "huber"), [1, 1, 1, 0.5, 0.25, 0])
    np.testing.assert_allclose(wt._robust_weight(e, 1.0, "cauchy"), [1, 0.8, 0.5, 0.2, 1 / 17, 0])
    np.testing.assert_allclose(wt._robust_weight(np.array([3.0]), 2.0, "huber"), [2 / 3])


def test_weighting_changes_the_answer_through_the_full_path():
    """Finding 4: B and D use the scores (a test that called dlt() directly missed B turning into A)."""
    scene = Scene(routine=SHORT, noise=Noise(**UNEVEN, score_model="spread", score_link=0.7), seed=0)
    p2, c2 = _flat(scene)
    cams = scene.rig().cameras
    res = {a: wt.triangulate_points(p2, c2, cams, wt.ARMS[a]) for a in "ABCD"}
    for weighted, plain in (("B", "A"), ("D", "C")):
        both = np.isfinite(res[weighted].points3d[:, 0]) & np.isfinite(res[plain].points3d[:, 0])
        assert np.median(np.linalg.norm(res[weighted].points3d[both] - res[plain].points3d[both], axis=1)) > 1e-4
        r = res[weighted]
        np.testing.assert_allclose(r.base_weight[r.used], np.clip(c2, 0, 1)[r.used])
    assert (res["A"].base_weight[res["A"].used] == 1.0).all()


def test_depth_correction_lowers_the_pixel_error():
    """Finding 4: the correction must bring the answer closer in pixels (the inverse factor makes it worse)."""
    scene = Scene(routine=SHORT, distance_m=(2.5, 4.0, 5.5), noise=Noise(pixel_sigma=1.5), seed=0)
    p2, c2 = _flat(scene)
    cams = scene.rig().cameras

    def sq_px(p3):
        pix, _ = wt.project(p3, cams)
        return np.nanmean(np.sum((p2 - pix) ** 2, axis=-1))

    corrected = wt.triangulate_points(p2, c2, cams, wt.Options(drop_worst=False, depth_correction=True)).points3d
    assert sq_px(corrected) < 0.95 * sq_px(wt.dlt(p2, cams))


@pytest.mark.parametrize("angles", [(-35, 35), (0, -60, 60), (-20, -65, 20, 65)])
def test_option_a_reproduces_todays_triangulation_with_the_gate_firing(angles):
    """Finding 4: the parity check with scores under 0.5, so the shared gate is exercised too."""
    scene = Scene(routine=SHORT, angles_deg=angles, seed=5,
                  noise=Noise(**UNEVEN, dropout=0.02, outlier=0.02, score_model="spread", score_link=0.7))
    kps, rig = scene.synced_keypoints(), scene.rig()
    today = triangulate.triangulate_sequence(kps, rig)
    ours, result = wt.triangulate_sequence_weighted(kps, rig, wt.ARMS["A"])
    has_point = np.isfinite(np.stack([k.points for k in kps])[..., 0]).reshape(len(angles), -1)
    assert result.gated[has_point].mean() > 0.02             # the gate fired on real views, not only dropouts
    np.testing.assert_array_equal(np.isnan(today.points), np.isnan(ours.points))
    assert np.nanmax(np.abs(today.points - ours.points)) < 1e-6
    np.testing.assert_array_equal(today.num_views, ours.num_views)


def test_a_nan_confidence_is_kept_as_today():
    """Finding 5: triangulate.py gates with confidence < 0.5, which keeps a NaN score; so must A."""
    scene = Scene(routine=SHORT, noise=REALISTIC, seed=0)
    kps, rig = scene.synced_keypoints(), scene.rig()
    kps[1].confidence[: kps[1].confidence.shape[0] // 3] = np.nan
    today = triangulate.triangulate_sequence(kps, rig)
    ours, result = wt.triangulate_sequence_weighted(kps, rig, wt.ARMS["A"])
    np.testing.assert_array_equal(today.num_views, ours.num_views)
    np.testing.assert_array_equal(np.isnan(today.points), np.isnan(ours.points))
    assert np.nanmax(np.abs(today.points - ours.points)) < 1e-6
    # a weighted version uses such a view at full weight (no score to scale it by), and records 1
    _, b = wt.triangulate_sequence_weighted(kps, rig, wt.ARMS["B"])
    nan_view = np.isnan(np.stack([k.confidence for k in kps]).reshape(3, -1)) & b.used
    assert nan_view.any() and (b.base_weight[nan_view] == 1.0).all()


# runner: findings 2, 3, 6 and 7

def test_joint_classes_follow_the_views_that_reach_triangulation():
    """Finding 2: a joint is hit if any view that passes the gate carries an outlier (or a swap)."""
    pts = np.zeros((2, 4, 2))
    pts[1, 3] = np.nan                                       # view missing: its label does not count
    conf = np.array([[0.9, 0.9, 0.3, 0.9], [0.9, 0.9, 0.9, 0.9]])   # cam 0 point 2 is gated
    labels = {"outlier": np.array([[True, False, True, False], [False, False, False, True]]),
              "swap": np.array([[False, False, False, False], [True, True, False, False]])}
    cls = ev.joint_classes(pts, conf, labels)
    np.testing.assert_array_equal(cls["outlier"], [True, False, False, False])
    np.testing.assert_array_equal(cls["swap"], [True, True, False, False])
    np.testing.assert_array_equal(cls["clean"], [False, False, True, True])


def test_error_summary_splits_by_class_and_adds_p99():
    err = np.array([[0.001, 0.002, 0.100, np.nan]])
    mask = np.isfinite(err)
    classes = {"clean": np.array([[True, True, False, True]]), "outlier": np.array([[False, False, True, False]]),
               "swap": np.array([[False, False, False, False]])}
    s = ev.error_summary(err, mask, classes)
    assert s["classes"]["clean"] == {"mpjpe_mm": pytest.approx(1.5), "n": 2}
    assert s["classes"]["outlier"] == {"mpjpe_mm": pytest.approx(100.0), "n": 1}
    assert s["classes"]["swap"] == {"mpjpe_mm": None, "n": 0}
    assert s["p99_mm"] == pytest.approx(np.quantile([1.0, 2.0, 100.0], 0.99))


def _fake_part2(seed, failed=False, model="S2"):
    task = {"quick": True, "model": model, "layout": "L3", "level": "realistic", "seed": seed}
    if failed:
        return {"task": task, "calibration_failed": "RuntimeError: no"}
    arm = {"aligned_raw_mm": 10.0, "aligned_smoothed_mm": 9.0, "world_frame_mm": 50.0, "height_err_cm": 1.0,
           "cam_err_cm": 5.0, "cam_err_aligned_cm": 2.0, "missing_pct": 1.0, "aligned_raw_fair_mm": 10.0 + seed}
    return {"task": task, "calib_s": 1.0, "calib_px": 2.0, "arms": {a: dict(arm) for a in ev.MAIN_ARMS}}


META = {"run": "t", "commit": "x", "started": "now", "seconds": 1.0, "jobs": 1, "quick": True,
        "seeds1": 2, "seeds2": 3, "equivalence": ["L3: PASS"]}


def test_part2_shows_the_scenes_it_really_used():
    """Findings 3 and 7: failed calibrations are counted in the row and the header; part II alone still reports."""
    r2 = [_fake_part2(0), _fake_part2(1, failed=True), _fake_part2(2)]
    summary = ev.summarise([], r2)
    cell = summary["part2"]["S2|L3|realistic"]
    assert cell["seeds"] == 3 and cell["seeds_used"] == 2 and cell["calibrations_failed"] == 1
    assert cell["seeds_used_list"] == [0, 2]
    report = ev.markdown(summary, dict(META, part="2"))
    assert "Part I not run" in report
    assert "## S2" in report and "2 of 3" in report          # the row shows used of requested
    assert "Part II scenes used: 2 of 3 (1 calibration failed" in report
    assert "## S3" not in report and "Diagnostics" not in report     # no part I sections without part I


def test_lowest_link_from_which_b_helps_at_every_stronger_link():
    """Finding 6: the bar is the link above which B keeps helping, not the first link where it happens to."""
    rows = lambda flags: [{"link": l, "B_helps": f} for l, f in zip(ev.S3_LINKS, flags)]
    assert ev.lowest_link_b_helps_from(rows([False, True, False, True, True])) == 0.75
    assert ev.lowest_link_b_helps_from(rows([True, True, True, True, True])) == 0.0
    assert ev.lowest_link_b_helps_from(rows([True, True, True, True, False])) is None
    assert ev.lowest_link_b_helps_from([]) is None


def test_runner_reports_the_new_columns():
    """Findings 2 and 6 end to end on one quick cell: classes, p99, dropped shares, half-width, gate share."""
    t1 = [{"quick": True, "model": "S2", "layout": "L3", "level": "realistic", "seed": s, "side_checks": False}
          for s in (0, 1)]
    t1 += [{"quick": True, "model": "S3", "link": 0.5, "layout": "L3", "level": "stressed", "seed": s,
            "side_checks": False} for s in (0, 1)]
    r1 = [ev.run_part1(t) for t in t1]
    rec = r1[0]["arms"]["C"]
    assert set(rec["fair"]["classes"]) == {"clean", "outlier", "swap"}
    assert rec["fair"]["classes"]["outlier"]["n"] > 0 and rec["fair"]["classes"]["swap"]["n"] > 0
    assert 0 <= rec["diag"]["outlier_dropped_pct"] <= 100
    summary = ev.summarise(r1, [])
    arm = summary["part1"]["S2|L3|realistic"]["arms"]["C"]
    assert arm["outlier_mm"] > arm["clean_mm"] and "p99_mm" in arm and arm["outlier_joint_pct"] > 0
    assert "gated_pct" in summary["s3"]["stressed"]["rows"][0]
    report = ev.markdown(summary, dict(META, part="1"))
    assert "views still used" in report and "outlier views dropped %" in report
    assert "own joints" in report
    assert "MPJPE by joint class" in report
    assert "95% range half-width" in report                  # printed whether or not it resolves the bar
    assert "Part II not run" in report


# ---- slice 8: fixes from the rescan of 6481436 (2026-11-15) ---------------------------------
# Finding numbers refer to _share/work/CS472_Mocap/2026-11-15-d004-rescan-results.md.

@pytest.mark.parametrize("distance", [4.0, (2.5, 4.0, 5.5)])
def test_leverages_of_a_joint_add_up_to_its_three_unknowns(distance):
    """Rescan finding 1: the hat matrix of a pixel fit has trace 3, so each joint's row leverages sum to 3."""
    scene = Scene(routine=SHORT, distance_m=distance, noise=Noise(pixel_sigma=1.5, dropout=0.05), seed=0)
    p2, c2 = _flat(scene)
    used = np.isfinite(p2[..., 0])
    h = wt._leverage(scene.truth().reshape(-1, 3), used, scene.rig().cameras)
    assert h.shape == p2.shape
    two_plus = used.sum(axis=0) >= 2
    np.testing.assert_allclose(h[:, two_plus].sum(axis=(0, 2)), 3.0, atol=1e-9)
    fitted = used & two_plus[None, :]
    assert (h[~fitted] == 0).all() and (h[fitted] > 0).all() and (h[fitted] < 1).all()


def test_the_solve_uses_each_axis_weight_on_its_own_row(monkeypatch):
    """Rescan finding 3: the rows given to the solve carry sqrt of each axis weight times the depth factor."""
    scene = Scene(routine=SHORT, noise=Noise(pixel_sigma=0.5), seed=0)
    p2, c2, hit = _with_x_errors(scene)
    cams = scene.rig().cameras
    calls, orig = [], wt._solve

    def spy(norm, row_weight, M):
        out = orig(norm, row_weight, M)
        calls.append((np.array(row_weight, float), out.copy()))
        return out

    monkeypatch.setattr(wt, "_solve", spy)
    out = wt.triangulate_points(p2, c2, cams, wt.ARMS["C"])
    assert out.views_dropped == 0                      # so the last call is the last reweighting round
    rows, prev = calls[-1][0], calls[-2][1]
    assert rows.ndim == 3
    pix, depth = wt.project(prev, cams)
    k = np.asarray(out.threshold_px, float)[:, None, None]
    focal = np.array([(c.K[0][0] + c.K[1][1]) / 2 for c in cams])[:, None]
    expected = np.sqrt(_huber(np.abs(p2 - pix), k)) * (focal / np.abs(depth))[..., None]
    used = out.used
    np.testing.assert_allclose(rows[used], expected[used], rtol=1e-9)
    assert np.median(rows[hit & used][:, 0]) < np.median(rows[hit & used][:, 1])   # x rows of hit views weigh less


def test_c_and_d_are_marked_where_they_were_not_reweighted():
    """Rescan finding 2: on two phones the report says C and D were not reweighted, in part I and part II."""
    t1 = [{"quick": True, "model": "S0", "layout": "L2", "level": "realistic", "seed": 0, "side_checks": False}]
    t2 = [{"quick": True, "model": "S0", "layout": "L2", "level": "realistic", "seed": 0}]
    r1, r2 = [ev.run_part1(t) for t in t1], [ev.run_part2(t) for t in t2]
    assert r2[0]["arms"]["C"]["robust_skipped"] and not r2[0]["arms"]["A"]["robust_skipped"]
    summary = ev.summarise(r1, r2)
    assert summary["part1"]["S0|L2|realistic"]["arms"]["C"]["robust_skipped_seeds"] == 1
    assert summary["part2"]["S0|L2|realistic"]["arms"]["D"]["robust_skipped_seeds"] == 1
    report = ev.markdown(summary, dict(META, part="both", seeds1=1, seeds2=1))
    rows = [line for line in report.splitlines()
            if line.startswith("| realistic | L2 |") and line.count("|") == 17]     # the main table (16 columns)
    assert len(rows) == 4
    for line in rows:
        marked = "not reweighted" in line
        assert marked == (line.split("|")[3].strip().startswith(("C", "D"))), line


def test_part2_rows_say_why_scenes_are_missing():
    """Item 3 and rescan finding 4: a row gives the failed calibrations and scale steps; both are counted apart."""
    scale = _fake_part2(3)
    scale["arms"]["B"] = {"failed": "ValueError: no floor"}
    r2 = [_fake_part2(0), _fake_part2(1, failed=True), _fake_part2(2), scale]
    summary = ev.summarise([], r2)
    cell = summary["part2"]["S2|L3|realistic"]
    assert (cell["seeds_used"], cell["calibrations_failed"], cell["scale_failed"]) == (2, 1, 1)
    report = ev.markdown(summary, dict(META, part="2", seeds2=4))
    assert "2 of 4 (1 calibration failed, 1 scale step failed)" in report
    assert "Part II scenes used: 2 of 4 (1 calibration failed, 1 scale step failed" in report


def test_dropped_share_counts_only_views_that_passed_the_gate():
    """Rescan finding 4: of the outlier views that passed the gate, the share no longer used."""
    z = np.zeros((2, 3), dtype=bool)
    outlier = np.array([[True, True, True], [False, False, False]])
    labels = {"visible": ~z, "dropout": z, "outlier": outlier, "swap": z}
    gated = np.array([[True, False, False], [False, False, False]])      # outlier view 0 gated
    used = np.array([[False, False, True], [True, True, True]])          # outlier view 1 dropped, view 2 used
    one = np.where(used, 1.0, 0.0)
    r = wt.Result(points3d=np.zeros((3, 3)), num_views=used.sum(0), used=used, gated=gated, base_weight=one,
                  robust_weight=one, robust_weight_axes=np.repeat(one[..., None], 2, axis=-1),
                  residual_px=np.where(used, 1.0, np.nan), mean_error_px=np.ones(3), failed=np.zeros(3, bool))
    d = ev.diagnostics(r, labels)
    assert d["outlier_dropped_pct"] == pytest.approx(50.0)
    assert d["outlier_views_used"] == 1 and d["swap_dropped_pct"] is None


def test_weight_columns_say_they_average_the_two_axes():
    """Rescan note: a view's weight in the report is the mean of its x and y weights, and the table says so."""
    t1 = [{"quick": True, "model": "S0", "layout": "L3", "level": "realistic", "seed": 0, "side_checks": False}]
    report = ev.markdown(ev.summarise([ev.run_part1(t) for t in t1], []), dict(META, part="1", seeds1=1))
    assert "mean of its x and y weights" in report
