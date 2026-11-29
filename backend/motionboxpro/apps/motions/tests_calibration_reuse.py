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

# as the pipeline saves it (mocap_pipeline/io.py save_rig): cameras named after their video's file stem
EYE = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
CALIBRATION = {
    "is_metric": True,
    "reprojection_error_px": {"cam0": 2.0, "cam1": 3.5},
    "cameras": [{"camera_id": f"cam{i}", "K": EYE, "R": EYE, "t": [0, 0, i]} for i in range(2)],
}


class ReuseTestCase(RenderFailureTestCase):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.object(rendering, "start_render", return_value=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def take(self, name="Warm-up", sizes=((1920, 1080), (1280, 720)), owner=None):
        owner = owner or self.user
        motion = Motion.objects.create(owner=owner, name=name, performer_height=1.75)
        for slot, (w, h) in enumerate(sizes):
            r = Recording.objects.create(owner=owner, name=f"{name} cam{slot}", performer_height=1.75, width=w, height=h)
            r.video.name = f"recording/{r.uuid}/cam{slot}.mp4"
            r.save()
            MotionRecording.objects.create(motion=motion, recording=r, camera_slot=slot)
        return motion

    def finished(self, motion, number=1, status="done", calibration=CALIBRATION):
        return MotionVersion.objects.create(motion=motion, number=number, height_m=1.75, status=status,
                                            calibration=calibration)

    def listed(self, motion):
        response = self.client.get(reverse("motion_calibrations", kwargs={"motion_uuid": motion.uuid}))
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()

    def offered(self, motion):
        return [c["uuid"] for c in self.listed(motion)["calibrations"] if c["usable"]]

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
        # same take's files here (cam0, cam1), so the camera names stay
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


class ReuseFollowsTheCamerasTests(ReuseTestCase):
    """Fix plan items 2, 3, 4 and 10."""

    def test_a_calibration_whose_cameras_are_in_another_order_is_not_offered(self):
        source_motion = self.take("Earlier take", sizes=((1920, 1080), (1920, 1080)))
        self.finished(source_motion)
        # the same two recordings, the other way round
        target = Motion.objects.create(owner=self.user, name="Reordered")
        for slot, link in enumerate(reversed(list(source_motion.motion_recordings.order_by("camera_slot")))):
            MotionRecording.objects.create(motion=target, recording=link.recording, camera_slot=slot)
        self.assertEqual(self.offered(target), [])

    def test_a_calibration_made_at_another_height_is_listed_as_unusable_and_refused(self):
        target = self.take("New take")
        source = self.finished(self.take("Earlier take"))
        MotionVersion.objects.filter(pk=source.pk).update(height_m=1.60)
        listed = self.listed(target)["calibrations"]
        self.assertEqual(len(listed), 1)
        self.assertFalse(listed[0]["usable"])
        self.assertIn("1.60", listed[0]["why_not"])
        self.assertEqual(self.start(target, source.uuid).status_code, 400)

    def test_the_list_shows_each_calibrations_worst_camera_error_and_its_cameras(self):
        target = self.take("New take")
        self.finished(self.take("Earlier take"))
        row = self.listed(target)["calibrations"][0]
        self.assertEqual(row["worst_error_px"], 3.5)
        self.assertEqual(row["cameras"], ["Earlier take cam0", "Earlier take cam1"])

    def test_unknown_video_sizes_are_said_as_such(self):
        target = self.take("New take", sizes=((None, None), (1280, 720)))
        self.assertFalse(self.listed(target)["sizes_known"])

    def test_a_calibration_from_another_take_is_renamed_to_this_takes_cameras(self):
        seen = {}

        def run(video_paths, out_path, calibration_path=None, recalibrate=None, **kw):
            seen["file"] = json.loads(Path(calibration_path).read_text())
            raise SystemExit("stop here")

        self.use_pipeline(run)
        target = self.take("New take")
        for slot, link in enumerate(target.motion_recordings.order_by("camera_slot")):
            link.recording.video.name = f"recording/{link.recording.uuid}/IMG_{slot}.MOV"
            link.recording.save()
        source = self.finished(self.take("Earlier take"))
        self.start(target, source.uuid)
        rendering.render_version(target.versions.get().pk)
        cams = [c["camera_id"] for c in seen["file"]["cameras"]]
        self.assertEqual(cams, ["IMG_0", "IMG_1"])
        self.assertEqual(seen["file"]["reprojection_error_px"], {"IMG_0": 2.0, "IMG_1": 3.5})
        self.assertEqual(seen["file"]["cameras"][1]["t"], [0, 0, 1])


class CameraIdsMatchThePipelineTests(ReuseTestCase):
    def test_the_websites_copy_of_the_camera_id_rule_matches_the_pipelines(self):
        from mocap_pipeline.run_pipeline import camera_ids_for

        for paths in (["/m/a/IMG_1.MOV", "/m/b/IMG_2.MOV"], ["/m/a/IMG_1.MOV", "/m/b/IMG_1.MOV", "/m/c/x.mp4"]):
            self.assertEqual(rendering._camera_ids(paths), camera_ids_for(paths))


class EveryOptionNamesItsCamerasTests(ReuseTestCase):
    def test_each_render_of_a_take_lists_the_takes_cameras(self):
        target = self.take("New take")
        source = self.take("Earlier take")
        self.finished(source, number=1)
        self.finished(source, number=2)
        rows = self.listed(target)["calibrations"]
        self.assertEqual([r["cameras"] for r in rows], [["Earlier take cam0", "Earlier take cam1"]] * 2)
