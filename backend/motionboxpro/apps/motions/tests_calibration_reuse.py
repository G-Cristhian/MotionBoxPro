"""
Reusing a calibration (SPEC-wave2.md item 7, done check 10; Gianni, 2026-11-28: "4a"): a render can reuse the
calibration of any of the user's finished renders with the same number of cameras and the same video sizes camera
by camera, with a warning that the cameras must not have moved. Others are not offered, and refused if sent.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_calibration_reuse
"""
import json
from pathlib import Path
from unittest import mock

from django.contrib.auth import get_user_model
from django.urls import reverse
from rest_framework.test import APIClient

from motionboxpro.apps.recordings.models import Recording

from . import rendering
from .models import Motion, MotionRecording, MotionVersion
from .tests import RenderFailureTestCase

CALIBRATION = {"cameras": [{"name": "cam0"}, {"name": "cam1"}], "reprojection_error_px": [2.0, 3.0]}


class ReuseTestCase(RenderFailureTestCase):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.object(rendering, "start_render", return_value=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def take(self, name="Warm-up", sizes=((1920, 1080), (1280, 720)), owner=None):
        owner = owner or self.user
        motion = Motion.objects.create(owner=owner, name=name)
        for slot, (w, h) in enumerate(sizes):
            r = Recording.objects.create(owner=owner, name=f"{name} cam{slot}", performer_height=1.75, width=w, height=h)
            r.video.name = f"recording/{r.uuid}/cam{slot}.mp4"
            r.save()
            MotionRecording.objects.create(motion=motion, recording=r, camera_slot=slot)
        return motion

    def finished(self, motion, number=1, status="done", calibration=CALIBRATION):
        return MotionVersion.objects.create(motion=motion, number=number, height_m=1.75, status=status,
                                            calibration=calibration)

    def offered(self, motion):
        response = self.client.get(reverse("motion_calibrations", kwargs={"motion_uuid": motion.uuid}))
        self.assertEqual(response.status_code, 200, response.content)
        return [c["uuid"] for c in response.json()]

    def start(self, motion, calibration_from):
        url = reverse("motion_version_start", kwargs={"motion_uuid": motion.uuid})
        return self.client.post(url, {"pose_model": "mediapipe", "settings": {"calibration_from": str(calibration_from)}},
                                format="json")


class OfferedCalibrationsTests(ReuseTestCase):
    def test_finished_renders_with_matching_cameras_are_offered_from_any_of_the_users_motions(self):
        target = self.take("New take")
        same_motion = self.finished(target)
        other_motion = self.finished(self.take("Earlier take"))
        self.assertEqual(sorted(self.offered(target)), sorted([str(same_motion.uuid), str(other_motion.uuid)]))

    def test_renders_whose_cameras_do_not_match_are_not_offered(self):
        target = self.take("New take")
        self.finished(self.take("Three cameras", sizes=((1920, 1080), (1280, 720), (1280, 720))))
        self.finished(self.take("Swapped sizes", sizes=((1280, 720), (1920, 1080))))
        self.finished(self.take("Unknown size", sizes=((None, None), (1280, 720))))
        self.assertEqual(self.offered(target), [])

    def test_failed_renders_renders_without_a_calibration_and_other_users_renders_are_not_offered(self):
        target = self.take("New take")
        self.finished(self.take("Failed"), status="failed")
        self.finished(self.take("No calibration"), calibration=None)
        stranger = get_user_model().objects.create_user(email="stranger@example.com", password="unused")
        self.finished(self.take("Theirs", owner=stranger))
        self.assertEqual(self.offered(target), [])


class StartWithReuseTests(ReuseTestCase):
    def test_a_render_can_be_started_with_an_offered_calibration(self):
        target = self.take("New take")
        source = self.finished(self.take("Earlier take"))
        response = self.start(target, source.uuid)
        self.assertEqual(response.status_code, 202, response.content)
        settings = target.versions.get().settings
        self.assertEqual(settings["calibration_from"], str(source.uuid))
        self.assertEqual(settings["calibration_from_label"], '"Earlier take" version 1')

    def test_a_calibration_that_is_not_offered_is_refused_even_if_sent_by_hand(self):
        target = self.take("New take")
        stranger = get_user_model().objects.create_user(email="stranger@example.com", password="unused")
        for source in (
            self.finished(self.take("Swapped sizes", sizes=((1280, 720), (1920, 1080)))),
            self.finished(self.take("Theirs", owner=stranger)),
            self.finished(self.take("Failed"), status="failed"),
        ):
            with self.subTest(source=source.motion.name):
                response = self.start(target, source.uuid)
                self.assertEqual(response.status_code, 400, response.content)
        self.assertFalse(target.versions.exists())

    def test_the_render_reuses_the_stored_calibration_instead_of_making_one(self):
        seen = {}

        def run(video_paths, out_path, calibration_path=None, recalibrate=None, **kw):
            seen["recalibrate"] = recalibrate
            seen["file"] = json.loads(Path(calibration_path).read_text())
            raise SystemExit("stop here")

        self.use_pipeline(run)
        target = self.take("New take")
        source = self.finished(self.take("Earlier take"))
        self.start(target, source.uuid)
        rendering.render_version(target.versions.get().pk)
        self.assertEqual(seen, {"recalibrate": False, "file": CALIBRATION})

    def test_a_render_without_reuse_still_makes_its_own_calibration(self):
        seen = {}

        def run(video_paths, out_path, calibration_path=None, recalibrate=None, **kw):
            seen["recalibrate"] = recalibrate
            seen["exists"] = Path(calibration_path).exists()
            raise SystemExit("stop here")

        self.use_pipeline(run)
        target = self.take("New take")
        version = MotionVersion.objects.create(motion=target, number=1, height_m=1.75)
        rendering.render_version(version.pk)
        self.assertEqual(seen, {"recalibrate": True, "exists": False})
