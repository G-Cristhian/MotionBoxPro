"""
The height step's failure message says what can actually have gone wrong (issue #121, part 2). When the ears or heels
were not seen by two cameras it says which; when too few upright frames were found it names both possible causes, the
stance and what the cameras saw, instead of only telling a performer who may have stood still to "stand upright". It
does not guess which joint was to blame: a guess was wrong for ordinary takes (two code scans, 2026-11-29).
"""
import numpy as np
import pytest

from mocap_pipeline import config
from mocap_pipeline.joints import JOINT_INDEX
from mocap_pipeline.schemas import Pose3D
from mocap_pipeline.stage2_reconstruct.scale_floor import scale_factor_from_height


def _standing(frames: int = 40) -> np.ndarray:
    """A performer standing still and upright, every joint found: heels at y 0, knees, hips, shoulders and ears above."""
    points = np.zeros((frames, len(JOINT_INDEX), 3))
    heights = {
        "HEEL": 0.0, "ANKLE": 0.08, "FOOT_INDEX": 0.0, "KNEE": 0.5, "HIP": 0.95,
        "SHOULDER": 1.45, "ELBOW": 1.15, "WRIST": 0.85, "EAR": 1.6,
    }
    for name, index in JOINT_INDEX.items():
        side = -0.1 if name.startswith("LEFT_") else 0.1 if name.startswith("RIGHT_") else 0.0
        part = name.split("_", 1)[1] if name.startswith(("LEFT_", "RIGHT_")) else name
        points[:, index] = (side, heights.get(part, 1.6), 0.0)
    return points


def _pose(points: np.ndarray) -> Pose3D:
    views = np.where(np.isfinite(points).all(axis=2), 2, 0)
    return Pose3D(fps=30.0, points=points, num_views=views)


def test_ears_never_seen_by_two_cameras_says_so_instead_of_blaming_the_stance():
    points = _standing()
    points[:, JOINT_INDEX["LEFT_EAR"]] = np.nan
    points[:, JOINT_INDEX["RIGHT_EAR"]] = np.nan

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "ears" in message and "two cameras" in message
    assert "standing upright" not in message


def test_only_the_part_that_was_short_is_named():
    points = _standing()
    points[:, JOINT_INDEX["LEFT_EAR"]] = np.nan   # the heels were seen in every frame

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "ears" in message and "heels" not in message


def test_heels_seen_in_too_few_frames_says_so():
    points = _standing()
    points[3:, JOINT_INDEX["LEFT_HEEL"]] = np.nan   # found in 3 frames only, fewer than MIN_UPRIGHT_FRAMES

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "heels" in message and f"need {config.MIN_UPRIGHT_FRAMES}" in message
    assert "only 3 frames" in message


def test_a_performer_who_never_stands_upright_still_gets_the_upright_advice():
    points = _standing()
    knees = [JOINT_INDEX["LEFT_KNEE"], JOINT_INDEX["RIGHT_KNEE"]]
    points[:, knees, 2] = 0.5   # knees far off the heel-to-ear line in every frame: crouching, ears and heels all seen

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "standing upright" in message and "stand still" in message
    assert "did not see" not in message   # every joint was seen in every frame: the stance is the cause


def test_a_standing_performer_is_measured():
    assert scale_factor_from_height(_pose(_standing()), 1.75) > 0


def test_ears_missed_only_while_standing_still_are_given_as_a_possible_cause():
    """The first scan's case: the performer stood still facing the cameras, but the ears were not triangulated then;
    later, while moving, every joint was seen. The message must not only blame the stance."""
    still = _standing(40)
    still[:, JOINT_INDEX["LEFT_EAR"]] = np.nan
    still[:, JOINT_INDEX["RIGHT_EAR"]] = np.nan
    moving = _standing(260)
    moving[:, [JOINT_INDEX["LEFT_KNEE"], JOINT_INDEX["RIGHT_KNEE"]], 2] = 0.5   # knees off the line: not upright

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(np.concatenate([still, moving])), 1.75)

    message = str(caught.value)
    assert "did not see the whole body" in message and "ears" in message and "two" in message


def test_knees_not_seen_while_standing_still_are_given_as_a_possible_cause():
    points = _standing()
    points[:, JOINT_INDEX["LEFT_KNEE"]] = np.nan   # ears and heels seen, one knee never triangulated

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "did not see the whole body" in message and "knees" in message


def test_a_performer_who_never_stood_still_is_not_told_which_joint_the_cameras_missed():
    """The rescan's case: no still pose at all (the README's example of a take that starts in a fighting stance), plus
    the ordinary gaps of a real take. The message names the stance as a cause and singles out no joint."""
    points = _standing(600)
    points[:, [JOINT_INDEX["LEFT_KNEE"], JOINT_INDEX["RIGHT_KNEE"]], 2] = 0.10   # a fighting stance, knees bent
    points[:35, JOINT_INDEX["LEFT_SHOULDER"]] = np.nan
    points[100:130, JOINT_INDEX["LEFT_KNEE"]] = np.nan
    points[200:212, JOINT_INDEX["LEFT_HIP"]] = np.nan

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "did not stand still" in message
    assert "left knee" not in message and "left shoulder" not in message and "30 frames" not in message


def test_one_frame_reads_as_one_frame():
    points = _standing(11)
    points[1:, [JOINT_INDEX["LEFT_KNEE"], JOINT_INDEX["RIGHT_KNEE"]], 2] = 0.5   # upright in the first frame only

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "only 1 frame with" in message and "1 frames" not in message


def test_the_calibration_checks_named_are_ones_that_can_help():
    """Joints the cameras saw but whose views did not line up are dropped too, and the run stops before the
    calibration warning prints. The height step only runs while a new calibration is made, so "make a new calibration"
    would repeat the failure: the message names what to check instead."""
    upright_short = _standing()
    upright_short[:, [JOINT_INDEX["LEFT_KNEE"], JOINT_INDEX["RIGHT_KNEE"]], 2] = 0.5
    upright_short[:5, JOINT_INDEX["LEFT_KNEE"]] = np.nan   # a joint was missed somewhere: the cameras may be the cause
    ears_short = _standing()
    ears_short[:, JOINT_INDEX["LEFT_EAR"]] = np.nan

    for points in (upright_short, ears_short):
        with pytest.raises(ValueError) as caught:
            scale_factor_from_height(_pose(points), 1.75)
        message = str(caught.value)
        assert "camera moved" in message and "field of view" in message
        assert "recalibrate" not in message and "new calibration" not in message
