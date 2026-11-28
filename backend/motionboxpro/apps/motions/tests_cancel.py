"""
Cancelling a website render (desktop port SPEC done check 5): a waiting render at once, a running one when
its heartbeat sees the request, after which the motion can be rendered again.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_cancel
"""
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from unittest import mock

from django.contrib.auth import get_user_model
from django.urls import reverse
from rest_framework.test import APIClient

from . import rendering
from .models import MotionVersion
from .progress import LiveLog, ProgressReader
from .tests import REAL_BEAT, RenderFailureTestCase


class CancelEndpointTests(RenderFailureTestCase):
    def cancel(self, motion, number=1, client=None):
        url = reverse("motion_version_cancel", kwargs={"motion_uuid": motion.uuid, "number": number})
        return (client or self.client).post(url)

    def version(self, status, **fields):
        motion = self.make_take()
        return motion, MotionVersion.objects.create(motion=motion, number=1, height_m=1.75, status=status, **fields)

    def test_a_render_waiting_for_a_slot_is_cancelled_at_once_and_its_place_freed(self):
        motion, version = self.version(MotionVersion.Status.QUEUED, waiting_for_slot=True)
        with mock.patch.object(rendering, "start_next_renders") as next_renders:
            response = self.cancel(motion)
        self.assertEqual(response.status_code, 202)
        version.refresh_from_db()
        self.assertEqual(version.status, MotionVersion.Status.CANCELLED)
        self.assertFalse(version.waiting_for_slot)
        self.assertIsNotNone(version.finished_at)
        next_renders.assert_called_once()
        self.assertEqual(response.json()["versions"][-1]["status"], "cancelled")

    def test_a_running_render_is_asked_to_stop_and_stays_running_until_it_does(self):
        motion, version = self.version(MotionVersion.Status.RUNNING)
        self.assertEqual(self.cancel(motion).status_code, 202)
        version.refresh_from_db()
        self.assertEqual(version.status, MotionVersion.Status.RUNNING)
        self.assertIsNotNone(version.cancel_requested_at)
        self.assertTrue(self.api_versions(motion)[0][-1]["cancel_requested"])

    def test_a_render_whose_process_is_starting_is_cancelled_and_its_process_does_nothing(self):
        ran = []
        self.use_pipeline(lambda *a, **kw: ran.append(1))
        motion, version = self.version(MotionVersion.Status.QUEUED)
        self.cancel(motion)
        rendering.render_version(version.pk)
        version.refresh_from_db()
        self.assertEqual((version.status, ran), (MotionVersion.Status.CANCELLED, []))

    def test_a_finished_render_has_nothing_to_cancel(self):
        for status in (MotionVersion.Status.DONE, MotionVersion.Status.FAILED, MotionVersion.Status.CANCELLED):
            with self.subTest(status=status):
                MotionVersion.objects.all().delete()
                motion, version = self.version(status)
                response = self.cancel(motion)
                self.assertEqual(response.status_code, 409)
                version.refresh_from_db()
                self.assertEqual(version.status, status)

    def test_after_a_cancel_the_motion_can_be_rendered_again(self):
        motion, version = self.version(MotionVersion.Status.QUEUED, waiting_for_slot=True)
        self.cancel(motion)
        with mock.patch.object(rendering, "start_render", return_value=True):
            response = self.client.post(reverse("motion_version_start", kwargs={"motion_uuid": motion.uuid}),
                                        {"pose_model": "mediapipe"}, format="json")
        self.assertEqual(response.status_code, 202, response.content)
        self.assertEqual(motion.versions.count(), 2)

    def test_someone_else_cannot_cancel_and_logged_out_is_refused(self):
        motion, version = self.version(MotionVersion.Status.RUNNING)
        other = APIClient()
        other.force_authenticate(get_user_model().objects.create_user(email="other@example.com", password="unused"))
        self.assertEqual(self.cancel(motion, client=other).status_code, 404)
        self.assertIn(self.cancel(motion, client=APIClient()).status_code, (401, 403))
        version.refresh_from_db()
        self.assertIsNone(version.cancel_requested_at)


class HeartbeatStopsACancelledRenderTests(RenderFailureTestCase):
    def test_the_beat_saves_cancelled_with_the_log_so_far_stops_the_workers_and_ends_the_process(self):
        motion = self.make_take()
        version = MotionVersion.objects.create(motion=motion, number=1, height_m=1.75, status=MotionVersion.Status.RUNNING)
        videos = ["/srv/x/cam0.mp4", "/srv/x/cam1.mp4"]
        reader = ProgressReader(videos)
        log = LiveLog(reader)
        log.write(f"Detecting joints in {videos[0]} (mediapipe)\nDetecting joints in {videos[1]} (mediapipe)\n"
                  "Detecting 2 videos at once, 2 processes\n"
                  f"progress: detect {videos[0]} 30/90\n")
        folder = Path(tempfile.mkdtemp(prefix="motion-version-"))
        (folder / "out3d.keypoints.cam0.npz").write_bytes(b"x")
        rendering._live[version.pk] = (log, reader, {}, folder)
        self.addCleanup(rendering._live.pop, version.pk, None)
        MotionVersion.objects.filter(pk=version.pk).update(cancel_requested_at=version.created_at)

        stop = threading.Event()
        exits = []
        rendering._main_done.clear()
        self.addCleanup(rendering._cancelling.clear)
        with mock.patch.object(rendering, "PROGRESS_SECONDS", 0.01), \
                mock.patch.object(rendering, "CANCEL_GRACE_SECONDS", 0.05), \
                mock.patch.object(rendering, "_stop_children") as stop_children, \
                mock.patch.object(rendering, "_exit_process", lambda: (exits.append(1), stop.set())):
            REAL_BEAT(version.pk, stop)

        version.refresh_from_db()
        self.assertEqual(version.status, MotionVersion.Status.CANCELLED)
        self.assertIsNotNone(version.finished_at)
        self.assertIn("Detecting 2 videos at once", version.log)
        self.assertTrue(version.log.rstrip().endswith(rendering.CANCELLED_LINE))
        self.assertEqual([c["state"] for c in version.progress["cameras"]], ["cancelled", "cancelled"])
        stop_children.assert_called_once()
        self.assertEqual(exits, [1])
        self.assertFalse(folder.exists())

    def test_without_a_cancel_the_beat_carries_on(self):
        motion = self.make_take()
        version = MotionVersion.objects.create(motion=motion, number=1, height_m=1.75, status=MotionVersion.Status.RUNNING)
        event = threading.Event()
        timer = threading.Timer(0.1, event.set)
        with mock.patch.object(rendering, "PROGRESS_SECONDS", 0.01), \
                mock.patch.object(rendering, "_exit_process") as exit_process:
            timer.start()
            REAL_BEAT(version.pk, event)
        exit_process.assert_not_called()
        version.refresh_from_db()
        self.assertEqual(version.status, MotionVersion.Status.RUNNING)


class CancelledRenderSavesNoResultTests(RenderFailureTestCase):
    def cancel_during(self, then):
        """A render whose pipeline is cancelled part way (as _stop_for_cancel does), then does `then`."""
        def run(video_paths, out_path, **kw):
            print("Detecting joints")
            version = MotionVersion.objects.get(motion__name="Warm-up")
            MotionVersion.objects.filter(pk=version.pk).update(status=MotionVersion.Status.CANCELLED,
                                                                log="Detecting joints\nCancelled by its owner.\n")
            rendering._cancelling.set()
            then(out_path)

        self.addCleanup(rendering._cancelling.clear)
        return self.render(run)

    def test_the_stopped_workers_error_is_not_saved_as_a_failure(self):
        def broken_pool(out_path):
            raise RuntimeError("A process in the process pool was terminated abruptly")

        motion, version = self.cancel_during(broken_pool)
        self.assertEqual((version.status, version.error), (MotionVersion.Status.CANCELLED, ""))
        self.assertTrue(version.log.endswith("Cancelled by its owner.\n"))

    def test_a_pipeline_that_stops_itself_after_a_cancel_is_not_saved_as_failed_either(self):
        def stop(out_path):
            raise SystemExit("Detection failed for 2 of 2 videos.")

        motion, version = self.cancel_during(stop)
        self.assertEqual(version.status, MotionVersion.Status.CANCELLED)

    def test_a_render_that_finishes_after_a_cancel_stays_cancelled(self):
        from .tests import write_outputs

        motion, version = self.cancel_during(write_outputs)
        self.assertEqual(version.status, MotionVersion.Status.CANCELLED)

    def test_the_next_render_in_the_same_process_starts_with_no_cancel(self):
        rendering._cancelling.set()

        def run(video_paths, out_path, **kw):
            from .tests import write_outputs
            write_outputs(out_path)

        motion, version = self.render(run)
        self.assertEqual(version.status, MotionVersion.Status.DONE)


class StopChildrenTests(RenderFailureTestCase):
    def test_every_process_the_render_started_is_stopped(self):
        # two children that would run for a minute, one of them with a child of its own
        code = "import subprocess, sys, time; subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); time.sleep(60)"
        children = [subprocess.Popen([sys.executable, "-c", code]), subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])]
        import psutil
        import time
        deadline = time.time() + 5
        while time.time() < deadline and len(psutil.Process().children(recursive=True)) < 3:
            time.sleep(0.05)
        pids = [p.pid for p in psutil.Process().children(recursive=True)]
        self.assertGreaterEqual(len(pids), 3)
        rendering._stop_children()
        for child in children:
            child.wait(timeout=5)
        self.assertFalse([pid for pid in pids if psutil.pid_exists(pid) and psutil.Process(pid).status() != psutil.STATUS_ZOMBIE])
