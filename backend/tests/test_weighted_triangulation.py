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
    # residuals of a 3-view fit are smaller than the noise itself (the fit absorbs part of it)
    assert all(0.4 * 2.0 < s < 1.1 * 2.0 for s in out.noise_scale_px)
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
