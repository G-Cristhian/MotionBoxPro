"""
Compare versions (SPEC-wave2.md item 8, done check 11, issue #240): with two or more finished renders, a row each
with its pose model, settings and at-a-glance numbers.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_compare
"""
from django.contrib.auth import get_user_model
from django.urls import reverse
from rest_framework.test import APIClient

from .models import MotionVersion
from .tests import RenderFailureTestCase

METRICS = {
    "calibrate": {"reprojection_error_px": {"cam0": 2.5, "cam1": 6.0}},
    "triangulate": {"mean_reprojection_px": 4.2},
    "rig": {"bone_lengths": {"mean_std_m": 0.012}},
    "pose_final": {"missing_fraction": 0.2},
    "scale": {"upright_frames": 40},
    "timing": {"total_s": 210.0},
}


class CompareTests(RenderFailureTestCase):
    def rows(self, motion, client=None):
        response = (client or self.client).get(reverse("motion_compare", kwargs={"motion_uuid": motion.uuid}))
        return response.status_code, response.json()

    def test_each_finished_render_is_a_row_with_its_numbers_and_settings(self):
        motion = self.make_take()
        MotionVersion.objects.create(motion=motion, number=1, height_m=1.75, status="done", metrics=METRICS)
        MotionVersion.objects.create(motion=motion, number=2, height_m=1.75, status="done", pose_model="rtmpose",
                                     metrics=METRICS, settings={"smoother": "butterworth"})
        MotionVersion.objects.create(motion=motion, number=3, height_m=1.75, status="failed")
        MotionVersion.objects.create(motion=motion, number=4, height_m=1.75, status="running")
        status, rows = self.rows(motion)
        self.assertEqual(status, 200)
        self.assertEqual([r["number"] for r in rows], [1, 2])
        self.assertEqual(rows[1]["pose_model"], "rtmpose")
        self.assertEqual(rows[1]["settings"]["smoother"], "butterworth")
        self.assertEqual(rows[0]["settings"]["smoother"], "savgol")
        g = rows[0]["glance"]
        self.assertEqual((g["calibration_worst_px"], g["triangulation_mean_px"], g["upright_frames"], g["total_s"]),
                         (6.0, 4.2, 40, 210.0))
        self.assertAlmostEqual(g["bone_spread_mm"], 12.0)
        self.assertAlmostEqual(g["missing_percent"], 20.0)

    def test_someone_elses_motion_cannot_be_compared(self):
        motion = self.make_take()
        other = get_user_model().objects.create_user(email="stranger@example.com", password="unused")
        client = APIClient()
        client.force_authenticate(other)
        self.assertEqual(self.rows(motion, client)[0], 404)
