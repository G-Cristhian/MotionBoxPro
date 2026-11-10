"""
The results endpoint the website's take results view reads (SPEC.md done checks 2, 3 and 10):
GET /api/v1/motions/<uuid>/versions/<n>/results/.

Run from backend/: python manage.py test motionboxpro.apps.motions
"""
import json
import tempfile
from pathlib import Path

from django.test import TestCase
from rest_framework.test import APIClient

from mocap_pipeline.io import save_rig
from mocap_pipeline.schemas import CameraRig
from mocap_pipeline.stage2_reconstruct.calibrate import initial_intrinsics
from motionboxpro.apps.accounts.models import User
from motionboxpro.apps.recordings.models import Recording
from tests.synthetic_scene import look_at_camera

from .models import Motion, MotionRecording, MotionVersion


def calibration(errors, is_metric=True):
    """A calibration.json for three cameras around the origin, as the pipeline saves it."""
    K = initial_intrinsics(1920, 1080, 65.0)
    cams = [look_at_camera(f"cam{i}", position, (0, 0.9, 0), K)
            for i, position in enumerate([(0, 1.4, 3), (3, 1.4, 0), (-3, 1.4, 0)])]
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "calibration.json"
        save_rig(CameraRig(cameras=cams, reprojection_error_px=errors, is_metric=is_metric), str(path))
        return json.loads(path.read_text())


class ResultsEndpointTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(email="owner@example.com", password="pw")
        self.other = User.objects.create_user(email="other@example.com", password="pw")
        self.motion = Motion.objects.create(owner=self.user, name="Walk")
        for slot, name in enumerate(["Front phone", "Left phone", "Right phone"]):
            recording = Recording.objects.create(owner=self.user, name=name, video=f"v{slot}.mp4",
                                                 width=1920, height=1080, fps=30.0)
            MotionRecording.objects.create(motion=self.motion, recording=recording, camera_slot=slot)
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def version(self, number=1, **fields):
        return MotionVersion.objects.create(motion=self.motion, number=number, **fields)

    def results(self, number=1, client=None):
        return (client or self.client).get(f"/api/v1/motions/{self.motion.uuid}/versions/{number}/results/")

    def test_a_done_version_lists_its_cameras_with_names_positions_and_calibration(self):
        self.version(status="done", fps=30.0, frame_count=301, duration_s=10.0,
                     calibration=calibration({"cam0": 1.2, "cam1": 4.8, "cam2": 0.9}))
        body = self.results().json()
        self.assertEqual(body["status"], "done")
        self.assertEqual(body["frame_count"], 301)
        self.assertIsNone(body["cameras_problem"])
        self.assertEqual([c["label"] for c in body["cameras"]],
                         ["Camera 1 · Front phone", "Camera 2 · Left phone", "Camera 3 · Right phone"])
        self.assertAlmostEqual(body["cameras"][1]["position"][0], 3.0, places=6)
        self.assertEqual([c["calibration_ok"] for c in body["cameras"]], [True, False, True])
        self.assertEqual(body["calibration_good_px"], 3.0)

    def test_the_table_of_skeleton_joints_to_measured_joints_comes_with_it(self):
        self.version(status="done", calibration=calibration({}))
        sources = self.results().json()["rig_sources"]
        self.assertEqual(sources["LeftKnee"], ["LEFT_KNEE"])
        self.assertEqual(sorted(sources["Head"]), ["LEFT_EAR", "LEFT_SHOULDER", "RIGHT_EAR", "RIGHT_SHOULDER"])

    def test_queued_running_and_failed_versions_answer_with_their_status(self):
        self.version(1, status="queued")
        self.version(2, status="running", stage="triangulating")
        self.version(3, status="failed", error="Too few cameras.")
        self.assertEqual(self.results(1).json()["status"], "queued")
        running = self.results(2).json()
        self.assertEqual((running["status"], running["stage"], running["stage_label"]),
                         ("running", "triangulating", "Triangulating"))
        failed = self.results(3)
        self.assertEqual(failed.status_code, 200)
        self.assertEqual(failed.json()["error"], "Too few cameras.")
        self.assertIsNone(failed.json()["cameras"])

    def test_a_calibration_not_in_metres_or_missing_gives_no_cameras_and_a_reason(self):
        self.version(1, status="done", calibration=calibration({"cam0": 1.0}, is_metric=False))
        self.version(2, status="done", calibration=None)
        for number in (1, 2):
            body = self.results(number).json()
            self.assertIsNone(body["cameras"])
            self.assertTrue(body["cameras_problem"])

    def test_when_the_cameras_changed_since_the_render_labels_fall_back_to_numbers(self):
        self.version(status="done", calibration=calibration({}))
        MotionRecording.objects.filter(motion=self.motion, camera_slot=2).delete()
        labels = [c["label"] for c in self.results().json()["cameras"]]
        self.assertEqual(labels, ["Camera 1", "Camera 2", "Camera 3"])

    def test_a_manual_edit_shows_the_cameras_of_the_version_it_was_edited_from(self):
        parent = self.version(1, status="done", calibration=calibration({"cam0": 1.0}))
        self.version(2, status="done", source="manual", parent=parent, calibration=None)
        body = self.results(2).json()
        self.assertIsNone(body["cameras_problem"])
        self.assertEqual(len(body["cameras"]), 3)

    def test_the_field_of_view_comes_from_the_calibration_not_the_stored_video_size(self):
        """
        Calibration never refines the lens (calibrate.py, only_extrinsics=True), so its principal
        point gives the decoded frame size. The recordings' stored sizes can disagree (a deleted
        recording shifts them; rotated phone video may report the unrotated size), so they are not used.
        """
        self.version(status="done", calibration=calibration({}))
        Recording.objects.filter(owner=self.user).update(width=1080, height=1920)
        for camera in self.results().json()["cameras"]:
            self.assertAlmostEqual(camera["hfov_deg"], 65.0, places=3)
            self.assertAlmostEqual(camera["aspect"], 16 / 9, places=6)

    def test_no_quality_data_is_stored_yet(self):
        self.version(status="done", calibration=calibration({}))
        self.assertIs(self.results().json()["has_quality"], False)

    def test_the_colour_cut_offs_come_from_the_pipeline_config(self):
        self.version(status="done", calibration=calibration({}))
        self.assertEqual(self.results().json()["thresholds_px"], {"good": 3.0, "bad": 10.0})

    def test_someone_elses_motion_or_an_unknown_version_is_not_found(self):
        self.version(status="done", calibration=calibration({}))
        stranger = APIClient()
        stranger.force_authenticate(self.other)
        self.assertEqual(self.results(client=stranger).status_code, 404)
        self.assertEqual(self.results(9).status_code, 404)

    def test_logged_out_is_refused(self):
        self.version(status="done", calibration=calibration({}))
        self.assertIn(self.results(client=APIClient()).status_code, (401, 403))
