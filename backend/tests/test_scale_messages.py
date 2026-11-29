"""
The height step's failure message names what actually went wrong (issue #121, part 2): when the ears or heels were
not seen by two cameras it says so, instead of telling the performer to stand upright, which they may have done.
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
    assert "ears" in message and "heels" in message
    assert "two cameras" in message
    assert "standing upright" not in message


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

    assert "standing upright" in str(caught.value)


def test_a_standing_performer_is_measured():
    assert scale_factor_from_height(_pose(_standing()), 1.75) > 0


def test_ears_missed_only_while_standing_still_are_named_even_when_seen_later_in_the_take():
    """The scan's case: the performer stood still facing the cameras, but the ears were not triangulated then; later,
    while moving, every joint was seen. The whole-take ear count is high, yet the message must still name the ears."""
    still = _standing(40)
    still[:, JOINT_INDEX["LEFT_EAR"]] = np.nan
    still[:, JOINT_INDEX["RIGHT_EAR"]] = np.nan
    moving = _standing(260)
    moving[:, [JOINT_INDEX["LEFT_KNEE"], JOINT_INDEX["RIGHT_KNEE"]], 2] = 0.5   # knees off the line: not upright

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(np.concatenate([still, moving])), 1.75)

    message = str(caught.value)
    assert "ears" in message and "40" in message
    assert "two cameras" in message


def test_knees_not_seen_while_standing_still_are_named_instead_of_only_blaming_the_stance():
    points = _standing()
    points[:, JOINT_INDEX["LEFT_KNEE"]] = np.nan   # ears and heels seen, one knee never triangulated

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "knees" in message
    assert "two cameras" in message


def test_a_few_unseen_frames_do_not_hide_that_the_performer_never_stood_upright():
    points = _standing()
    points[:, [JOINT_INDEX["LEFT_KNEE"], JOINT_INDEX["RIGHT_KNEE"]], 2] = 0.5   # crouching in every frame
    points[:3, JOINT_INDEX["LEFT_SHOULDER"]] = np.nan   # 3 unseen frames could not have made up the 10 needed

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "standing upright" in message
    assert "shoulders" not in message
