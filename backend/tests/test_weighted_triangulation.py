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
