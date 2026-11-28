"""
Where each camera stood and which way it faced, from a saved calibration.json, for the
website's results view. The calibration is in the same world frame as the skeleton (metres,
Y up, floor at Y = 0, after scale_floor.make_metric), so no transform is needed.

Camera convention (OpenCV, as calibrate.rig_to_group and tests/synthetic_scene.look_at_camera
use): world to camera is x_cam = R X + t, the camera looks along its +Z, image y points down.
So the centre is C = -R^T t, the viewing direction is R^T [0, 0, 1] and up is -R^T [0, 1, 0]
(Hartley and Zisserman, Multiple View Geometry, 2nd ed., 2004, section 6.1).
"""
from __future__ import annotations

import math

import numpy as np

from . import config


def cameras_for_view(calibration: dict | None) -> dict:
    """
    {"cameras": [...] or None, "problem": None or a sentence for the user}. Each camera:
    index, camera_id, position, forward, up (unit vectors, metres), hfov_deg, aspect,
    calibration_error_px (None if not recorded) and calibration_ok (error under
    config.CALIB_GOOD_PX; None if not recorded).

    The picture size is twice the principal point: the pipeline puts the principal point at the
    centre of the decoded frame (calibrate.initial_intrinsics, iphone_camera.py) and calibration
    never refines intrinsics (bundle adjustment runs with only_extrinsics=True). The recordings'
    stored sizes are not used: they can belong to another camera once a recording is deleted,
    and rotated phone video may report its unrotated size.
    """
    if not isinstance(calibration, dict) or not isinstance(calibration.get("cameras"), list) \
            or not calibration["cameras"]:
        return {"cameras": None, "problem": "Camera positions are not available for this take."}
    if not calibration.get("is_metric", False):
        return {"cameras": None,
                "problem": "Camera positions are not in metres for this take, so they are not drawn."}

    errors = calibration.get("reprojection_error_px")
    # anything but a table of camera -> error (a hand edit, say) counts as not recorded
    errors = errors if isinstance(errors, dict) else {}
    cameras = []
    try:
        for index, cam in enumerate(calibration["cameras"]):
            K = np.asarray(cam["K"], dtype=float).reshape(3, 3)
            R = np.asarray(cam["R"], dtype=float).reshape(3, 3)
            t = np.asarray(cam["t"], dtype=float).reshape(3)
            width, height = 2 * K[0, 2], 2 * K[1, 2]
            if not (np.isfinite(K).all() and np.isfinite(R).all() and np.isfinite(t).all()) \
                    or K[0, 0] <= 0 or width <= 0 or height <= 0:
                raise ValueError("bad camera")

            camera_id = str(cam.get("camera_id", f"camera {index + 1}"))
            error = errors.get(camera_id)
            error = float(error) if isinstance(error, (int, float)) and math.isfinite(error) else None
            cameras.append({
                "index": index,
                "camera_id": camera_id,
                "position": (-R.T @ t).tolist(),
                "forward": (R.T @ np.array([0.0, 0.0, 1.0])).tolist(),
                "up": (-R.T @ np.array([0.0, 1.0, 0.0])).tolist(),
                "hfov_deg": math.degrees(2 * math.atan((width / 2) / K[0, 0])),
                "aspect": float(width / height),
                "calibration_error_px": error,
                "calibration_ok": None if error is None else error < config.CALIB_GOOD_PX,
            })
    except (KeyError, TypeError, ValueError):
        return {"cameras": None, "problem": "The camera data for this take could not be read."}

    return {"cameras": cameras, "problem": None}
