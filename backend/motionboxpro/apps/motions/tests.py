"""
Downloads from the website (SPEC.md done checks 9 to 12): one export address per
version with a format choice, and the version facts the Export tab shows.
"""
import csv
import io
import json

from django.contrib.auth import get_user_model
from django.test import TestCase

from mocap_pipeline.joints import MEDIAPIPE_JOINTS

from .models import Motion, MotionVersion

BVH = "HIERARCHY\nROOT Hip\n{\n}\nMOTION\nFrames: 2\nFrame Time: 0.03333333\n0 0 0 0 0 0\n1 1 1 1 1 1\n"


def out3d():
    """Two frames of the pipeline's out3d.json: every joint named, NOSE missing in frame 1."""
    frames = []
    for f, t in enumerate((0.0, 0.0333)):
        marks = {name: {"x": 0.1 * i, "y": 1.0 + f, "z": -0.25} for i, name in enumerate(MEDIAPIPE_JOINTS)}
        if f == 1:
            marks["NOSE"] = None
        frames.append({"t": t, "landmarks": marks})
    return frames


class ExportTests(TestCase):
    def setUp(self):
        User = get_user_model()
        self.user = User.objects.create_user(email="owner@example.com", password="pw-123456")
        self.other = User.objects.create_user(email="other@example.com", password="pw-123456")
        self.motion = Motion.objects.create(owner=self.user, name="Walk")
        MotionVersion.objects.create(motion=self.motion, number=1, status=MotionVersion.Status.FAILED,
                                     error="Calibration failed")
        self.done = MotionVersion.objects.create(
            motion=self.motion, number=2, status=MotionVersion.Status.DONE, out3d=out3d(), bvh=BVH,
            fps=30.0, frame_count=2, duration_s=0.0333)
        MotionVersion.objects.create(motion=self.motion, number=3, status=MotionVersion.Status.RUNNING)
        self.client.force_login(self.user)

    def url(self, number, file_format):
        return f"/api/v1/motions/{self.motion.uuid}/versions/{number}/export/{file_format}/"

    def test_each_format_downloads_under_the_motion_and_version_name(self):
        # checks 9 and 10
        for file_format in ("bvh", "json", "csv"):
            response = self.client.get(self.url(2, file_format))
            self.assertEqual(response.status_code, 200, file_format)
            self.assertEqual(response["Content-Disposition"], f'attachment; filename="walk-v2.{file_format}"')

        bvh = self.client.get(self.url(2, "bvh"))
        self.assertEqual(bvh.content.decode(), BVH)                     # exactly what the viewer plays

        data = json.loads(self.client.get(self.url(2, "json")).content)
        self.assertEqual(data, out3d())                                  # the joints the pipeline wrote

        response = self.client.get(self.url(2, "csv"))
        self.assertTrue(response["Content-Type"].startswith("text/csv"))
        rows = list(csv.reader(io.StringIO(response.content.decode())))
        header = ["t"] + [f"{name}_{axis}" for name in MEDIAPIPE_JOINTS for axis in "xyz"]
        self.assertEqual(rows[0], header)
        self.assertEqual(len(rows), 3)                                   # header + one row per frame
        self.assertEqual(rows[1][:4], ["0.0", "0.0", "1.0", "-0.25"])
        self.assertEqual(rows[2][:4], ["0.0333", "", "", ""])          # NOSE missing: empty cells
        self.assertEqual(float(rows[2][header.index("LEFT_EYE_INNER_x")]), 0.1)

    def test_problem_states_answer_with_a_reason(self):
        # check 12
        failed = self.client.get(self.url(1, "bvh"))
        self.assertEqual(failed.status_code, 404)
        self.assertIn("failed", failed.json()["detail"])
        running = self.client.get(self.url(3, "csv"))
        self.assertEqual(running.status_code, 404)
        self.assertIn("still processing", running.json()["detail"])
        self.assertEqual(self.client.get(self.url(9, "bvh")).status_code, 404)

        unknown = self.client.get(self.url(2, "fbx"))
        self.assertEqual(unknown.status_code, 400)
        self.assertIn("bvh, json or csv", unknown.json()["detail"])

        self.client.force_login(self.other)                              # someone else's motion
        self.assertEqual(self.client.get(self.url(2, "bvh")).status_code, 404)
        self.client.logout()                                             # signed out
        self.assertIn(self.client.get(self.url(2, "bvh")).status_code, (401, 403))

    def test_the_file_name_header_is_readable_from_the_website(self):
        # the React app runs on another origin (settings.CORS_ALLOWED_ORIGINS), so the browser
        # hides Content-Disposition from it unless the server exposes it
        response = self.client.get(self.url(2, "csv"), HTTP_ORIGIN="http://localhost:5173")
        self.assertIn("content-disposition", response["Access-Control-Expose-Headers"].lower())

    def test_a_motion_without_a_name_still_gets_a_file_name(self):
        self.motion.name = "  !!  "
        self.motion.save()
        response = self.client.get(self.url(2, "json"))
        self.assertEqual(response["Content-Disposition"], 'attachment; filename="motion-v2.json"')

    def test_versions_list_their_frame_rate_and_duration(self):
        # check 11: the Export tab shows the real numbers instead of a fixed "60 fps"
        versions = self.client.get(f"/api/v1/motions/{self.motion.uuid}/").json()["versions"]
        done = next(v for v in versions if v["number"] == 2)
        self.assertEqual((done["fps"], done["frame_count"], done["duration_s"]), (30.0, 2, 0.0333))
        running = next(v for v in versions if v["number"] == 3)
        self.assertEqual((running["fps"], running["frame_count"], running["duration_s"]), (None, None, None))
