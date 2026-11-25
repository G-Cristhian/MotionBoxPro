import csv
import io
import json
from datetime import timedelta
from unittest import mock

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from mocap_pipeline.joints import MEDIAPIPE_JOINTS
from motionboxpro.apps.recordings.models import Recording

from .models import Motion, MotionRecording, MotionVersion
from . import rendering
from .rendering import (
    GB,
    MAX_RENDERS_RUNNING,
    MEMORY_HEADROOM,
    STALE_AFTER_SECONDS,
    _after_render_exit,
    _finish,
    _watch_render,
    fail_stale_renders,
    mark_failed_if_active,
    render_memory,
    start_next_renders,
)
from .serializers import MAX_RENDERS_PER_USER

BUSY_MESSAGE = "A render of this motion is still running. Wait until it has finished."
CAP_MESSAGE = f"You already have {MAX_RENDERS_PER_USER} renders running or waiting. Wait until one has finished."
STALE_MESSAGE = "The render stopped unexpectedly (no sign of life for over a minute)."


def make_motion(owner, name="Motion", cameras=2):
    """A motion with its cameras and a height, so only the busy check can stop a render."""
    motion = Motion.objects.create(owner=owner, name=name)
    for slot in range(cameras):
        recording = Recording.objects.create(owner=owner, video=f"videos/{name}-{slot}.mp4", performer_height=1.8)
        MotionRecording.objects.create(motion=motion, recording=recording, camera_slot=slot)

    return motion


def make_version(motion, status, waiting=False):
    number = motion.versions.count() + 1

    return MotionVersion.objects.create(
        motion=motion, number=number, height_m=1.8, status=status, waiting_for_slot=waiting
    )


def seconds_ago(seconds):
    return timezone.now() - timedelta(seconds=seconds)


def set_times(version, **fields):
    """Sets timestamps with update(), since created_at can't be set through save()."""
    MotionVersion.objects.filter(pk=version.pk).update(**fields)
    version.refresh_from_db()


# stale enough, and fresh enough, with room to spare either side of STALE_AFTER_SECONDS
OLD = STALE_AFTER_SECONDS + 30
FRESH = STALE_AFTER_SECONDS - 30


# the render process is never started
@mock.patch("motionboxpro.apps.motions.rendering.start_render")
class StartRenderingBusyCheckTests(TestCase):
    """
    A render is refused while the same motion is queued or running, or while the user already has
    MAX_RENDERS_PER_USER renders queued or running across their motions. Other users' renders don't count.
    """

    def setUp(self):
        User = get_user_model()
        self.user = User.objects.create_user(email="owner@example.com", password="unused")
        self.other_user = User.objects.create_user(email="other@example.com", password="unused")
        self.motion = make_motion(self.user, "Mine")
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def start(self, motion):
        url = reverse("motion_version_start", kwargs={"motion_uuid": motion.uuid})

        return self.client.post(url, {"pose_model": "mediapipe"}, format="json")

    def assert_started(self, response):
        self.assertEqual(response.status_code, 202, response.content)
        self.assertEqual(self.motion.versions.filter(status=MotionVersion.Status.QUEUED).count(), 1)

    def test_queued_version_of_this_motion_blocks(self, _start_render):
        make_version(self.motion, MotionVersion.Status.QUEUED)

        response = self.start(self.motion)

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["non_field_errors"], [BUSY_MESSAGE])
        self.assertEqual(self.motion.versions.count(), 1)

    def test_running_version_of_this_motion_blocks(self, _start_render):
        make_version(self.motion, MotionVersion.Status.RUNNING)

        response = self.start(self.motion)

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["non_field_errors"], [BUSY_MESSAGE])
        self.assertEqual(self.motion.versions.count(), 1)

    def test_finished_versions_of_this_motion_do_not_block(self, _start_render):
        make_version(self.motion, MotionVersion.Status.DONE)
        make_version(self.motion, MotionVersion.Status.FAILED)

        response = self.start(self.motion)

        self.assertEqual(response.status_code, 202, response.content)
        self.assertEqual(self.motion.versions.count(), 3)

    def test_another_users_renders_do_not_count(self, _start_render):
        for i in range(MAX_RENDERS_PER_USER):
            make_version(make_motion(self.other_user, f"Theirs {i}"), MotionVersion.Status.RUNNING)

        self.assert_started(self.start(self.motion))

    def test_renders_of_other_motions_below_the_cap_do_not_block(self, _start_render):
        # queued and running both count toward the cap
        statuses = [MotionVersion.Status.RUNNING, MotionVersion.Status.QUEUED]
        for i in range(MAX_RENDERS_PER_USER - 1):
            make_version(make_motion(self.user, f"Other {i}"), statuses[i % 2])

        self.assert_started(self.start(self.motion))

    def test_renders_of_other_motions_at_the_cap_block(self, _start_render):
        statuses = [MotionVersion.Status.RUNNING, MotionVersion.Status.QUEUED]
        for i in range(MAX_RENDERS_PER_USER):
            make_version(make_motion(self.user, f"Other {i}"), statuses[i % 2])

        response = self.start(self.motion)

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["non_field_errors"], [CAP_MESSAGE])
        self.assertFalse(self.motion.versions.exists())

    def test_finished_renders_of_other_motions_do_not_count(self, _start_render):
        for i in range(MAX_RENDERS_PER_USER):
            other = make_motion(self.user, f"Other {i}")
            make_version(other, MotionVersion.Status.DONE)
            make_version(other, MotionVersion.Status.FAILED)

        self.assert_started(self.start(self.motion))

    def test_dead_renders_of_other_motions_do_not_use_up_slots(self, _start_render):
        for i in range(MAX_RENDERS_PER_USER):
            dead = make_version(make_motion(self.user, f"Other {i}"), MotionVersion.Status.RUNNING)
            set_times(dead, heartbeat_at=seconds_ago(OLD))

        self.assert_started(self.start(self.motion))


class OneMotionTestCase(TestCase):
    """One user with one motion, and a check of a version's status and error as the database has them."""

    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="unused")
        self.motion = make_motion(self.user)

    def assert_status(self, version, status, error=""):
        version.refresh_from_db()
        self.assertEqual(version.status, status)
        self.assertEqual(version.error, error)


class StaleRenderTests(OneMotionTestCase):
    """A queued or running render with no sign of life for STALE_AFTER_SECONDS is marked failed."""

    def test_old_heartbeat_is_marked_failed(self):
        version = make_version(self.motion, MotionVersion.Status.RUNNING)
        set_times(version, heartbeat_at=seconds_ago(OLD))

        fail_stale_renders(self.motion.versions.all())

        self.assert_status(version, MotionVersion.Status.FAILED, STALE_MESSAGE)
        self.assertIsNotNone(version.finished_at)

    def test_fresh_heartbeat_is_left_alone(self):
        # created long ago, but beating: the heartbeat counts, not the creation
        version = make_version(self.motion, MotionVersion.Status.RUNNING)
        set_times(version, created_at=seconds_ago(OLD * 10), heartbeat_at=seconds_ago(FRESH))

        fail_stale_renders(self.motion.versions.all())

        self.assert_status(version, MotionVersion.Status.RUNNING)

    def test_done_is_left_alone(self):
        version = make_version(self.motion, MotionVersion.Status.DONE)
        set_times(version, created_at=seconds_ago(OLD), heartbeat_at=seconds_ago(OLD))

        fail_stale_renders(self.motion.versions.all())

        self.assert_status(version, MotionVersion.Status.DONE)

    def test_queued_without_heartbeat_and_old_creation_is_marked_failed(self):
        version = make_version(self.motion, MotionVersion.Status.QUEUED)
        set_times(version, created_at=seconds_ago(OLD))

        fail_stale_renders(self.motion.versions.all())

        self.assert_status(version, MotionVersion.Status.FAILED, STALE_MESSAGE)

    def test_queued_without_heartbeat_and_recent_creation_is_left_alone(self):
        version = make_version(self.motion, MotionVersion.Status.QUEUED)

        fail_stale_renders(self.motion.versions.all())

        self.assert_status(version, MotionVersion.Status.QUEUED)

    def test_only_the_given_queryset_is_checked(self):
        other = make_version(make_motion(self.user, "Other"), MotionVersion.Status.RUNNING)
        set_times(other, heartbeat_at=seconds_ago(OLD))

        fail_stale_renders(self.motion.versions.all())

        self.assert_status(other, MotionVersion.Status.RUNNING)

    def test_mark_failed_if_active_marks_queued_and_running(self):
        queued = make_version(self.motion, MotionVersion.Status.QUEUED)
        running = make_version(self.motion, MotionVersion.Status.RUNNING)

        mark_failed_if_active(queued.pk, "gone")
        mark_failed_if_active(running.pk, "gone")

        self.assert_status(queued, MotionVersion.Status.FAILED, "gone")
        self.assert_status(running, MotionVersion.Status.FAILED, "gone")

    def test_mark_failed_if_active_leaves_done_and_failed_alone(self):
        done = make_version(self.motion, MotionVersion.Status.DONE)
        failed = make_version(self.motion, MotionVersion.Status.FAILED)
        MotionVersion.objects.filter(pk=failed.pk).update(error="the pipeline's own error")

        mark_failed_if_active(done.pk, "gone")
        mark_failed_if_active(failed.pk, "gone")

        self.assert_status(done, MotionVersion.Status.DONE)
        self.assertIsNone(done.finished_at)
        self.assert_status(failed, MotionVersion.Status.FAILED, "the pipeline's own error")

    def test_finish_overwrites_failed_with_done(self):
        # the render process holds its version from before the stale check failed it, e.g. across machine sleep
        version = make_version(self.motion, MotionVersion.Status.RUNNING)
        mark_failed_if_active(version.pk, STALE_MESSAGE)

        _finish(version, MotionVersion.Status.DONE)

        self.assert_status(version, MotionVersion.Status.DONE)


@mock.patch("motionboxpro.apps.motions.rendering.start_render")
class StuckRenderClearedTests(OneMotionTestCase):
    """Opening a motion clears a render whose process died, so the motion can render again."""

    def setUp(self):
        super().setUp()
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def test_detail_view_clears_stuck_version_so_next_render_starts(self, _start_render):
        stuck = make_version(self.motion, MotionVersion.Status.RUNNING)
        set_times(stuck, heartbeat_at=seconds_ago(OLD))

        detail = self.client.get(reverse("motion_detail", kwargs={"uuid": self.motion.uuid}))

        self.assertEqual(detail.status_code, 200)
        self.assertEqual(detail.json()["versions"][0]["status"], MotionVersion.Status.FAILED)
        self.assertEqual(detail.json()["versions"][0]["error"], STALE_MESSAGE)

        url = reverse("motion_version_start", kwargs={"motion_uuid": self.motion.uuid})
        response = self.client.post(url, {"pose_model": "mediapipe"}, format="json")

        self.assertEqual(response.status_code, 202, response.content)
        self.assertEqual(self.motion.versions.filter(status=MotionVersion.Status.QUEUED).count(), 1)

    def test_list_view_clears_stuck_versions_of_own_motions(self, _start_render):
        stuck = make_version(self.motion, MotionVersion.Status.RUNNING)
        set_times(stuck, heartbeat_at=seconds_ago(OLD))

        response = self.client.get(reverse("motion_list"))

        self.assertEqual(response.status_code, 200)
        stuck.refresh_from_db()
        self.assertEqual(stuck.status, MotionVersion.Status.FAILED)


class RenderExitWatcherTests(OneMotionTestCase):
    """Once the render process has exited, a version still queued or running is marked failed."""

    def test_running_with_exit_code_1_is_marked_failed(self):
        version = make_version(self.motion, MotionVersion.Status.RUNNING)

        _after_render_exit(version.pk, 1)

        self.assert_status(
            version, MotionVersion.Status.FAILED, "The render process stopped unexpectedly (exit code 1)."
        )
        self.assertIsNotNone(version.finished_at)

    def test_negative_exit_code_names_the_signal(self):
        version = make_version(self.motion, MotionVersion.Status.RUNNING)

        _after_render_exit(version.pk, -9)

        self.assert_status(
            version, MotionVersion.Status.FAILED, "The render process stopped unexpectedly (killed by signal 9)."
        )

    def test_exit_code_0_while_still_running_is_marked_failed(self):
        version = make_version(self.motion, MotionVersion.Status.RUNNING)

        _after_render_exit(version.pk, 0)

        self.assert_status(
            version, MotionVersion.Status.FAILED, "The render process stopped unexpectedly (exit code 0)."
        )

    def test_queued_is_marked_failed(self):
        # the process died before it switched the version to running
        version = make_version(self.motion, MotionVersion.Status.QUEUED)

        _after_render_exit(version.pk, 1)

        self.assert_status(
            version, MotionVersion.Status.FAILED, "The render process stopped unexpectedly (exit code 1)."
        )

    def test_done_is_left_alone(self):
        version = make_version(self.motion, MotionVersion.Status.DONE)

        _after_render_exit(version.pk, 0)

        self.assert_status(version, MotionVersion.Status.DONE)
        self.assertIsNone(version.finished_at)


@mock.patch("motionboxpro.apps.motions.rendering.start_render")
class RenderQueueTests(TestCase):
    """
    At most MAX_RENDERS_RUNNING renders run at once on the whole server. A new render waits in line
    (waiting_for_slot) and gets a slot, oldest first, as soon as one is free. A waiting render has no
    process, so the stale check leaves it alone however long it waits. Memory is plentiful here;
    MemoryAdmissionTests covers renders held back by memory.
    """

    def setUp(self):
        memory = mock.patch.object(rendering, "available_memory", return_value=1000 * GB)
        memory.start()
        self.addCleanup(memory.stop)
        User = get_user_model()
        self.user = User.objects.create_user(email="owner@example.com", password="unused")
        self.other_user = User.objects.create_user(email="other@example.com", password="unused")
        self.motion = make_motion(self.user, "Mine")
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def fill_slots(self):
        """MAX_RENDERS_RUNNING renders running, by another user."""
        return [
            make_version(make_motion(self.other_user, f"Busy {i}"), MotionVersion.Status.RUNNING)
            for i in range(MAX_RENDERS_RUNNING)
        ]

    def waiting(self, name, seconds_waited):
        version = make_version(make_motion(self.other_user, name), MotionVersion.Status.QUEUED, waiting=True)
        set_times(version, created_at=seconds_ago(seconds_waited))

        return version

    def start(self, motion):
        url = reverse("motion_version_start", kwargs={"motion_uuid": motion.uuid})
        # runs the view's on_commit hook, as a real request would once its transaction commits
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.post(url, {"pose_model": "mediapipe"}, format="json")

    def detail(self, motion):
        return self.client.get(reverse("motion_detail", kwargs={"uuid": motion.uuid})).json()

    def test_with_a_free_slot_the_render_starts_at_once(self, start_render):
        response = self.start(self.motion)

        self.assertEqual(response.status_code, 202, response.content)
        version = self.motion.versions.get()
        start_render.assert_called_once_with(version.pk)
        self.assertFalse(version.waiting_for_slot)
        self.assertIsNotNone(version.heartbeat_at)

    def test_with_every_slot_taken_the_render_waits_in_line(self, start_render):
        self.fill_slots()

        response = self.start(self.motion)

        self.assertEqual(response.status_code, 202, response.content)
        version = self.motion.versions.get()
        start_render.assert_not_called()
        self.assertEqual(version.status, MotionVersion.Status.QUEUED)
        self.assertTrue(version.waiting_for_slot)
        self.assertEqual(self.detail(self.motion)["versions"][0]["queue_position"], 1)

    def test_a_freed_slot_goes_to_the_oldest_waiting_render(self, start_render):
        busy = self.fill_slots()
        newest = self.waiting("Newest", 10)
        oldest = self.waiting("Oldest", 300)
        middle = self.waiting("Middle", 100)
        set_times(busy[0], status=MotionVersion.Status.DONE)

        start_next_renders()

        start_render.assert_called_once_with(oldest.pk)
        for version, waiting in [(oldest, False), (middle, True), (newest, True)]:
            version.refresh_from_db()
            self.assertEqual(version.waiting_for_slot, waiting)

    def test_only_free_slots_are_filled(self, start_render):
        renders = [self.waiting(f"Waiting {i}", 100 - i) for i in range(MAX_RENDERS_RUNNING + 1)]

        start_next_renders()

        self.assertEqual([c.args[0] for c in start_render.call_args_list], [v.pk for v in renders[:MAX_RENDERS_RUNNING]])
        renders[-1].refresh_from_db()
        self.assertTrue(renders[-1].waiting_for_slot)

    def test_queue_positions_count_the_whole_server_line(self, _start_render):
        self.fill_slots()
        self.waiting("Ahead", 100)
        mine = make_version(self.motion, MotionVersion.Status.QUEUED, waiting=True)

        versions = self.detail(self.motion)["versions"]

        self.assertEqual(versions[0]["uuid"], str(mine.uuid))
        self.assertEqual(versions[0]["queue_position"], 2)

    def test_a_running_render_has_no_queue_position(self, _start_render):
        make_version(self.motion, MotionVersion.Status.RUNNING)

        self.assertIsNone(self.detail(self.motion)["versions"][0]["queue_position"])

    def test_a_long_wait_is_not_taken_for_a_dead_render(self, _start_render):
        self.fill_slots()
        version = self.waiting("Patient", STALE_AFTER_SECONDS * 10)

        fail_stale_renders(MotionVersion.objects.all())

        version.refresh_from_db()
        self.assertEqual(version.status, MotionVersion.Status.QUEUED)
        self.assertTrue(version.waiting_for_slot)

    def test_a_render_that_waited_long_gets_a_fresh_minute_to_start(self, start_render):
        version = self.waiting("Patient", STALE_AFTER_SECONDS * 10)

        start_next_renders()
        # the process hasn't switched it to running yet, and creation was long ago
        fail_stale_renders(MotionVersion.objects.all())

        start_render.assert_called_once_with(version.pk)
        version.refresh_from_db()
        self.assertEqual(version.status, MotionVersion.Status.QUEUED)
        self.assertFalse(version.waiting_for_slot)

    def test_dead_renders_of_any_user_give_their_slots_back(self, start_render):
        for dead in self.fill_slots():
            set_times(dead, heartbeat_at=seconds_ago(OLD))
        version = self.waiting("Next", 10)

        start_next_renders()

        start_render.assert_called_once_with(version.pk)

    def test_opening_a_motion_starts_renders_left_waiting(self, start_render):
        # e.g. the web server restarted while they waited, so no render exit will come to start them
        mine = make_version(self.motion, MotionVersion.Status.QUEUED, waiting=True)

        self.detail(self.motion)

        start_render.assert_called_once_with(mine.pk)

    def test_a_render_process_exiting_starts_the_next_in_line(self, start_render):
        busy = self.fill_slots()
        version = self.waiting("Next", 10)
        set_times(busy[0], status=MotionVersion.Status.DONE)
        process = mock.Mock(exitcode=0)

        # the watcher closes its thread's database connection at the end; here that is the test's own
        with mock.patch.object(connection, "close"):
            _watch_render(process, busy[0].pk)

        process.join.assert_called_once()
        start_render.assert_called_once_with(version.pk)


@mock.patch.object(rendering, "MAX_RENDERS_RUNNING", 10)
@mock.patch("motionboxpro.apps.motions.rendering.start_render")
class MemoryAdmissionTests(TestCase):
    """
    A waiting render starts only when the machine has its render_memory free, after MEMORY_HEADROOM
    and after the memory of renders still loading. With no render running, the next one starts anyway.
    The hard cap is patched high here, so only memory holds renders back.
    """

    MEDIAPIPE_2_CAMERAS = render_memory("mediapipe", 2)

    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="unused")

    def running(self, seconds_ago_started=600):
        version = make_version(make_motion(self.user, "Running"), MotionVersion.Status.RUNNING)
        set_times(version, started_at=seconds_ago(seconds_ago_started))

        return version

    def waiting(self, name, seconds_waited, pose_model="mediapipe", cameras=2):
        version = make_version(make_motion(self.user, name, cameras), MotionVersion.Status.QUEUED, waiting=True)
        set_times(version, created_at=seconds_ago(seconds_waited), pose_model=pose_model)

        return version

    def free_memory(self, amount):
        """The machine reports `amount` of memory free beyond the headroom."""
        return mock.patch.object(rendering, "available_memory", return_value=MEMORY_HEADROOM + amount)

    def started(self, start_render):
        return [c.args[0] for c in start_render.call_args_list]

    def test_rtmpose_and_more_cameras_need_more_memory(self, _start_render):
        self.assertGreater(render_memory("rtmpose", 2), render_memory("mediapipe", 2))
        self.assertEqual(render_memory("mediapipe", 4), 2 * render_memory("mediapipe", 2))

    def test_a_render_starts_when_there_is_memory_for_it(self, start_render):
        self.running()
        version = self.waiting("Next", 10)

        with self.free_memory(self.MEDIAPIPE_2_CAMERAS + 0.1 * GB):
            start_next_renders()

        self.assertEqual(self.started(start_render), [version.pk])

    def test_a_render_waits_while_memory_is_short(self, start_render):
        self.running()
        version = self.waiting("Next", 10)

        with self.free_memory(self.MEDIAPIPE_2_CAMERAS - 0.1 * GB):
            start_next_renders()

        start_render.assert_not_called()
        version.refresh_from_db()
        self.assertTrue(version.waiting_for_slot)

    def test_with_nothing_running_one_render_starts_whatever_the_memory(self, start_render):
        first = self.waiting("First", 20)
        self.waiting("Second", 10)

        with self.free_memory(-MEMORY_HEADROOM):
            start_next_renders()

        self.assertEqual(self.started(start_render), [first.pk])

    def test_memory_is_shared_out_among_the_renders_it_starts(self, start_render):
        self.running()
        first = self.waiting("First", 30)
        second = self.waiting("Second", 20)
        self.waiting("Third", 10)

        with self.free_memory(2.5 * self.MEDIAPIPE_2_CAMERAS):
            start_next_renders()

        self.assertEqual(self.started(start_render), [first.pk, second.pk])

    def test_a_render_still_loading_has_its_memory_set_aside(self, start_render):
        # it started seconds ago, so its models aren't in memory yet and the free memory overstates
        self.running(seconds_ago_started=5)
        version = self.waiting("Next", 10)

        with self.free_memory(1.5 * self.MEDIAPIPE_2_CAMERAS):
            start_next_renders()

        start_render.assert_not_called()

        # a minute on, its memory is in use and counted by the machine itself
        MotionVersion.objects.filter(status=MotionVersion.Status.RUNNING).update(started_at=seconds_ago(600))
        with self.free_memory(1.5 * self.MEDIAPIPE_2_CAMERAS):
            start_next_renders()

        self.assertEqual(self.started(start_render), [version.pk])

    def test_a_render_that_doesnt_fit_holds_back_the_ones_behind_it(self, start_render):
        self.running()
        big = self.waiting("Big", 20, pose_model="rtmpose", cameras=4)
        self.waiting("Small", 10)

        with self.free_memory(self.MEDIAPIPE_2_CAMERAS + 0.1 * GB):
            start_next_renders()

        start_render.assert_not_called()
        big.refresh_from_db()
        self.assertTrue(big.waiting_for_slot)

    def test_the_hard_cap_holds_whatever_the_memory(self, start_render):
        self.running()
        self.running()
        self.waiting("Next", 10)

        with mock.patch.object(rendering, "MAX_RENDERS_RUNNING", 2), self.free_memory(1000 * GB):
            start_next_renders()

        start_render.assert_not_called()


# Downloads from the website: one export address per version with a format choice,
# and the version facts the Export tab shows.
BVH = "HIERARCHY\nROOT Hip\n{\n}\nMOTION\nFrames: 2\nFrame Time: 0.03333333\n0 0 0 0 0 0\n1 1 1 1 1 1\n"


def out3d():
    """Two frames of the pipeline's out3d.json: every joint named, NOSE missing in frame 1."""
    frames = []
    for f, t in enumerate((0.0, 0.0333)):
        marks = {name: {"x": 0.1 * i, "y": 1.0 + f, "z": -0.25} for i, name in enumerate(MEDIAPIPE_JOINTS)}
        if f == 1:
            marks["NOSE"] = None
        frames.append({"t": t, "landmarks": marks})
    return frames


class ExportTests(TestCase):
    def setUp(self):
        User = get_user_model()
        self.user = User.objects.create_user(email="owner@example.com", password="pw-123456")
        self.other = User.objects.create_user(email="other@example.com", password="pw-123456")
        self.motion = Motion.objects.create(owner=self.user, name="Walk")
        MotionVersion.objects.create(motion=self.motion, number=1, status=MotionVersion.Status.FAILED,
                                     error="Calibration failed")
        self.done = MotionVersion.objects.create(
            motion=self.motion, number=2, status=MotionVersion.Status.DONE, out3d=out3d(), bvh=BVH,
            fps=30.0, frame_count=2, duration_s=0.0333)
        MotionVersion.objects.create(motion=self.motion, number=3, status=MotionVersion.Status.RUNNING)
        self.client.force_login(self.user)

    def url(self, number, file_format):
        return f"/api/v1/motions/{self.motion.uuid}/versions/{number}/export/{file_format}/"

    def test_each_format_downloads_under_the_motion_and_version_name(self):
        # checks 9 and 10
        for file_format in ("bvh", "json", "csv"):
            response = self.client.get(self.url(2, file_format))
            self.assertEqual(response.status_code, 200, file_format)
            self.assertEqual(response["Content-Disposition"], f'attachment; filename="walk-v2.{file_format}"')

        bvh = self.client.get(self.url(2, "bvh"))
        self.assertEqual(bvh.content.decode(), BVH)                     # exactly what the viewer plays

        data = json.loads(self.client.get(self.url(2, "json")).content)
        self.assertEqual(data, out3d())                                  # the joints the pipeline wrote

        response = self.client.get(self.url(2, "csv"))
        self.assertTrue(response["Content-Type"].startswith("text/csv"))
        rows = list(csv.reader(io.StringIO(response.content.decode())))
        header = ["t"] + [f"{name}_{axis}" for name in MEDIAPIPE_JOINTS for axis in "xyz"]
        self.assertEqual(rows[0], header)
        self.assertEqual(len(rows), 3)                                   # header + one row per frame
        self.assertEqual(rows[1][:4], ["0.0", "0.0", "1.0", "-0.25"])
        self.assertEqual(rows[2][:4], ["0.0333", "", "", ""])          # NOSE missing: empty cells
        self.assertEqual(float(rows[2][header.index("LEFT_EYE_INNER_x")]), 0.1)

    def test_downloads_list_the_joints_in_the_pipeline_order_on_the_production_database(self):
        # PostgreSQL, the production database, keeps a JSONField as jsonb, which reorders object
        # keys (shorter names first, then by bytes). Store the joints the way it hands them back:
        # the CSV columns and the JSON keys must still come out in the pipeline's order
        jsonb_order = [
            {"t": f["t"], "landmarks": dict(sorted(f["landmarks"].items(), key=lambda kv: (len(kv[0]), kv[0])))}
            for f in out3d()
        ]
        self.assertNotEqual(list(jsonb_order[0]["landmarks"]), MEDIAPIPE_JOINTS)
        self.done.out3d = jsonb_order
        self.done.save()

        rows = list(csv.reader(io.StringIO(self.client.get(self.url(2, "csv")).content.decode())))
        self.assertEqual(rows[0], ["t"] + [f"{name}_{axis}" for name in MEDIAPIPE_JOINTS for axis in "xyz"])
        self.assertEqual(rows[2][:4], ["0.0333", "", "", ""])          # NOSE, missing in frame 1
        shoulder = rows[0].index("LEFT_SHOULDER_x")
        self.assertEqual(float(rows[1][shoulder]), 0.1 * MEDIAPIPE_JOINTS.index("LEFT_SHOULDER"))

        data = json.loads(self.client.get(self.url(2, "json")).content)
        self.assertEqual([list(f["landmarks"]) for f in data], [MEDIAPIPE_JOINTS] * 2)
        self.assertEqual(data, out3d())                                  # same values, the pipeline's order

    def test_problem_states_answer_with_a_reason(self):
        # check 12
        failed = self.client.get(self.url(1, "bvh"))
        self.assertEqual(failed.status_code, 404)
        self.assertIn("failed", failed.json()["detail"])
        running = self.client.get(self.url(3, "csv"))
        self.assertEqual(running.status_code, 404)
        self.assertIn("still processing", running.json()["detail"])
        self.assertEqual(self.client.get(self.url(9, "bvh")).status_code, 404)

        unknown = self.client.get(self.url(2, "fbx"))
        self.assertEqual(unknown.status_code, 400)
        self.assertIn("bvh, json or csv", unknown.json()["detail"])

        self.client.force_login(self.other)                              # someone else's motion
        self.assertEqual(self.client.get(self.url(2, "bvh")).status_code, 404)
        self.client.logout()                                             # signed out
        self.assertIn(self.client.get(self.url(2, "bvh")).status_code, (401, 403))

    def test_the_file_name_header_is_readable_from_the_website(self):
        # the React app runs on another origin (settings.CORS_ALLOWED_ORIGINS), so the browser
        # hides Content-Disposition from it unless the server exposes it
        response = self.client.get(self.url(2, "csv"), HTTP_ORIGIN="http://localhost:5173")
        self.assertIn("content-disposition", response["Access-Control-Expose-Headers"].lower())

    def test_a_motion_without_a_name_still_gets_a_file_name(self):
        self.motion.name = "  !!  "
        self.motion.save()
        response = self.client.get(self.url(2, "json"))
        self.assertEqual(response["Content-Disposition"], 'attachment; filename="motion-v2.json"')

    def test_versions_list_their_frame_rate_and_duration(self):
        # check 11: the Export tab shows the real numbers instead of a fixed "60 fps"
        versions = self.client.get(f"/api/v1/motions/{self.motion.uuid}/").json()["versions"]
        done = next(v for v in versions if v["number"] == 2)
        self.assertEqual((done["fps"], done["frame_count"], done["duration_s"]), (30.0, 2, 0.0333))
        running = next(v for v in versions if v["number"] == 3)
        self.assertEqual((running["fps"], running["frame_count"], running["duration_s"]), (None, None, None))
