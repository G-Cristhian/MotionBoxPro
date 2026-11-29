"""
"Check videos" on the motion page (desktop port SPEC done checks 1 and 2), on short synthetic videos with known
clap times (tests/synthetic_video.py), as the command-line check's own tests use.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_check
"""
import shutil
import tempfile
import time
from pathlib import Path
from unittest import mock

from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.urls import reverse
from rest_framework.test import APIClient

from motionboxpro.apps.recordings.models import Recording
from tests.synthetic_video import write_video

from . import video_check
from .models import Motion, MotionRecording

MEDIA = Path(tempfile.mkdtemp(prefix="check-videos-media-"))


@override_settings(MEDIA_ROOT=str(MEDIA))
class CheckVideosTests(TestCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        folder = MEDIA / "recording"
        folder.mkdir(parents=True, exist_ok=True)
        write_video(folder / "cam0.mp4", fps=60, seconds=4.0, clap_at=1.20, seed=0)
        write_video(folder / "cam1.mp4", fps=60, seconds=4.0, clap_at=0.85, seed=1)
        write_video(folder / "slow.mp4", fps=30, seconds=4.0, clap_at=0.85, seed=1)
        write_video(folder / "noclap.mp4", fps=60, seconds=4.0, clap_at=None, seed=2)
        (folder / "broken.mp4").write_bytes(b"not a video")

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

    def check(self, motion, client=None):
        return (client or self.client).post(reverse("motion_check_videos", kwargs={"motion_uuid": motion.uuid}))

    def test_two_good_videos_show_their_details_and_can_be_rendered(self):
        started = time.perf_counter()
        response = self.check(self.motion("cam0.mp4", "cam1.mp4"))
        self.assertLess(time.perf_counter() - started, 30)
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["verdict"], "ok")
        self.assertEqual(body["summary"], "The videos can be rendered. Nothing to fix.")
        first, second = body["videos"]
        self.assertEqual((first["name"], first["width"], first["height"], round(first["fps"])), ("Phone 1", 640, 360, 60))
        self.assertAlmostEqual(first["duration_s"], 4.0, delta=0.1)
        self.assertAlmostEqual(first["clap_s"], 1.20, delta=0.02)
        self.assertAlmostEqual(second["clap_s"], 0.85, delta=0.02)

    def test_a_video_without_a_clap_says_so_in_plain_words_with_what_to_do(self):
        body = self.check(self.motion("cam0.mp4", "noclap.mp4")).json()
        self.assertEqual(body["verdict"], "problems")
        self.assertEqual(body["summary"], "1 of 2 videos can't be used yet. See below for what to do.")
        problems = [n for n in body["videos"][1]["notes"] if n["level"] == "problem"]
        self.assertEqual(len(problems), 1)
        note = problems[0]
        self.assertIn("No clap found in the first 10 seconds", note["text"])
        self.assertIn("Record again and clap once, loudly", note["text"])
        # the command line's advice (--clap-threshold) means nothing on the website
        self.assertNotIn("--", note["text"])

    def test_a_file_that_is_not_a_video_says_what_to_do(self):
        body = self.check(self.motion("cam0.mp4", "broken.mp4")).json()
        self.assertEqual(body["verdict"], "problems")
        self.assertIn("can't be opened as a video", body["videos"][1]["notes"][0]["text"])
        self.assertEqual(body["videos"][1]["notes"][0]["level"], "problem")

    def test_a_slow_frame_rate_and_rates_that_differ_are_warnings_not_blockers(self):
        body = self.check(self.motion("cam0.mp4", "slow.mp4")).json()
        self.assertEqual(body["verdict"], "warnings")
        self.assertTrue(any("30 frames per second" in n["text"] for n in body["videos"][1]["notes"]))
        self.assertTrue(any("different frame rates (30, 60 fps)" in n["text"] for n in body["across"]))

    def test_rates_one_frame_apart_are_the_same_setting(self):
        # two iPhones at 120 fps recorded 119.95 and 119.44 on 2026-11-28
        data = {"signal": "clap", "videos": [], "across": {"fps": [119, 120], "sizes": None, "length_spread_s": None,
                                                           "claps": None, "cross_check_error": None, "too_few": False},
                "problems": 0}
        self.assertEqual(video_check.words(data, [], 10.0)["across"], [])

    def test_one_video_is_not_enough(self):
        body = self.check(self.motion("cam0.mp4")).json()
        self.assertEqual(body["verdict"], "problems")
        self.assertIn("at least 2 videos", body["across"][0]["text"])

    def test_no_recordings_is_refused_with_words(self):
        response = self.check(self.motion())
        self.assertEqual(response.status_code, 400)
        self.assertIn("Add recordings", response.json()["detail"])

    def test_the_answer_holds_no_server_folders(self):
        response = self.check(self.motion("cam0.mp4", "noclap.mp4"))
        self.assertNotIn(str(MEDIA), response.content.decode())
        # the detector's reason still names the file, by its name
        self.assertIn("(noclap.mp4: no clear clap", response.content.decode())

    def test_a_video_from_a_phone_that_is_not_an_iphone_is_told_but_not_counted(self):
        body = self.check(self.motion("cam0.mp4", "cam1.mp4")).json()
        self.assertEqual([n["level"] for n in body["videos"][0]["notes"]], ["info"])
        self.assertIn("not from an iPhone", body["videos"][0]["notes"][0]["text"])

    def test_cameras_keep_their_own_numbers_when_a_slot_is_empty(self):
        # scan C-F2: a motion whose recording in slot 1 was taken out; the two left are Cam 1 and Cam 3
        motion = Motion.objects.create(owner=self.user, name="Gap")
        for slot, file in ((0, "cam0.mp4"), (2, "cam1.mp4")):
            recording = Recording.objects.create(owner=self.user, name=f"Phone {slot + 1}", video=f"recording/{file}")
            MotionRecording.objects.create(motion=motion, recording=recording, camera_slot=slot)
        body = self.check(motion).json()
        self.assertEqual([v["slot"] for v in body["videos"]], [0, 2])

    def test_one_check_at_a_time_per_motion(self):
        motion = self.motion("cam0.mp4", "cam1.mp4")
        video_check._running.add(motion.pk)
        self.addCleanup(video_check._running.discard, motion.pk)
        self.assertEqual(self.check(motion).status_code, 409)

    def test_someone_elses_motion_is_not_found_and_logged_out_is_refused(self):
        motion = self.motion("cam0.mp4", "cam1.mp4")
        other = APIClient()
        other.force_authenticate(get_user_model().objects.create_user(email="other@example.com", password="unused"))
        self.assertEqual(self.check(motion, client=other).status_code, 404)
        self.assertIn(self.check(motion, client=APIClient()).status_code, (401, 403))


def data_for(videos, **across):
    """check_data's answer for `videos` (each a dict of what check_data sets), for words()."""
    base = {"fps": None, "sizes": None, "length_spread_s": None, "claps": None, "cross_check_error": None,
            "disagreements": [], "too_few": False}
    base.update(across)
    full = []
    for i, v in enumerate(videos):
        full.append({"path": f"/srv/media/recording/{i}/IMG_{i}.MOV", "name": f"IMG_{i}.MOV", "readable": True,
                     "no_picture": False, "width": 1080, "height": 1920, "fps": 120.0, "frames": 3000,
                     "duration_s": 25.0, "low_fps": False, "clap_s": 2.0, "clap_reason": None,
                     "clap_late": False,
                     "lens": {"model": "iPhone 16 Pro Max", "lens": "x", "software": "18", "focal_35mm": 25.0,
                              "issue": None, "cinematic": False}, **v})
    return {"signal": "clap", "videos": full, "across": base, "problems": 0}


class CheckWordsAfterScanTests(TestCase):
    """Scan of 2026-11-28, findings B-1, B-5, B-6 and C-F2, on the words the page shows."""

    def test_claps_that_do_not_line_up_are_a_warning_naming_both_cameras(self):
        data = data_for([{}, {}], disagreements=[("/srv/media/recording/1/IMG_1.MOV", -184.0)])
        body = video_check.words(data, ["Front", "Side"], 10.0)
        self.assertEqual(body["verdict"], "warnings")
        text = body["across"][0]["text"]
        self.assertIn("The clap in Cam 2 · Side does not line up with the one in Cam 1 · Front", text)
        self.assertIn("184 ms", text)
        self.assertNotIn("/srv/", text)

    def test_a_video_without_sound_is_told_to_upload_the_original(self):
        body = video_check.words(data_for([{}, {"clap_s": None, "clap_reason": "/srv/x/IMG_1.MOV has no audio track"}]),
                                 ["Front", "Side"], 10.0)
        text = body["videos"][1]["notes"][0]["text"]
        self.assertIn("This video has no sound", text)
        self.assertNotIn("clap once, loudly", text)

    def test_damaged_sound_is_named_for_its_video(self):
        body = video_check.words(data_for([{}, {"clap_s": None, "clap_reason": "/srv/x/IMG_1.MOV: the sound could not be read (Invalid data)"}]),
                                 ["Front", "Side"], 10.0)
        self.assertEqual(body["verdict"], "problems")
        self.assertIn("sound can't be read", body["videos"][1]["notes"][0]["text"])

    def test_with_the_chirp_chosen_a_video_without_sound_or_with_damaged_sound_is_told_about_the_chirp(self):
        for reason, expected in (("/srv/x/IMG_1.MOV has no audio track", "its chirp can't be heard"),
                                 ("/srv/x/IMG_1.MOV: the sound could not be read (Invalid data)", "its chirp can't be found")):
            data = data_for([{}, {"clap_s": None, "clap_reason": reason}])
            data["signal"] = "chirp"
            text = video_check.words(data, ["Front", "Side"], 10.0)["videos"][1]["notes"][0]["text"]
            self.assertIn(expected, text)
            self.assertNotIn("clap", text)

    def test_a_picture_that_cannot_be_decoded_is_named(self):
        body = video_check.words(data_for([{}, {"readable": False, "no_picture": True}]), ["Front", "Side"], 10.0)
        self.assertEqual(body["verdict"], "problems")
        self.assertIn("picture can't be read", body["videos"][1]["notes"][0]["text"])

    def test_a_lens_without_a_model_name_never_shows_none(self):
        lens = {"model": None, "lens": None, "software": None, "focal_35mm": 13.0, "issue": "ultra_wide", "cinematic": False}
        body = video_check.words(data_for([{"lens": lens}, {}]), ["Front", "Side"], 10.0)
        self.assertEqual(body["videos"][0]["lens"], "iPhone, 13 mm lens")
