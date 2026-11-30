"""
Motion folders on the Recordings page: a motion is filled one upload at a time, so setting its recordings
accepts fewer than MIN_CAMERAS; rendering still needs MIN_CAMERAS.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_folders
"""
from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APIClient

from motionboxpro.apps.recordings.models import Recording

from .models import Motion, MotionRecording
from .serializers import MAX_CAMERAS, MIN_CAMERAS


class MotionFolderTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="unused")
        self.client = APIClient()
        self.client.force_authenticate(self.user)
        self.motion = Motion.objects.create(owner=self.user, name="Warm-up", performer_height=1.75)
        self.url = reverse("motion_recordings", kwargs={"motion_uuid": self.motion.uuid})

    def recordings(self, count):
        return [str(Recording.objects.create(owner=self.user, name=f"Cam {i}").uuid) for i in range(count)]

    def test_a_motion_can_be_filled_one_recording_at_a_time_and_emptied(self):
        uuids = self.recordings(2)
        for wanted in ([uuids[0]], uuids, []):
            response = self.client.put(self.url, {"recordings": wanted}, format="json")
            self.assertEqual(response.status_code, 200, response.content)
            self.assertEqual(self.motion.motion_recordings.count(), len(wanted))

    def test_a_motion_with_one_recording_cannot_render(self):
        self.client.put(self.url, {"recordings": self.recordings(MIN_CAMERAS - 1)}, format="json")
        response = self.client.post(reverse("motion_version_start", kwargs={"motion_uuid": self.motion.uuid}), {}, format="json")
        self.assertEqual(response.status_code, 400)
        self.assertIn(f"at least {MIN_CAMERAS}", str(response.content))

    def test_a_recording_in_another_motion_is_refused_and_that_motion_named(self):
        uuids = self.recordings(2)
        self.client.put(self.url, {"recordings": uuids}, format="json")
        other = Motion.objects.create(owner=self.user, name="Cool-down", performer_height=1.75)
        other_url = reverse("motion_recordings", kwargs={"motion_uuid": other.uuid})
        response = self.client.put(other_url, {"recordings": [uuids[0]]}, format="json")
        self.assertEqual(response.status_code, 400)
        self.assertIn('is in "Warm-up"', response.json()["recordings"][0])
        self.assertEqual(other.motion_recordings.count(), 0)

    def test_a_recording_taken_out_of_its_motion_can_go_into_another(self):
        uuids = self.recordings(2)
        self.client.put(self.url, {"recordings": uuids}, format="json")
        self.client.put(self.url, {"recordings": [uuids[1]]}, format="json")
        other = Motion.objects.create(owner=self.user, name="Cool-down", performer_height=1.75)
        other_url = reverse("motion_recordings", kwargs={"motion_uuid": other.uuid})
        response = self.client.put(other_url, {"recordings": [uuids[0]]}, format="json")
        self.assertEqual(response.status_code, 200, response.content)

    def test_a_motion_keeps_a_recording_it_already_shares_from_before_the_rule(self):
        uuids = self.recordings(3)
        self.client.put(self.url, {"recordings": uuids[:2]}, format="json")
        other = Motion.objects.create(owner=self.user, name="Cool-down", performer_height=1.75)
        # shared before the rule existed: made directly, as the old data is
        recording = Recording.objects.get(uuid=uuids[0])
        MotionRecording.objects.create(motion=other, recording=recording, camera_slot=0)
        other_url = reverse("motion_recordings", kwargs={"motion_uuid": other.uuid})
        response = self.client.put(other_url, {"recordings": [uuids[0], uuids[2]]}, format="json")
        self.assertEqual(response.status_code, 200, response.content)

    def test_a_motion_still_takes_no_more_than_four(self):
        response = self.client.put(self.url, {"recordings": self.recordings(MAX_CAMERAS + 1)}, format="json")
        self.assertEqual(response.status_code, 400)
