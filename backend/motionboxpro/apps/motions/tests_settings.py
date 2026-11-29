"""
Render settings (SPEC-wave2.md item 3, done checks 3, 5, 6 and 13): the smoother, clap loudness, typed clap times,
field of view per camera and sync signal, stored with each render, passed to the pipeline and shown with its
results. A render started without settings calls the pipeline exactly as before.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_settings
"""
from unittest import mock

from django.urls import reverse

from . import rendering
from .models import MotionVersion
from .render_settings import DEFAULTS
from .tests import RenderFailureTestCase


class SettingsTestCase(RenderFailureTestCase):
    def setUp(self):
        super().setUp()
        # no real render process: reading the motion back hands a waiting render a slot (start_next_renders)
        patcher = mock.patch.object(rendering, "start_render", return_value=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def start(self, motion, settings=None, pose_model="mediapipe"):
        body = {"pose_model": pose_model}
        if settings is not None:
            body["settings"] = settings
        return self.client.post(reverse("motion_version_start", kwargs={"motion_uuid": motion.uuid}), body, format="json")

    def run_with(self, settings):
        """Starts a render of a new two-camera motion with `settings`, runs it, and returns what run() was given."""
        calls = []

        def run(video_paths, out_path, **kw):
            calls.append(kw)
            raise SystemExit("stop here")

        self.use_pipeline(run)
        motion = self.make_take()
        response = self.start(motion, settings)
        self.assertEqual(response.status_code, 202, response.content)
        version = motion.versions.get()
        rendering.render_version(version.pk)
        return motion, calls[0]


class StoredSettingsTests(SettingsTestCase):
    def test_a_render_keeps_the_settings_it_was_started_with(self):
        motion = self.make_take()
        settings = {"smoother": "butterworth", "clap_loudness": 0.7, "clap_times": [1.25, 0.8],
                    "fov": [None, 70], "sync_signal": "clap"}
        self.assertEqual(self.start(motion, settings).status_code, 202)
        stored = motion.versions.get().settings
        self.assertEqual(stored["smoother"], "butterworth")
        self.assertEqual(stored["clap_loudness"], 0.7)
        self.assertEqual(stored["clap_times"], [1.25, 0.8])
        self.assertEqual(stored["fov"], [None, 70.0])

    def test_a_render_started_without_settings_stores_the_defaults(self):
        motion = self.make_take()
        self.start(motion)
        self.assertEqual(motion.versions.get().settings, DEFAULTS)

    def test_the_motion_and_results_show_each_renders_settings(self):
        motion = self.make_take()
        self.start(motion, {"smoother": "butterworth"})
        versions, _ = self.api_versions(motion)
        self.assertEqual(versions[-1]["settings"]["smoother"], "butterworth")
        url = reverse("motion_version_results", kwargs={"motion_uuid": motion.uuid, "number": 1})
        self.assertEqual(self.client.get(url).json()["settings"]["smoother"], "butterworth")

    def test_a_render_from_before_settings_existed_reads_as_the_defaults(self):
        motion = self.make_take()
        MotionVersion.objects.create(motion=motion, number=1, height_m=1.75, status="done", settings={})
        versions, _ = self.api_versions(motion)
        self.assertEqual(versions[-1]["settings"], DEFAULTS)


class BadSettingsTests(SettingsTestCase):
    def test_settings_that_cannot_be_used_are_refused_with_a_reason(self):
        cases = {
            "unknown smoother": {"smoother": "kalman"},
            "clap loudness not offered": {"clap_loudness": 0.1},
            "a clap time per camera": {"clap_times": [1.0]},
            "clap time negative": {"clap_times": [1.0, -2]},
            "field of view per camera": {"fov": [70]},
            "field of view out of range": {"fov": [70, 200]},
            "unknown sync signal": {"sync_signal": "flash"},
        }
        for name, settings in cases.items():
            with self.subTest(name):
                motion = self.make_take()
                response = self.start(motion, settings)
                self.assertEqual(response.status_code, 400, response.content)
                self.assertFalse(motion.versions.exists())


class PipelineGetsTheSettingsTests(SettingsTestCase):
    def test_a_render_without_settings_calls_the_pipeline_as_before(self):
        _, kw = self.run_with(None)
        self.assertEqual(
            sorted(kw), ["bvh", "calibration_path", "detector", "performer_height_m", "recalibrate"]
        )

    def test_each_setting_reaches_the_pipeline(self):
        _, kw = self.run_with({"smoother": "butterworth", "clap_loudness": 0.5, "clap_times": [1.25, 0.8],
                               "fov": [None, 70], "sync_signal": "chirp"})
        self.assertEqual(kw["smoother"], "butterworth")
        self.assertEqual(kw["clap_threshold"], 0.5)
        self.assertEqual(kw["clap_times"], [1.25, 0.8])
        self.assertEqual(kw["sync_signal"], "chirp")
        # a camera without a typed field of view keeps the pipeline's default
        from mocap_pipeline import config
        self.assertEqual(kw["fov"], [config.DEFAULT_HFOV_DEG, 70.0])

    def test_empty_clap_time_boxes_mean_the_clap_is_found_from_the_sound(self):
        _, kw = self.run_with({"clap_times": None})
        self.assertNotIn("clap_times", kw)


class StaleCameraOrderTests(SettingsTestCase):
    """
    Fix plan item 1: per-camera settings are filled for one camera order. A start sent for an older order (another
    tab, or a page that missed a move) is refused instead of giving one camera another camera's clap time.
    """

    def order(self, motion):
        return [str(link.recording.uuid) for link in motion.motion_recordings.order_by("camera_slot")]

    def test_a_start_filled_for_an_older_camera_order_is_refused(self):
        motion = self.make_take()
        filled_for = self.order(motion)
        url = reverse("motion_camera_order", kwargs={"motion_uuid": motion.uuid})
        self.client.put(url, {"recordings": list(reversed(filled_for))}, format="json")
        response = self.start(motion, {"clap_times": [1.25, 4.0], "cameras": filled_for})
        self.assertEqual(response.status_code, 400, response.content)
        self.assertIn("cameras", str(response.json()).lower())
        self.assertFalse(motion.versions.exists())

    def test_a_start_filled_for_the_current_order_goes_ahead(self):
        motion = self.make_take()
        response = self.start(motion, {"clap_times": [1.25, 4.0], "cameras": self.order(motion)})
        self.assertEqual(response.status_code, 202, response.content)
        self.assertNotIn("cameras", motion.versions.get().settings)


class ClapTimePastTheEndTests(SettingsTestCase):
    """Fix plan item 12: a typed clap time at or past the end of its video is refused before any render."""

    def test_a_clap_time_past_the_end_of_its_video_is_refused_at_start_and_in_the_check(self):
        motion = self.make_take()
        motion.motion_recordings.get(camera_slot=1).recording.__class__.objects.filter(
            motion_links__motion=motion).update(duration_s=25.0)
        response = self.start(motion, {"clap_times": [1.0, 99.0]})
        self.assertEqual(response.status_code, 400, response.content)
        self.assertIn("past the end", str(response.json()))
        check = self.client.post(reverse("motion_check_videos", kwargs={"motion_uuid": motion.uuid}),
                                 {"clap_times": [1.0, 99.0]}, format="json")
        self.assertEqual(check.status_code, 400)
        self.assertIn("past the end", str(check.json()))


class TypedTimesInTheLogTests(SettingsTestCase):
    def test_the_log_says_the_clap_times_were_typed(self):
        logs = {}

        def run(video_paths, out_path, **kw):
            raise SystemExit("stop here")

        self.use_pipeline(run)
        motion = self.make_take()
        self.start(motion, {"clap_times": [1.25, 0.8]})
        version = motion.versions.get()
        rendering.render_version(version.pk)
        version.refresh_from_db()
        self.assertIn("Clap times typed under More settings, so the sound is not searched: Cam 1 1.25 s, Cam 2 0.80 s",
                      version.log)
