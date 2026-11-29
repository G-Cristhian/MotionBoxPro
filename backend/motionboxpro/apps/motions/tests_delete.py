"""
Deleting on the website (desktop port second wave, SPEC-wave2.md item 1 and done check 1; Gianni, 2026-11-28:
"I feel like the user should be able to delete anything", then "1a": any render that is not running, a motion
with its renders, a recording unless a motion with renders uses it, and a project, whose motions stay).

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_delete
"""
from django.contrib.auth import get_user_model
from django.core.files.base import ContentFile
from django.urls import reverse
from rest_framework.test import APIClient

from motionboxpro.apps.projects.models import Project, ProjectMotion
from motionboxpro.apps.recordings.models import Recording

from .models import Motion, MotionRecording, MotionVersion
from .tests import RenderFailureTestCase

S = MotionVersion.Status


class DeleteTestCase(RenderFailureTestCase):
    def add_version(self, motion, status, number=None):
        number = number or (motion.versions.count() + 1)
        # as starting a render does: the motion remembers the highest number it has given out
        Motion.objects.filter(pk=motion.pk, last_version_number__lt=number).update(last_version_number=number)
        motion.refresh_from_db()
        return MotionVersion.objects.create(motion=motion, number=number, height_m=1.75, status=status)

    def stranger(self):
        other = get_user_model().objects.create_user(email="stranger@example.com", password="unused")
        client = APIClient()
        client.force_authenticate(other)
        return client


class DeleteRenderTests(DeleteTestCase):
    def delete(self, motion, number, client=None):
        url = reverse("motion_version_detail", kwargs={"motion_uuid": motion.uuid, "number": number})
        return (client or self.client).delete(url)

    def test_the_user_can_delete_a_failed_cancelled_or_finished_render(self):
        for status in (S.FAILED, S.CANCELLED, S.DONE):
            with self.subTest(status=status):
                motion = self.make_take()
                self.add_version(motion, status)
                response = self.delete(motion, 1)
                self.assertEqual(response.status_code, 204, response.content)
                self.assertFalse(motion.versions.exists())

    def test_a_render_that_is_waiting_or_running_cannot_be_deleted(self):
        for status in (S.QUEUED, S.RUNNING):
            with self.subTest(status=status):
                motion = self.make_take()
                self.add_version(motion, status)
                response = self.delete(motion, 1)
                self.assertEqual(response.status_code, 409)
                self.assertIn("Cancel it first", response.json()["detail"])
                self.assertTrue(motion.versions.exists())

    def test_deleting_the_last_render_unlocks_the_motions_recordings(self):
        motion = self.make_take()
        self.add_version(motion, S.FAILED)
        extra = Recording.objects.create(owner=self.user, name="Third", performer_height=1.75)
        url = reverse("motion_recordings", kwargs={"motion_uuid": motion.uuid})
        uuids = [str(link.recording.uuid) for link in motion.motion_recordings.all()] + [str(extra.uuid)]
        self.assertEqual(self.client.put(url, {"recordings": uuids}, format="json").status_code, 400)
        self.delete(motion, 1)
        response = self.client.put(url, {"recordings": uuids}, format="json")
        self.assertEqual(response.status_code, 200, response.content)

    def test_other_renders_of_the_motion_stay(self):
        motion = self.make_take()
        self.add_version(motion, S.DONE)
        self.add_version(motion, S.FAILED)
        self.delete(motion, 2)
        self.assertEqual(list(motion.versions.values_list("number", flat=True)), [1])

    def test_someone_elses_render_cannot_be_deleted(self):
        motion = self.make_take()
        self.add_version(motion, S.FAILED)
        self.assertEqual(self.delete(motion, 1, client=self.stranger()).status_code, 404)
        self.assertTrue(motion.versions.exists())


class DeleteMotionTests(DeleteTestCase):
    def delete(self, motion, client=None):
        return (client or self.client).delete(reverse("motion_detail", kwargs={"uuid": motion.uuid}))

    def test_the_user_can_delete_a_motion_with_its_renders_and_its_recordings_stay(self):
        motion = self.make_take()
        self.add_version(motion, S.DONE)
        self.add_version(motion, S.FAILED)
        recordings = list(Recording.objects.filter(motion_links__motion=motion).values_list("pk", flat=True))
        response = self.delete(motion)
        self.assertEqual(response.status_code, 204, response.content)
        self.assertFalse(Motion.objects.filter(pk=motion.pk).exists())
        self.assertFalse(MotionVersion.objects.exists())
        self.assertEqual(Recording.objects.filter(pk__in=recordings).count(), 2)

    def test_a_motion_with_a_render_waiting_or_running_cannot_be_deleted(self):
        motion = self.make_take()
        self.add_version(motion, S.RUNNING)
        response = self.delete(motion)
        self.assertEqual(response.status_code, 409)
        self.assertIn("Cancel", response.json()["detail"])
        self.assertTrue(Motion.objects.filter(pk=motion.pk).exists())

    def test_someone_elses_motion_cannot_be_deleted(self):
        motion = self.make_take()
        self.assertEqual(self.delete(motion, client=self.stranger()).status_code, 404)
        self.assertTrue(Motion.objects.filter(pk=motion.pk).exists())


class DeleteRecordingTests(DeleteTestCase):
    def delete(self, recording, client=None):
        return (client or self.client).delete(reverse("recording_detail", kwargs={"uuid": recording.uuid}))

    def recording_with_files(self):
        recording = Recording.objects.create(owner=self.user, name="Loose", performer_height=1.75)
        recording.video.save("cam.mp4", ContentFile(b"video bytes"), save=False)
        recording.thumbnail.save("cam.jpg", ContentFile(b"jpeg bytes"), save=False)
        recording.save()
        return recording

    def test_deleting_a_recording_removes_its_video_and_preview_from_storage(self):
        # the storage-full message tells the user to "Delete a recording to make room", so the bytes must go
        recording = self.recording_with_files()
        video, thumb = recording.video.path, recording.thumbnail.path
        with self.captureOnCommitCallbacks(execute=True):
            response = self.delete(recording)
        self.assertEqual(response.status_code, 204, response.content)
        self.assertFalse(Recording.objects.filter(pk=recording.pk).exists())
        import os
        self.assertFalse(os.path.exists(video))
        self.assertFalse(os.path.exists(thumb))

    def test_a_recording_used_by_a_motion_with_renders_cannot_be_deleted_and_the_motion_is_named(self):
        motion = self.make_take()
        self.add_version(motion, S.DONE)
        recording = motion.motion_recordings.first().recording
        response = self.delete(recording)
        self.assertEqual(response.status_code, 409)
        self.assertIn("Warm-up", response.json()["detail"])
        self.assertTrue(Recording.objects.filter(pk=recording.pk).exists())

    def test_a_recording_in_a_motion_without_renders_is_taken_out_of_that_motion(self):
        motion = self.make_take()
        recording = motion.motion_recordings.first().recording
        self.assertEqual(self.delete(recording).status_code, 204)
        self.assertEqual(MotionRecording.objects.filter(motion=motion).count(), 1)

    def test_someone_elses_recording_cannot_be_deleted(self):
        recording = self.recording_with_files()
        self.assertEqual(self.delete(recording, client=self.stranger()).status_code, 404)


class DeleteProjectTests(DeleteTestCase):
    def delete(self, project, client=None):
        return (client or self.client).delete(reverse("project_detail", kwargs={"uuid": project.uuid}))

    def test_deleting_a_project_keeps_its_motions(self):
        project = Project.objects.create(owner=self.user, name="Competition")
        motion = self.make_take()
        ProjectMotion.objects.create(project=project, motion=motion, order=0)
        response = self.delete(project)
        self.assertEqual(response.status_code, 204, response.content)
        self.assertFalse(Project.objects.filter(pk=project.pk).exists())
        self.assertTrue(Motion.objects.filter(pk=motion.pk).exists())

    def test_someone_elses_project_cannot_be_deleted(self):
        project = Project.objects.create(owner=self.user, name="Competition")
        self.assertEqual(self.delete(project, client=self.stranger()).status_code, 404)
        self.assertTrue(Project.objects.filter(pk=project.pk).exists())


class NumbersAreNeverReusedTests(DeleteTestCase):
    """Fix plan item 5: a deleted render's number is not given to the next one, so "v3" always means one render."""

    def start(self, motion):
        from unittest import mock

        from . import rendering

        with mock.patch.object(rendering, "start_render", return_value=True):
            url = reverse("motion_version_start", kwargs={"motion_uuid": motion.uuid})
            return self.client.post(url, {"pose_model": "mediapipe"}, format="json")

    def test_a_render_after_deleting_the_newest_takes_a_new_number(self):
        motion = self.make_take()
        self.add_version(motion, S.DONE)
        self.add_version(motion, S.FAILED)
        self.client.delete(reverse("motion_version_detail", kwargs={"motion_uuid": motion.uuid, "number": 2}))
        self.assertEqual(self.start(motion).status_code, 202)
        self.assertEqual(list(motion.versions.order_by("number").values_list("number", flat=True)), [1, 3])

    def test_deleting_every_render_still_does_not_reuse_their_numbers(self):
        motion = self.make_take()
        self.start(motion)
        motion.versions.update(status=S.FAILED)
        self.client.delete(reverse("motion_version_detail", kwargs={"motion_uuid": motion.uuid, "number": 1}))
        self.start(motion)
        self.assertEqual(list(motion.versions.values_list("number", flat=True)), [2])


class DeletedRenderStaysDeletedTests(DeleteTestCase):
    """Fix plan item 9: a render deleted while its process still ran (wrongly marked failed) does not come back."""

    def test_a_deleted_render_whose_process_finishes_later_does_not_come_back(self):
        from . import rendering

        motion = self.make_take()
        version = self.add_version(motion, S.FAILED)
        held = MotionVersion.objects.get(pk=version.pk)  # the render process's own copy of the row
        response = self.client.delete(reverse("motion_version_detail", kwargs={"motion_uuid": motion.uuid, "number": 1}))
        self.assertEqual(response.status_code, 204)
        rendering._finish(held, S.DONE)
        self.assertFalse(MotionVersion.objects.filter(motion=motion).exists())
