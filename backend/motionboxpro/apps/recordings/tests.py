import tempfile
from unittest import mock

from django.core.files.base import ContentFile
from django.test import TestCase, override_settings
from rest_framework.test import APIRequestFactory
from motionboxpro.apps.recordings.models import Performer, Recording
from motionboxpro.apps.recordings.serializers import RecordingSerializer
from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile

from motionboxpro.apps.motions.models import Motion, MotionRecording

from .models import Recording


class RecordingMotionsTests(TestCase):
    """The recordings list and page say which motions a recording is in, instead of "Not in a motion yet"."""

    def setUp(self):
        User = get_user_model()
        self.user = User.objects.create_user(email="owner@example.com", password="unused")
        other = User.objects.create_user(email="other@example.com", password="unused")
        self.in_two = Recording.objects.create(owner=self.user, name="Front", video="videos/front.mp4")
        self.alone = Recording.objects.create(owner=self.user, name="Spare", video="videos/spare.mp4")
        self.walk = Motion.objects.create(owner=self.user, name="Walk")
        self.jump = Motion.objects.create(owner=self.user, name="Jump")
        MotionRecording.objects.create(motion=self.walk, recording=self.in_two, camera_slot=0)
        MotionRecording.objects.create(motion=self.jump, recording=self.in_two, camera_slot=1)
        # someone else's recording, in their own motion, never shows up in this user's answers
        theirs = Motion.objects.create(owner=other, name="Theirs")
        their_video = Recording.objects.create(owner=other, name="Theirs", video="videos/theirs.mp4")
        MotionRecording.objects.create(motion=theirs, recording=their_video, camera_slot=0)
        self.client.force_login(self.user)

    def test_a_recording_used_in_motions_names_them_on_the_list_and_its_own_page(self):
        listed = {r["name"]: r for r in self.client.get("/api/v1/recordings/").json()}
        expected = [{"uuid": str(self.walk.uuid), "name": "Walk"}, {"uuid": str(self.jump.uuid), "name": "Jump"}]
        self.assertEqual(listed["Front"]["motions"], expected)              # oldest motion first
        self.assertEqual(listed["Spare"]["motions"], [])
        self.assertEqual(set(listed), {"Front", "Spare"})

        one = self.client.get(f"/api/v1/recordings/{self.in_two.uuid}/").json()
        self.assertEqual(one["motions"], expected)

    def test_the_list_asks_the_database_the_same_number_of_times_however_many_recordings(self):
        from django.db import connection
        from django.test.utils import CaptureQueriesContext

        url = "/api/v1/recordings/"
        self.client.get(url)                                                 # warm the session
        with CaptureQueriesContext(connection) as few:
            self.client.get(url)
        for n in range(5):
            extra = Recording.objects.create(owner=self.user, name=f"Extra {n}", video=f"videos/extra{n}.mp4")
            if n == 0:
                MotionRecording.objects.create(motion=self.walk, recording=extra, camera_slot=1)
        with CaptureQueriesContext(connection) as many:
            self.client.get(url)
        self.assertEqual(len(many.captured_queries), len(few.captured_queries))


@override_settings(MEDIA_ROOT=tempfile.mkdtemp())
class RecordingEditTests(TestCase):
    """What the recording API accepts when a recording's performer or height is changed."""

    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="x")
        self.request = APIRequestFactory().patch("/")
        self.request.user = self.user
        self.recording = Recording(owner=self.user, name="Cam 0")
        self.recording.video.save("cam0.mp4", ContentFile(b"video"), save=False)
        self.recording.save()

    def edit(self, data):
        return RecordingSerializer(self.recording, data=data, partial=True, context={"request": self.request})

    def test_height_must_be_between_1_and_2_5_metres(self):
        for height, accepted in [(0.5, False), (3.0, False), (1.0, True), (1.75, True), (2.5, True), (None, True)]:
            with self.subTest(height=height):
                self.assertEqual(self.edit({"performer_height": height}).is_valid(), accepted)

    def test_another_users_performer_cannot_be_chosen(self):
        other = get_user_model().objects.create_user(email="other@example.com", password="x")
        theirs = Performer.objects.create(owner=other, full_name="Sam", height_m=1.6)

        serializer = self.edit({"performer": theirs.pk})

        self.assertFalse(serializer.is_valid())
        self.assertIn("performer", serializer.errors)


def _measure(recording):
    """Stands in for read_video, which reads the real file: sets the measured values as it would."""
    recording.width, recording.height, recording.fps, recording.duration_s = 1280, 720, 29.97, 59.7
    recording.save(update_fields=["width", "height", "fps", "duration_s"])


class UploadAnswerTests(TestCase):
    """A fresh upload answers with the recording's full shape, so its duration and size show before a reload."""

    def setUp(self):
        self.user = get_user_model().objects.create_user(email="uploader@example.com", password="unused")
        self.client.force_login(self.user)

    @override_settings(MEDIA_ROOT=tempfile.mkdtemp())
    def test_upload_answer_has_measured_values(self):
        clip = SimpleUploadedFile("clip.mp4", b"not a real video", content_type="video/mp4")
        with mock.patch("motionboxpro.apps.recordings.serializers.read_video", side_effect=_measure):
            response = self.client.post("/api/v1/recordings/", {"video": clip})

        self.assertEqual(response.status_code, 201)
        body = response.json()
        self.assertEqual(body["duration_s"], 59.7)
        self.assertEqual((body["width"], body["height"]), (1280, 720))
        self.assertEqual(body["fps"], 29.97)
        self.assertEqual(body["motions"], [])
