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
    assert "left knee" in message and "right knee" not in message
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


def test_a_performer_who_never_stood_still_is_not_told_the_cameras_missed_their_joints():
    """The rescan's case: no still pose at all (the README's example of a take that starts in a fighting stance), plus
    the ordinary gaps of a real take. The cause is the stance, so the cameras must not be blamed."""
    points = _standing(600)
    points[:, [JOINT_INDEX["LEFT_KNEE"], JOINT_INDEX["RIGHT_KNEE"]], 2] = 0.5   # knees off the line in every frame
    points[:35, JOINT_INDEX["LEFT_SHOULDER"]] = np.nan
    points[100:120, JOINT_INDEX["RIGHT_KNEE"]] = np.nan
    points[200:212, JOINT_INDEX["LEFT_HIP"]] = np.nan

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "standing upright" in message
    assert "two cameras" not in message and "shoulder" not in message


def test_one_frame_reads_as_one_frame():
    points = _standing(11)
    points[0, JOINT_INDEX["LEFT_EAR"]] = np.nan   # could have been upright, but the left ear is missing
    points[1, [JOINT_INDEX["LEFT_KNEE"], JOINT_INDEX["RIGHT_KNEE"]], 2] = 0.5   # seen, not upright: 9 upright left

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "only 9 frames" in message and "1 other frame " in message and "1 frames" not in message
    assert "left ear (1 frame) was not seen" in message and "did not line up" in message


def test_the_message_says_a_poor_calibration_can_be_the_cause():
    """Joints the cameras saw but that did not line up between them (a poor calibration) are dropped too, and the run
    stops before the calibration warning is printed, so the message itself names that cause."""
    points = _standing()
    points[:, JOINT_INDEX["LEFT_EAR"]] = np.nan
    points[:, JOINT_INDEX["RIGHT_EAR"]] = np.nan
    points[:5, JOINT_INDEX["LEFT_EAR"]] = points[:5, JOINT_INDEX["RIGHT_EAR"]] = (0.0, 1.6, 0.0)   # 5 measurable
    points[:5, [JOINT_INDEX["LEFT_KNEE"], JOINT_INDEX["RIGHT_KNEE"]], 2] = 0.5

    with pytest.raises(ValueError) as caught:
        scale_factor_from_height(_pose(points), 1.75)

    message = str(caught.value)
    assert "lined up between them" in message and "calibration may be off" in message and "--recalibrate" in message
