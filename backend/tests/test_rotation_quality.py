"""
Stage 3 rotation quality (SPEC.md done checks 1 to 7): the angle numbers in the
BVH, the twist of arms and legs, and the new foot, hand and head rotations.
"""
import numpy as np
from scipy.spatial.transform import Rotation

from mocap_pipeline.stage3_rig import rotations


def _matrices(euler_zxy_degrees):
    """(F, J, 3) intrinsic ZXY angles -> (F, J, 3, 3) rotation matrices."""
    e = np.asarray(euler_zxy_degrees, dtype=float)
    return Rotation.from_euler("ZXY", e.reshape(-1, 3), degrees=True).as_matrix().reshape(e.shape[:-1] + (3, 3))


def test_angles_crossing_the_set_switch_do_not_jump():
    # Check 6 (#123 part 2): every rotation has two ZXY angle sets, and SciPy always
    # returns the one with the middle angle in [-90, 90]. A joint whose X angle passes
    # 90 degrees is written by the fixed rule with Z and Y jumping by 180 degrees
    # although the joint barely moved. Joint 0: X from 60.5 to 120.5 degrees in
    # 1-degree steps. Joint 1: the same, the other way, with Z also crossing 180.
    # Joint 2: an ordinary turn that never crosses, which must come out as given.
    F = 61
    x = 60.5 + np.arange(F)
    path = np.zeros((F, 3, 3))
    path[:, 0] = np.column_stack([np.full(F, 30.0), x, np.full(F, 20.0)])
    path[:, 1] = np.column_stack([150.0 + np.arange(F), x[::-1], np.full(F, -40.0)])
    path[:, 2] = np.column_stack([np.linspace(-20, 20, F), np.linspace(-30, 30, F), np.linspace(10, 50, F)])
    local = _matrices(path)

    euler = rotations.to_euler_degrees(local, "ZXY")

    steps = np.abs(np.diff(euler, axis=0))
    assert steps.max() < 90.0, f"largest step {steps.max():.1f} degrees"
    assert steps.max() < 3.0                     # every real step here is at most 1 degree per angle
    # every frame is still the same rotation
    assert np.allclose(_matrices(euler), local, atol=1e-6)
    assert np.allclose(euler[:, 2], path[:, 2], atol=1e-6)
