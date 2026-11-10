"""
Where each camera stood and which way it faced, for the website's results view (SPEC done
checks 2, 3 and 10), worked out from a saved calibration.json.
"""
import numpy as np
import pytest

from mocap_pipeline import config
from mocap_pipeline.io import save_rig
from mocap_pipeline.schemas import CameraRig
from mocap_pipeline.stage2_reconstruct.calibrate import initial_intrinsics
from mocap_pipeline.view_cameras import cameras_for_view
from tests.synthetic_scene import look_at_camera


def calibration_dict(cameras, errors=None, is_metric=True, tmp_path=None):
    """The calibration as Django stores it: exactly what io.save_rig writes."""
    import json
    rig = CameraRig(cameras=cameras, reprojection_error_px=errors if errors is not None else {c.camera_id: 0.5 for c in cameras},
                    is_metric=is_metric)
    path = tmp_path / "calibration.json"
    save_rig(rig, str(path))
    return json.loads(path.read_text())


def angle_deg(a, b):
    a, b = np.asarray(a, float), np.asarray(b, float)
    return float(np.degrees(np.arccos(np.clip(a @ b / np.linalg.norm(a) / np.linalg.norm(b), -1, 1))))


def test_a_camera_comes_back_where_it_stood_and_facing_its_aim(tmp_path):
    K = initial_intrinsics(1920, 1080, 65.0)
    position, aim = (2.0, 1.4, 3.0), (0.0, 0.9, 0.0)
    view = cameras_for_view(calibration_dict([look_at_camera("cam0", position, aim, K)], tmp_path=tmp_path))
    cam = view["cameras"][0]
    assert view["problem"] is None
    assert np.linalg.norm(np.subtract(cam["position"], position)) < 0.001
    assert angle_deg(cam["forward"], np.subtract(aim, position)) < 0.1
    # up is perpendicular to forward and points up for an upright camera
    assert abs(np.dot(cam["up"], cam["forward"])) < 1e-9
    assert cam["up"][1] > 0.9


def test_field_of_view_and_aspect_come_from_the_intrinsics(tmp_path):
    K = initial_intrinsics(1920, 1080, 65.0)
    view = cameras_for_view(calibration_dict([look_at_camera("cam0", (0, 1, 3), (0, 1, 0), K)], tmp_path=tmp_path))
    cam = view["cameras"][0]
    assert abs(cam["hfov_deg"] - 65.0) < 0.01
    assert abs(cam["aspect"] - 16 / 9) < 1e-6


def test_a_camera_at_or_over_three_pixels_is_flagged_and_one_under_is_not(tmp_path):
    K = initial_intrinsics(1920, 1080, 65.0)
    cams = [look_at_camera("a", (0, 1, 3), (0, 1, 0), K), look_at_camera("b", (3, 1, 0), (0, 1, 0), K),
            look_at_camera("c", (-3, 1, 0), (0, 1, 0), K)]
    view = cameras_for_view(calibration_dict(cams, {"a": 1.2, "b": 4.8, "c": config.CALIB_GOOD_PX}, tmp_path=tmp_path))
    by_id = {c["camera_id"]: c for c in view["cameras"]}
    assert config.CALIB_GOOD_PX == 3.0
    assert by_id["a"]["calibration_ok"] is True and by_id["a"]["calibration_error_px"] == 1.2
    assert by_id["b"]["calibration_ok"] is False and by_id["b"]["calibration_error_px"] == 4.8
    assert by_id["c"]["calibration_ok"] is False


def test_a_camera_without_an_error_is_not_called_ok(tmp_path):
    K = initial_intrinsics(1920, 1080, 65.0)
    data = calibration_dict([look_at_camera("a", (0, 1, 3), (0, 1, 0), K)], {}, tmp_path=tmp_path)
    cam = cameras_for_view(data)["cameras"][0]
    assert cam["calibration_error_px"] is None and cam["calibration_ok"] is None


def test_cameras_keep_their_order_and_index(tmp_path):
    K = initial_intrinsics(1920, 1080, 65.0)
    cams = [look_at_camera(f"cam{i}", (i + 1.0, 1, 3), (0, 1, 0), K) for i in range(3)]
    view = cameras_for_view(calibration_dict(cams, tmp_path=tmp_path))
    assert [c["index"] for c in view["cameras"]] == [0, 1, 2]
    assert [c["camera_id"] for c in view["cameras"]] == ["cam0", "cam1", "cam2"]


def test_a_calibration_not_in_metres_gives_no_positions_and_says_why(tmp_path):
    K = initial_intrinsics(1920, 1080, 65.0)
    view = cameras_for_view(calibration_dict([look_at_camera("a", (0, 1, 3), (0, 1, 0), K)], is_metric=False,
                                             tmp_path=tmp_path))
    assert view["cameras"] is None
    assert "metres" in view["problem"]


@pytest.mark.parametrize("errors", [[1.0], "4.8", 7])
def test_a_malformed_error_table_is_ignored_not_a_crash(tmp_path, errors):
    K = initial_intrinsics(1920, 1080, 65.0)
    data = calibration_dict([look_at_camera("a", (0, 1, 3), (0, 1, 0), K)], tmp_path=tmp_path)
    data["reprojection_error_px"] = errors
    view = cameras_for_view(data)
    assert view["problem"] is None
    assert view["cameras"][0]["calibration_error_px"] is None and view["cameras"][0]["calibration_ok"] is None


@pytest.mark.parametrize("data", [None, {}, {"cameras": []}, {"cameras": "nonsense"},
                                  {"is_metric": True, "cameras": [{"camera_id": "a", "K": [[1]], "R": [], "t": []}]}])
def test_missing_or_broken_calibration_gives_no_positions_and_says_why(data):
    view = cameras_for_view(data)
    assert view["cameras"] is None
    assert view["problem"]
