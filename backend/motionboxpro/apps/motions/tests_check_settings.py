"""
"Check videos" with the render settings (SPEC-wave2.md items 3 and 6, done checks 4 and 9): the clap loudness, the
sync signal and typed clap times chosen under "More settings" are used by the check too, so a quiet clap or a
chirp can be checked before anyone waits for a render. Short synthetic videos (tests/synthetic_video.py).

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_check_settings
"""
import shutil
import tempfile
from pathlib import Path

from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.urls import reverse
from rest_framework.test import APIClient

from motionboxpro.apps.recordings.models import Recording
from tests.synthetic_video import write_video

from .models import Motion, MotionRecording

MEDIA = Path(tempfile.mkdtemp(prefix="check-settings-media-"))


@override_settings(MEDIA_ROOT=str(MEDIA))
class CheckWithSettingsTests(TestCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        folder = MEDIA / "recording"
        folder.mkdir(parents=True, exist_ok=True)
        # a clap only "Very quiet clap" (0.5) hears: measured with clap_gain 0.03 against the room noise
        write_video(folder / "quiet0.mp4", fps=30, seconds=3.0, clap_at=1.00, seed=3, clap_gain=0.03)
        write_video(folder / "quiet1.mp4", fps=30, seconds=3.0, clap_at=0.80, seed=5, clap_gain=0.03)
        write_video(folder / "chirp0.mp4", fps=30, seconds=3.0, clap_at=None, seed=4, chirp_at=1.10)
        write_video(folder / "chirp1.mp4", fps=30, seconds=3.0, clap_at=None, seed=6, chirp_at=0.70)
        write_video(folder / "noclap.mp4", fps=30, seconds=3.0, clap_at=None, seed=2)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(MEDIA, ignore_errors=True)
        super().tearDownClass()

    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="unused")
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def motion(self, *files):
        motion = Motion.objects.create(owner=self.user, name="Take")
        for slot, file in enumerate(files):
            recording = Recording.objects.create(owner=self.user, name=f"Phone {slot + 1}", video=f"recording/{file}")
            MotionRecording.objects.create(motion=motion, recording=recording, camera_slot=slot)
        return motion

    def check(self, motion, settings=None):
        url = reverse("motion_check_videos", kwargs={"motion_uuid": motion.uuid})
        return self.client.post(url, settings or {}, format="json")

    def test_a_quiet_clap_is_found_once_very_quiet_clap_is_chosen(self):
        motion = self.motion("quiet0.mp4", "quiet1.mp4")
        normal = self.check(motion).json()
        self.assertEqual(normal["verdict"], "problems")
        self.assertIsNone(normal["videos"][0]["clap_s"])
        quiet = self.check(motion, {"clap_loudness": 0.5}).json()
        self.assertNotEqual(quiet["verdict"], "problems", quiet)
        self.assertAlmostEqual(quiet["videos"][0]["clap_s"], 1.0, delta=0.02)

    def test_with_chirp_chosen_the_check_finds_the_chirp_in_each_video(self):
        motion = self.motion("chirp0.mp4", "chirp1.mp4")
        self.assertEqual(self.check(motion).json()["verdict"], "problems")  # no clap in them
        result = self.check(motion, {"sync_signal": "chirp"}).json()
        self.assertNotEqual(result["verdict"], "problems", result)
        self.assertAlmostEqual(result["videos"][0]["clap_s"], 1.10, delta=0.02)
        self.assertAlmostEqual(result["videos"][1]["clap_s"], 0.70, delta=0.02)

    def test_typed_clap_times_stand_in_for_a_clap_that_cannot_be_heard(self):
        motion = self.motion("noclap.mp4", "quiet1.mp4")
        result = self.check(motion, {"clap_times": [1.5, 0.8]}).json()
        self.assertNotEqual(result["verdict"], "problems", result)
        self.assertEqual([v["clap_s"] for v in result["videos"]], [1.5, 0.8])
        self.assertIn("typed", " ".join(n["text"] for n in result["videos"][0]["notes"]))

    def test_settings_the_check_cannot_use_are_refused(self):
        motion = self.motion("quiet0.mp4", "quiet1.mp4")
        self.assertEqual(self.check(motion, {"clap_times": [1.0]}).status_code, 400)
        self.assertEqual(self.check(motion, {"clap_loudness": 0.2}).status_code, 400)

    def test_a_typed_time_past_the_end_is_a_problem_in_the_check_and_the_rest_still_comes_back(self):
        motion = self.motion("noclap.mp4", "quiet1.mp4")
        result = self.check(motion, {"clap_times": [1.5, 99.0]})
        self.assertEqual(result.status_code, 200, result.content)
        data = result.json()
        self.assertEqual(data["verdict"], "problems")
        self.assertIn("past the end", " ".join(n["text"] for n in data["videos"][1]["notes"]))
        self.assertIsNotNone(data["videos"][0]["width"])
