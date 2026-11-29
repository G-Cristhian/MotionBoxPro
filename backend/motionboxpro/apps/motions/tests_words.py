"""
Website words in render messages (SPEC-wave2.md item 2, done check 2): the pipeline's advice names its
command-line options ("rerun with --resume", "give the clap times with --sync"), which a website user cannot
use. On the site they read as what to do on the site instead; the command line keeps its own words.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_words
"""
import re

from django.test import SimpleTestCase

from .tests import RenderFailureTestCase
from .video_check import _plain_reason
from .website_words import website_words

OPTION = re.compile(r"--[a-z]")

# the pipeline's own advice lines that can reach a website render's log or failure message, as printed on main
# (backend/mocap_pipeline: run_pipeline.py, stage2_reconstruct/sync.py and chirp.py, check_videos.py)
PIPELINE_ADVICE = [
    "Front.mp4 changed after its joints were saved; its joints were detected again. Run again (with --resume only "
    "the changed video is detected again).",
    "The other 1 video(s)' joints are saved; rerun with --resume.",
    "fix or leave out the failed ones and rerun with --resume.",
    "(or copy the videos to this computer), then rerun with --resume.",
    "Warning: calibration.json was not remade, but the saved joints of Front.mp4 held only part of the video and "
    "were detected again. If calibration.json was made from that earlier run, rerun with --recalibrate (and --height-m).",
    "calibration.json has 3 cameras but 2 videos were given, add --recalibrate",
    "if calibration.json was made from that run, add --recalibrate (with --height-m)",
    "--height-m (performer height in metres) is needed to calibrate",
    "No clap found in Side.mp4: the loudest sound is too quiet. If it is faint, rerun with --clap-threshold 0.5; "
    "otherwise give the clap times with --sync.",
    "No clap found\n--sync takes one clap time per video in seconds, e.g. --sync 1.25 0.80 1.10; a video player shows "
    "the time. --clap-threshold 0.5 accepts weaker claps.",
    "Side.mp4: the chirp is weak. Was the speaker on while the camera was recording? If it is faint, rerun with "
    "--clap-threshold 0.1; otherwise give the chirp times with --sync.",
    "Two chirps found; play it once, away from walls that echo, or move the speaker, or give the chirp times with --sync.",
    "the clap times disagree; to keep yours, give every video's time with --sync",
    "cam2: clap 3.10 s is far from the others, keeping the detected clap (check it, or give --sync)",
    "Could not read the lens data\nFalling back to --fov 65.0 for this camera",
    "Warning: calibration error 22.10 px is above --max-error 15.0, so the cameras may be placed wrongly.",
    # the height step (scale_floor.py), when joints the cameras saw may not have lined up (a poor calibration)
    "only 0 frames with the performer standing upright, need 10 to measure their height; in 40 other frames the "
    "performer may have been standing upright, but the left ear (40 frames) was not seen by two cameras, or did not "
    "line up between them (stand still for a moment, facing the cameras, with the whole body, head to feet, in view "
    "of at least two cameras; if it was in view, the calibration may be off: add --recalibrate)",
    "A detection worker stopped. Not enough memory may be the cause: free some memory, or detect fewer videos at "
    "once (--jobs 1), and run again.",
]


class WebsiteWordsTests(SimpleTestCase):
    def test_no_pipeline_advice_shown_on_the_site_names_a_command_line_option(self):
        for line in PIPELINE_ADVICE:
            with self.subTest(line=line[:60]):
                shown = website_words(line)
                self.assertIsNone(OPTION.search(shown), shown)

    def test_a_faint_chirp_is_told_to_choose_the_loudness_by_the_names_on_screen(self):
        # the choices read "Normal", "Quiet", "Very quiet" under "Chirp loudness" or "Clap loudness"
        # (Gianni, 2026-11-29: "chirp should be named "chirp" not quiet chirp"), so the advice must not quote
        # "Quiet clap" to someone listening for the chirp
        for line in (PIPELINE_ADVICE[10], PIPELINE_ADVICE[9], PIPELINE_ADVICE[8]):
            with self.subTest(line=line[:40]):
                shown = website_words(line)
                self.assertIn('"Quiet" or "Very quiet"', shown)
                self.assertNotIn("Quiet clap", shown)
        self.assertNotIn("clap", website_words(PIPELINE_ADVICE[10]).lower())

    def test_the_advice_says_what_to_do_on_the_website_instead(self):
        self.assertIn("More settings", website_words(PIPELINE_ADVICE[8]))  # a quiet clap: the loudness choice
        self.assertIn("clap time", website_words(PIPELINE_ADVICE[9]))  # typed clap times
        self.assertIn("render again", website_words(PIPELINE_ADVICE[1]))  # rerun with --resume
        self.assertIn("time", website_words(PIPELINE_ADVICE[12]))  # every video's time
        self.assertIn("height", website_words(PIPELINE_ADVICE[7]).lower())

    def test_the_height_step_names_the_new_calibration_choice_and_keeps_the_rest(self):
        shown = website_words(next(line for line in PIPELINE_ADVICE if line.startswith("only 0 frames")))
        self.assertIn('"Make a new calibration"', shown)
        self.assertIn("the left ear (40 frames) was not seen by two cameras", shown)
        self.assertIn("stand still for a moment", shown)

    def test_lines_without_an_option_are_left_alone(self):
        for line in ("Calibrating cameras", "progress: detect cam0 120/669", "------", "Saved calibration"):
            self.assertEqual(website_words(line), line)

    def test_the_video_check_keeps_the_advice_in_website_words_instead_of_dropping_it(self):
        reason = _plain_reason(PIPELINE_ADVICE[8])
        self.assertIsNone(OPTION.search(reason), reason)
        self.assertIn("More settings", reason)


class RenderMessageTests(RenderFailureTestCase):
    def test_a_failed_render_shows_its_advice_in_website_words(self):
        def run(video_paths, out_path, **kw):
            print("Syncing cameras")
            raise SystemExit(PIPELINE_ADVICE[9])

        motion, version = self.render(run)
        versions, text = self.api_versions(motion)
        self.assertEqual(versions[-1]["status"], "failed")
        self.assertIsNone(OPTION.search(text), text)
        self.assertIn("clap time", versions[-1]["error"])

    def test_the_log_panel_shows_website_words(self):
        from django.urls import reverse

        def run(video_paths, out_path, **kw):
            print(PIPELINE_ADVICE[1])
            raise SystemExit("stopped")

        motion, version = self.render(run)
        url = reverse("motion_version_log", kwargs={"motion_uuid": motion.uuid, "number": 1})
        lines = self.client.get(url).json()["lines"]
        self.assertTrue(lines)
        self.assertFalse([line for line in lines if OPTION.search(line)], lines)


class WordsFixTests(SimpleTestCase):
    """Fix plan items 20 and 21."""

    def test_a_recording_name_with_two_dashes_keeps_the_sentence_with_the_cause(self):
        line = 'ValueError: could not read "Take 2 --left" (Cam 1). Check the file is a video; upload it again.'
        self.assertEqual(website_words(line), line)

    def test_memory_advice_does_not_ask_for_a_setting_the_site_does_not_have(self):
        shown = website_words(PIPELINE_ADVICE[-1])
        self.assertNotIn("fewer videos", shown)
        self.assertNotIn("--", shown)

    def test_leaving_out_a_failed_video_says_to_delete_the_failed_render_first(self):
        shown = website_words(PIPELINE_ADVICE[2])
        self.assertIn("delete this render", shown)
