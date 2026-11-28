"""
A website render followed while it runs (desktop port SPEC done checks 3, 4 and 6): the stage and per-camera
progress the render saves, its log so far, and the log endpoint. The render itself is the real
rendering.render_version with a stand-in pipeline, as in tests.RenderFailureTestCase.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_live
"""
import os
import threading
from unittest import mock

from django.contrib.auth import get_user_model
from django.urls import reverse
from rest_framework.test import APIClient

from . import rendering
from .models import MotionVersion
from .progress import LiveLog, ProgressReader
from .tests import REAL_BEAT, RenderFailureTestCase, write_outputs


def detection_lines(video_paths, frames=(30, 60)):
    """What the pipeline prints while it detects two videos, with progress on."""
    lines = [f"Detecting joints in {v} (mediapipe)" for v in video_paths]
    lines.append("Detecting 2 videos at once, 2 processes")
    for f in frames:
        lines += [f"progress: detect {v} {f}/90" for v in video_paths]
    return lines


class RenderProgressTests(RenderFailureTestCase):
    def test_a_finished_render_keeps_its_stages_and_each_cameras_count(self):
        seen_env = []

        def run(video_paths, out_path, **kw):
            seen_env.append(os.environ.get("MOCAP_PROGRESS"))
            for line in detection_lines(video_paths):
                print(line)
            for v in video_paths:
                print(f"Detected joints in {v} (12 s)")
            print("Clap at cam0 1.0 s, cam1 2.0 s")
            print(f"Saved calibration to {out_path}.calibration.json")
            write_outputs(out_path)
            print(f"Saved skeleton animation to {out_path}.bvh")

        motion, version = self.render(run)
        self.assertEqual(version.status, MotionVersion.Status.DONE)
        # detection prints its per-frame lines only with this set (detect.py)
        self.assertEqual(seen_env, ["1"])
        self.assertEqual(version.stage, "writing")
        cams = version.progress["cameras"]
        self.assertEqual([(c["slot"], c["name"], c["state"], c["frame"], c["total"]) for c in cams],
                         [(0, "cam0.mp4", "done", 90, 90), (1, "cam1.mp4", "done", 90, 90)])

    def test_a_camera_that_failed_is_named_with_its_reason_and_no_folder(self):
        def run(video_paths, out_path, **kw):
            for line in detection_lines(video_paths):
                print(line)
            print(f"Detected joints in {video_paths[0]} (12 s)")
            print(f"Detection failed for {video_paths[1]}: OSError: cannot read {video_paths[1]}")
            raise SystemExit("Detection failed for 1 of 2 videos.")

        motion, version = self.render(run)
        self.assertEqual(version.status, MotionVersion.Status.FAILED)
        failed = version.progress["cameras"][1]
        self.assertEqual((failed["name"], failed["state"]), ("cam1.mp4", "failed"))
        self.assertIn("cannot read", failed["detail"])
        self.assertNotIn(str(self.media), failed["detail"])
        self.assertNotIn("server folder", failed["detail"])

    def test_the_motion_page_is_sent_the_stage_and_progress(self):
        def run(video_paths, out_path, **kw):
            for line in detection_lines(video_paths):
                print(line)
            write_outputs(out_path)

        motion, version = self.render(run)
        sent = self.api_versions(motion)[0][-1]
        self.assertEqual(sent["stage"], "detecting")
        self.assertEqual(sent["stage_label"], "Detecting joints")
        self.assertEqual([c["frame"] for c in sent["progress"]["cameras"]], [60, 60])


class HeartbeatSavesProgressTests(RenderFailureTestCase):
    def running_version(self):
        motion = self.make_take()
        return MotionVersion.objects.create(motion=motion, number=1, height_m=1.75, status=MotionVersion.Status.RUNNING)

    def beat(self, version, live, beats=3):
        """Runs the real heartbeat, fast, for `beats` beats, with `live` as the render's log and progress."""
        stop = threading.Event()
        rendering._live[version.pk] = live
        self.addCleanup(rendering._live.pop, version.pk, None)
        count = []
        real_filter = MotionVersion.objects.filter

        def counted(*args, **kwargs):
            count.append(1)
            if len(count) >= beats:
                stop.set()
            return real_filter(*args, **kwargs)

        with mock.patch.object(rendering, "PROGRESS_SECONDS", 0.01), \
                mock.patch.object(MotionVersion.objects, "filter", side_effect=counted):
            REAL_BEAT(version.pk, stop)
        version.refresh_from_db()
        return version

    def test_while_running_the_beat_saves_stage_counts_and_the_log_so_far(self):
        version = self.running_version()
        videos = ["/srv/x/cam0.mp4", "/srv/x/cam1.mp4"]
        reader = ProgressReader(videos)
        log = LiveLog(reader)
        for line in detection_lines(videos, frames=(30,)):
            log.write(line + "\n")
        version = self.beat(version, (log, reader, {}))
        self.assertEqual(version.stage, "detecting")
        self.assertEqual([c["frame"] for c in version.progress["cameras"]], [30, 30])
        self.assertIn("Detecting 2 videos at once", version.log)

    def test_a_late_beat_never_puts_an_older_log_over_a_finished_one(self):
        version = self.running_version()
        reader = ProgressReader(["/srv/x/cam0.mp4"])
        log = LiveLog(reader)
        log.write("an older line\n")
        # the render has saved its result already
        MotionVersion.objects.filter(pk=version.pk).update(status=MotionVersion.Status.DONE, log="the whole log\n")
        version = self.beat(version, (log, reader, {}))
        self.assertEqual(version.log, "the whole log\n")


class LogEndpointTests(RenderFailureTestCase):
    def log(self, motion, number=1, client=None):
        url = reverse("motion_version_log", kwargs={"motion_uuid": motion.uuid, "number": number})
        return (client or self.client).get(url)

    def test_a_finished_render_shows_every_line_without_folders_or_tracebacks(self):
        def run(video_paths, out_path, **kw):
            for line in detection_lines(video_paths):
                print(line)
            print(f"Saved calibration to {out_path}.calibration.json")
            write_outputs(out_path)

        motion, version = self.render(run)
        body = self.log(motion).json()
        self.assertFalse(body["running"])
        self.assertIn("Detecting 2 videos at once, 2 processes", body["lines"])
        self.assertTrue(any(line.startswith("Saved calibration to") for line in body["lines"]))
        whole = "\n".join(body["lines"])
        self.assertNotIn(str(self.media), whole)
        self.assertNotIn("server folder", whole)
        self.assertNotIn("motion-version-", whole)
        # the per-frame counters are in the progress panel, not here
        self.assertFalse(any(line.startswith("progress: ") for line in body["lines"]))
        self.assertIn("progress: detect", MotionVersion.objects.get(pk=version.pk).log)

    def test_a_failed_render_keeps_the_error_line_but_not_the_traceback(self):
        def run(video_paths, out_path, **kw):
            print("Detecting joints")
            raise ValueError("the clap was not found")

        motion, version = self.render(run)
        lines = self.log(motion).json()["lines"]
        self.assertIn("ValueError: the clap was not found", lines)
        self.assertFalse(any(line.startswith("Traceback") or line.strip().startswith("File ") for line in lines))

    def test_a_running_render_shows_what_it_has_printed_so_far(self):
        motion = self.make_take()
        MotionVersion.objects.create(motion=motion, number=1, height_m=1.75, status=MotionVersion.Status.RUNNING,
                                     log="Detecting joints in cam0.mp4 (mediapipe)\n")
        body = self.log(motion).json()
        self.assertTrue(body["running"])
        self.assertEqual(body["lines"], ["Detecting joints in cam0.mp4 (mediapipe)"])

    def test_someone_elses_log_is_not_found_and_logged_out_is_refused(self):
        motion = self.make_take()
        MotionVersion.objects.create(motion=motion, number=1, height_m=1.75, status=MotionVersion.Status.DONE, log="x\n")
        other = APIClient()
        other.force_authenticate(get_user_model().objects.create_user(email="other@example.com", password="unused"))
        self.assertEqual(self.log(motion, client=other).status_code, 404)
        self.assertIn(self.log(motion, client=APIClient()).status_code, (401, 403))
        self.assertEqual(self.log(motion, number=9).status_code, 404)
