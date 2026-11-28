"""
Camera order before rendering (SPEC-wave2.md item 5, done check 8): while a motion has no renders its cameras can
be put in order, the first being the reference camera; the next render takes the videos in that order. With a
render present the order is locked, like the recordings.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_order
"""
from django.urls import reverse

from . import rendering
from .models import MotionVersion
from .tests import RenderFailureTestCase


class CameraOrderTests(RenderFailureTestCase):
    def order(self, motion, recordings, client=None):
        url = reverse("motion_camera_order", kwargs={"motion_uuid": motion.uuid})
        return (client or self.client).put(url, {"recordings": [str(r) for r in recordings]}, format="json")

    def recordings_in_order(self, motion):
        return [link.recording.uuid for link in motion.motion_recordings.order_by("camera_slot")]

    def test_the_cameras_can_be_put_in_another_order_and_the_first_is_the_reference(self):
        motion = self.make_take(("Front", "Side wall", "Back"))
        front, side, back = self.recordings_in_order(motion)
        response = self.order(motion, [back, front, side])
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(self.recordings_in_order(motion), [back, front, side])
        cams = response.json()["recordings"]
        self.assertEqual([(c["recording"], c["camera_slot"]) for c in cams],
                         [(str(back), 0), (str(front), 1), (str(side), 2)])

    def test_the_next_render_takes_the_videos_in_the_new_order(self):
        motion = self.make_take()
        front, side = self.recordings_in_order(motion)
        self.order(motion, [side, front])
        version = MotionVersion.objects.create(motion=motion, number=1, height_m=1.75)
        paths = rendering._video_paths(version)
        self.assertTrue(paths[0].endswith("cam1.mp4") and paths[1].endswith("cam0.mp4"), paths)

    def test_gaps_left_by_a_removed_camera_close_up(self):
        motion = self.make_take(("Front", "Side wall", "Back"))
        motion.motion_recordings.get(camera_slot=1).delete()
        front, back = self.recordings_in_order(motion)
        self.order(motion, [front, back])
        self.assertEqual(list(motion.motion_recordings.order_by("camera_slot").values_list("camera_slot", flat=True)), [0, 1])

    def test_with_a_render_present_the_order_is_locked(self):
        motion = self.make_take()
        front, side = self.recordings_in_order(motion)
        MotionVersion.objects.create(motion=motion, number=1, height_m=1.75, status="failed")
        response = self.order(motion, [side, front])
        self.assertEqual(response.status_code, 400)
        self.assertIn("locked", str(response.json()))
        self.assertEqual(self.recordings_in_order(motion), [front, side])

    def test_the_order_must_name_exactly_the_motions_cameras(self):
        motion = self.make_take()
        front, side = self.recordings_in_order(motion)
        for bad in ([front], [front, front], [front, side, side]):
            with self.subTest(bad=bad):
                self.assertEqual(self.order(motion, bad).status_code, 400)
        self.assertEqual(self.recordings_in_order(motion), [front, side])
