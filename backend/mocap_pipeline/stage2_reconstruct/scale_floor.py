"""
Stage 2b, second half: things the calibration does not provide.

The calibration result has no real-world scale and is expressed in camera
0's frame. A rig file needs metres, a floor and an up direction.

Input : CameraRig (arbitrary units) + a rough Pose3D triangulated with it.
Output: the same CameraRig converted to metres, Y up, floor at Y = 0.

World axes after this step: Y up, Z pointing from the performer towards
camera 0 (along the floor), X to the right as seen from camera 0. The origin
is on the floor under the middle of where the performer's feet were.
"""
from __future__ import annotations

import numpy as np

from .. import config, metrics
from ..joints import JOINT_INDEX
from ..schemas import Camera, CameraRig, Pose3D


def _mid(points, *names):
    """Average of the named joints, (F, 3)."""
    return np.mean([points[:, JOINT_INDEX[n]] for n in names], axis=0)


# the joint pairs the stance test uses, from the feet up: (joint name, one, both)
_STANCE_PAIRS = (("HEEL", "heel", "heels"), ("KNEE", "knee", "knees"), ("HIP", "hip", "hips"),
                 ("SHOULDER", "shoulder", "shoulders"), ("EAR", "ear", "ears"))


def _frames(n: int, word: str = "frame") -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


def _unseen_while_maybe_upright(points):
    """Frames where a stance joint is missing but the joints that were seen still stand on one line, so the performer
    may have been upright there, and what was missing in them: (number of such frames, {"left ear": frames, ...}).

    The line runs from the lowest to the highest pair with both sides seen (at least two such pairs, and three pairs
    seen in all). A pair with both sides seen must lie within UPRIGHT_MAX_DEVIATION of that line, as in _body_axis; a
    pair with one side seen may also sit half a body width (the widest complete pair) to the side, as one side does.
    A frame that is plainly not upright (a knee seen well off the line) does not count, whatever was missing in it:
    there the stance is the cause, not the cameras."""
    names = [pair for pair, _, _ in _STANCE_PAIRS]
    left = points[:, [JOINT_INDEX[f"LEFT_{n}"] for n in names]]     # (F, 5, 3), feet up
    right = points[:, [JOINT_INDEX[f"RIGHT_{n}"] for n in names]]
    seen_left = np.isfinite(left).all(axis=2)
    seen_right = np.isfinite(right).all(axis=2)
    both = seen_left & seen_right
    count, missing = 0, {}
    for f in np.flatnonzero(~both.all(axis=1)):
        complete = np.flatnonzero(both[f])
        single = np.flatnonzero(seen_left[f] ^ seen_right[f])
        if len(complete) < 2 or len(complete) + len(single) < 3:
            continue
        middle = (left[f] + right[f]) / 2
        low, high = middle[complete[0]], middle[complete[-1]]
        axis = high - low
        length = float(np.linalg.norm(axis))
        if not length:
            continue
        unit = axis / length
        tolerance = config.UPRIGHT_MAX_DEVIATION * length
        half_width = max(float(np.linalg.norm(left[f, i] - right[f, i])) for i in complete) / 2

        def off_line(p):
            v = p - low
            return float(np.linalg.norm(v - np.dot(v, unit) * unit))

        if any(off_line(middle[i]) > tolerance for i in complete[1:-1]):
            continue
        if any(off_line(left[f, i] if seen_left[f, i] else right[f, i]) > tolerance + half_width for i in single):
            continue
        count += 1
        for i, (_, one, two) in enumerate(_STANCE_PAIRS):
            if not seen_left[f, i] and not seen_right[f, i]:
                label = f"both {two}"
            elif not seen_left[f, i] or not seen_right[f, i]:
                label = f"{'left' if not seen_left[f, i] else 'right'} {one}"
            else:
                continue
            missing[label] = missing.get(label, 0) + 1
    return count, missing


def _body_axis(points):
    """Heel-to-ear vectors and which frames are standing upright."""
    heel = _mid(points, "LEFT_HEEL", "RIGHT_HEEL")
    ear = _mid(points, "LEFT_EAR", "RIGHT_EAR")
    axis = ear - heel
    length = np.linalg.norm(axis, axis=1)

    with np.errstate(invalid="ignore", divide="ignore"):
        unit = axis / length[:, None]

    # upright: knees, hips and shoulders all close to the heel-ear line
    with np.errstate(invalid="ignore"):
        upright = np.isfinite(length) & (length > 0)

    for names in (("LEFT_KNEE", "RIGHT_KNEE"), ("LEFT_HIP", "RIGHT_HIP"),
                  ("LEFT_SHOULDER", "RIGHT_SHOULDER")):
        v = _mid(points, *names) - heel
        off_line = np.linalg.norm(v - np.sum(v * unit, axis=1)[:, None] * unit, axis=1)

        with np.errstate(invalid="ignore"):
            upright &= off_line <= config.UPRIGHT_MAX_DEVIATION * length

    return unit, length, upright


def scale_factor_from_height(pose: Pose3D, performer_height_m: float) -> float:
    """
      1. Pick frames where the performer stands upright (heels, knees, hips,
         shoulders and ears roughly on one line).
      2. Measure heel-to-ear distance in rig units. Ears are the highest
         reliable landmark; the top of the skull and the heel's height above
         the floor are added as fixed offsets (config).
      3. Return (height minus offsets) / median(measured).
    """
    _, length, upright = _body_axis(pose.points)
    metrics.record("scale.upright_frames", int(upright.sum()))
    # A frame's stance can only be judged when both ears and both heels (the heel-to-ear line) and both knees, hips
    # and shoulders (checked against that line) were triangulated: _mid averages left and right, so one missing side
    # leaves nothing to measure. When unseen joints may be what is short, say so: telling a performer who stood still
    # to "stand upright" sends them to fix the wrong thing (issue #121). A joint is also missing when the cameras saw
    # it but their views did not line up (triangulate drops it: a poor calibration), and the run stops here before the
    # calibration warning is printed, so the message names that cause too.
    measurable = int((np.isfinite(length) & (length > 0)).sum())
    if measurable < config.MIN_UPRIGHT_FRAMES:
        raise ValueError(
            f"the ears and heels were seen by two cameras, and lined up between them, in only "
            f"{_frames(measurable)}, need {config.MIN_UPRIGHT_FRAMES} to measure the performer's height (keep the "
            f"whole body, head to feet, in view of at least two cameras while standing still; if it was in view, the "
            f"calibration may be off: add --recalibrate)")
    upright_frames = int(upright.sum())
    if upright_frames < config.MIN_UPRIGHT_FRAMES:
        message = (f"only {_frames(upright_frames)} with the performer standing upright, need "
                   f"{config.MIN_UPRIGHT_FRAMES} to measure their height")
        maybe, missing = _unseen_while_maybe_upright(pose.points)
        # Name the missing joints only when the frames that may have been upright could have made up the shortfall;
        # otherwise the stance is the cause whatever the cameras missed.
        if upright_frames + maybe >= config.MIN_UPRIGHT_FRAMES:
            # most frames first; a tie goes feet up
            rank = {f"{side} {word}": i for i, (_, one, two) in enumerate(_STANCE_PAIRS)
                    for side, word in (("both", two), ("left", one), ("right", one))}
            counts = sorted(missing.items(), key=lambda item: (-item[1], rank[item[0]]))
            named = [f"{'' if label.startswith('both') else 'the '}{label} ({_frames(n)})" for label, n in counts]
            listed = named[0] if len(named) == 1 else ", ".join(named[:-1]) + " and " + named[-1]
            verb = "was" if len(named) == 1 and not listed.startswith("both") else "were"
            raise ValueError(
                f"{message}; in {_frames(maybe, 'other frame')} the performer may have been standing upright, but "
                f"{listed} {verb} not seen by two cameras, or did not line up between them (stand still for a "
                f"moment, facing the cameras, with the whole body, head to feet, in view of at least two cameras; if "
                f"it was in view, the calibration may be off: add --recalibrate)")
        raise ValueError(f"{message} (stand still for a moment, facing the cameras)")

    heel_to_ear_m = performer_height_m - config.HEAD_TOP_ABOVE_EARS_M - config.HEEL_ABOVE_FLOOR_M

    return heel_to_ear_m / float(np.median(length[upright]))


def estimate_floor(pose: Pose3D):
    """
      1. Rough up direction: the median heel-to-ear direction while upright.
      2. Collect heel and toe positions over all frames and keep the lowest
         ones along that direction (feet on the ground).
      3. Fit a plane to them (least squares). If the feet barely moved, the
         plane is unreliable and the rough up direction is used instead.
      4. Return the plane's normal (pointing towards the head) and a point on
         the floor (the heel landmarks sit config.HEEL_ABOVE_FLOOR_M above it,
         in the pose's units, so call this on a metric pose).
    """
    points = pose.points
    unit, _, upright = _body_axis(points)
    frames = upright if upright.sum() >= config.MIN_UPRIGHT_FRAMES else np.isfinite(unit).all(axis=1)
    up = np.median(unit[frames], axis=0)
    up /= np.linalg.norm(up)

    feet = points[:, [JOINT_INDEX[n] for n in
                      ("LEFT_HEEL", "RIGHT_HEEL", "LEFT_FOOT_INDEX", "RIGHT_FOOT_INDEX")]].reshape(-1, 3)
    feet = feet[np.isfinite(feet).all(axis=1)]

    if len(feet) < 10:
        raise ValueError("feet seen in too few frames to find the floor")
    
    heights = feet @ up
    low = feet[heights <= np.quantile(heights, config.FLOOR_LOWEST_FRACTION)]
    centre = low.mean(axis=0)

    # plane through the low foot points: the normal is the direction they vary least in
    _, s, vt = np.linalg.svd(low - centre, full_matrices=False)
    normal = vt[2] if np.dot(vt[2], up) >= 0 else -vt[2]
    spread_ok = s[1] > 3 * s[2]            # the feet covered an area, not a line or a spot
    tilt_deg = float(np.degrees(np.arccos(np.clip(np.dot(normal, up), -1, 1))))
    tilt_ok = tilt_deg < 30
    metrics.record("floor", {
        "foot_points": int(len(feet)), "low_points": int(len(low)),
        "plane_fit_residual": float(s[2] / np.sqrt(len(low))),   # rms distance of the low points to the plane, pose units
        "spread_ratio": float(s[1] / s[2]) if s[2] > 0 else None,
        "tilt_from_body_up_deg": tilt_deg, "plane_used": bool(spread_ok and tilt_ok)})

    if not (spread_ok and tilt_ok):
        normal = up

    point = centre - normal * config.HEEL_ABOVE_FLOOR_M

    return normal, point


def make_metric(rig: CameraRig, pose: Pose3D, performer_height_m: float,
                rescale: bool = True) -> CameraRig:
    """
      1. Scale every camera's t by scale_factor_from_height (skipped with
         rescale=False, for a rig already in metres).
      2. Build the rotation that maps the floor normal to +Y (Z towards
         camera 0, X to its right) and the translation that puts the floor
         at Y = 0, under the middle of the performer's footprint.
      3. Apply that world transform to every camera's R and t.
      4. Set rig.is_metric = True.
    """
    scale = scale_factor_from_height(pose, performer_height_m) if rescale else 1.0
    metrics.record("scale.metres_per_unit", float(scale))
    metrics.record("scale.rescaled_from_height", bool(rescale))
    scaled = Pose3D(fps=pose.fps, points=pose.points * scale, num_views=pose.num_views)
    normal, floor_point = estimate_floor(scaled)

    # camera 0's centre, in the scaled old world
    cam0 = rig.cameras[0]
    c0 = -cam0.R.T @ (cam0.t * scale)
    toward = c0 - floor_point
    toward -= np.dot(toward, normal) * normal

    if np.linalg.norm(toward) < 1e-9:
        toward = np.cross(normal, [1.0, 0.0, 0.0])

    z = toward / np.linalg.norm(toward)
    y = normal
    x = np.cross(y, z)
    A = np.array([x, y, z])                 # new world axes, as rows in old coordinates

    cameras = []

    for cam in rig.cameras:
        t = cam.t * scale
        # x_cam = R X_old + t and X_old = A^T X_new + floor_point
        R_new = cam.R @ A.T
        t_new = t + cam.R @ floor_point
        cameras.append(Camera(camera_id=cam.camera_id, K=cam.K, R=R_new, t=t_new))

    print(f"Scale: {scale:.4f} m per unit, floor found, Y up")
    
    return CameraRig(cameras=cameras, reprojection_error_px=dict(rig.reprojection_error_px), is_metric=True)
