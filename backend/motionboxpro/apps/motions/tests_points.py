"""
The per-camera 2D points file kept beside each version (desktop port SPEC done check 13, points_files.py): stored
by the real _keep_metrics then _keep_outputs from a render's folder, served gzip-encoded, matched to recordings,
never fatal, and deleted with its version.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_points
"""
import gzip
import io
import json
import shutil
import tempfile
from pathlib import Path

from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from rest_framework.test import APIClient

from motionboxpro.apps.recordings.models import Recording
from mocap_pipeline import io as io_mod
from mocap_pipeline.joints import JOINT_INDEX
from tests.test_report import CLAPS, FRAMES, write_run

from . import points_files, rendering
from .models import Motion, MotionRecording, MotionVersion

MEDIA = Path(tempfile.mkdtemp(prefix="points-media-"))


def render_folder(folder: Path, frames: int = FRAMES, missing: str | None = None, confidence: dict | None = None):
    """
    A render's folder as the pipeline leaves it, for 3 cameras cam0 to cam2 (tests/test_report.py). `confidence`
    sets a joint's confidence on every frame, in every camera ({"LEFT_EAR": 0.3}) or in some ({"NOSE": (0.4, ["cam0"])}).
    """
    write_run(folder)
    for joint, value in (confidence or {}).items():
        value, cams = value if isinstance(value, tuple) else (value, ("cam0", "cam1", "cam2"))
        for cid in cams:
            path = str(folder / f"out3d.keypoints.{cid}.npz")
            kp = io_mod.load_keypoints(path)
            kp.confidence[:, JOINT_INDEX[joint]] = value
            io_mod.save_keypoints(kp, path, fingerprint={})
    (folder / "out3d.json").write_text(json.dumps([{"t": i / 30, "landmarks": {}} for i in range(frames)]))
    (folder / "out3d.bvh").write_text("HIERARCHY\n")
    if missing:
        (folder / missing).unlink()


@override_settings(MEDIA_ROOT=str(MEDIA))
class PointsFileTests(TestCase):
    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(MEDIA, ignore_errors=True)
        super().tearDownClass()

    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="unused")
        self.motion = Motion.objects.create(owner=self.user, name="Walk")
        for slot, stem in enumerate(["cam2", "cam0", "cam1"]):   # slots in another order than the pipeline's
            recording = Recording.objects.create(owner=self.user, name=f"Phone {stem[-1]}", video=f"recording/x/{stem}.mov")
            MotionRecording.objects.create(motion=self.motion, recording=recording, camera_slot=slot)
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def rendered(self, number=1, **folder_args):
        version = MotionVersion.objects.create(motion=self.motion, number=number, status="running")
        with tempfile.TemporaryDirectory() as folder:
            render_folder(Path(folder), **folder_args)
            rendering._keep_metrics(version, Path(folder), io.StringIO())
            rendering._keep_outputs(version, Path(folder))
        version.status = "done"
        version.save()
        return version

    def get(self, what, number=1, client=None):
        return (client or self.client).get(f"/api/v1/motions/{self.motion.uuid}/versions/{number}/{what}/")

    def test_a_render_keeps_each_cameras_points_confidence_and_clap(self):
        version = self.rendered()
        self.assertTrue(points_files.exists(version))
        response = self.get("points2d")
        self.assertEqual((response.status_code, response["Content-Encoding"]), (200, "gzip"))
        data = json.loads(gzip.decompress(b"".join(response.streaming_content) if response.streaming else response.content))
        self.assertEqual(len(data["times"]), FRAMES)
        self.assertEqual([c["id"] for c in data["cameras"]], ["cam0", "cam1", "cam2"])
        cam = data["cameras"][1]
        self.assertEqual(cam["clap_time_s"], CLAPS["cam1"])
        self.assertEqual(len(cam["detected"]), FRAMES)
        self.assertEqual(len(cam["detected"][0]), len(data["joints"]))
        self.assertEqual(cam["confidence"][0][0], 1.0)
        # only the joints the skeleton is made from
        self.assertNotIn("LEFT_EYE_INNER", data["joints"])

    def stored(self, version):
        return json.loads(gzip.decompress(points_files.read(version)))

    def test_a_joint_no_camera_was_ever_sure_of_is_still_in_the_file(self):
        # scan F3: it vanished from the 2D view instead of showing as too unsure
        data = self.stored(self.rendered(confidence={"LEFT_EAR": 0.3}))
        self.assertIn("LEFT_EAR", data["joints"])
        ear = data["joints"].index("LEFT_EAR")
        self.assertEqual(data["cameras"][0]["confidence"][4][ear], 0.3)

    def test_a_point_just_under_the_pipelines_cut_is_stored_under_it(self):
        # scan F6: 0.4999 was stored as 0.5, and the page called the point used
        data = self.stored(self.rendered(confidence={"LEFT_WRIST": (0.4999, ["cam0"])}))
        wrist = data["joints"].index("LEFT_WRIST")
        self.assertLess(data["cameras"][0]["confidence"][4][wrist], data["min_confidence"])

    def test_results_say_which_recording_each_cameras_video_is_by_name_not_order(self):
        self.rendered()
        body = self.get("results").json()
        self.assertTrue(body["has_points2d"])
        cams = body["video_cameras"]
        self.assertEqual(cams["cam0"]["slot"], 1)
        self.assertEqual(cams["cam2"]["slot"], 0)
        recording = MotionRecording.objects.get(motion=self.motion, camera_slot=1).recording
        self.assertEqual(cams["cam0"]["recording"], str(recording.uuid))
        self.assertEqual(cams["cam0"]["label"], "Camera 2 · Phone 0")

    def test_two_recordings_with_the_same_file_name_are_matched_to_neither(self):
        other = Recording.objects.create(owner=self.user, name="Copy", video="recording/y/cam0.mov")
        MotionRecording.objects.create(motion=self.motion, recording=other, camera_slot=3)
        self.rendered()
        self.assertNotIn("cam0", self.get("results").json()["video_cameras"])

    def test_missing_run_files_never_fail_the_render_and_the_page_gets_a_reason(self):
        version = self.rendered(missing="out3d.sync.json")
        self.assertEqual(version.status, "done")
        self.assertFalse(points_files.exists(version))
        body = self.get("results").json()
        self.assertFalse(body["has_points2d"])
        self.assertIn("camera points were not stored", body["points2d_reason"])
        self.assertEqual(self.get("points2d").status_code, 404)

    def test_points_for_another_frame_count_are_not_stored(self):
        version = self.rendered(frames=FRAMES - 1)
        self.assertFalse(points_files.exists(version))
        self.assertFalse(version.metrics["points2d"]["stored"])

    def test_a_version_rendered_before_this_change_says_so(self):
        MotionVersion.objects.create(motion=self.motion, number=1, status="done")
        body = self.get("results").json()
        self.assertEqual(body["points2d_reason"], "This version was rendered before camera points were stored.")

    def test_someone_elses_points_are_not_found_and_logged_out_is_refused(self):
        self.rendered()
        other = APIClient()
        other.force_authenticate(get_user_model().objects.create_user(email="other@example.com", password="unused"))
        self.assertEqual(self.get("points2d", client=other).status_code, 404)
        self.assertIn(self.get("points2d", client=APIClient()).status_code, (401, 403))

    def test_deleting_a_version_removes_its_points_file(self):
        version = self.rendered()
        with self.captureOnCommitCallbacks(execute=True):
            version.delete()
        self.assertFalse(points_files.exists(version))
