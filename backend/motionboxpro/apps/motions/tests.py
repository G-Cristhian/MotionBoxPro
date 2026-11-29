from django.core.files.base import ContentFile
from motionboxpro.apps.motions.models import Motion, MotionRecording
from motionboxpro.apps.motions.serializers import MotionSerializer, StartRenderingSerializer
from motionboxpro.apps.recordings.models import Performer, Recording
import csv
import errno
import io
import json
import os
import re
import shutil
import sys
import tempfile
import types
from datetime import timedelta
from pathlib import Path
from unittest import mock

from django.contrib.auth import get_user_model
from django.db import OperationalError, connection
from django.test import TestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from mocap_pipeline.joints import MEDIAPIPE_JOINTS
from motionboxpro.apps.recordings.models import Recording

from .models import Motion, MotionRecording, MotionVersion
from . import rendering
from .rendering import (
    ERROR_LIMIT,
    SETUP_REASON_LIMIT,
    GB,
    LINE_LIMIT,
    LOG_TAIL_WINDOW,
    MAX_RENDERS_RUNNING,
    MEMORY_HEADROOM,
    STALE_AFTER_SECONDS,
    _after_render_exit,
    _finish,
    _watch_render,
    fail_stale_renders,
    mark_failed_if_active,
    render_memory,
    render_version,
    start_next_renders,
)
from .serializers import MAX_RENDERS_PER_USER

# the real heartbeat, before RenderFailureTestCase switches it off for its renders
REAL_BEAT = rendering._beat

BUSY_MESSAGE = "A render of this motion is still running. Wait until it has finished."
CAP_MESSAGE = f"You already have {MAX_RENDERS_PER_USER} renders running or waiting. Wait until one has finished."
STALE_MESSAGE = (
    "The server lost track of the render, for example because it restarted or the machine slept.\n"
    "The render stopped unexpectedly (no sign of life for over a minute)."
)


def make_motion(owner, name="Motion", cameras=2):
    """A motion with its cameras and a height, so only the busy check can stop a render."""
    motion = Motion.objects.create(owner=owner, name=name, performer_height=1.8)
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

        _after_render_exit(version.pk, -6)

        self.assert_status(
            version, MotionVersion.Status.FAILED, "The render process stopped unexpectedly (killed by signal 6, SIGABRT)."
        )

    def test_a_kill_by_the_system_says_memory_first(self):
        # SIGKILL is how the system stops a process that runs out of memory
        version = make_version(self.motion, MotionVersion.Status.RUNNING)

        _after_render_exit(version.pk, -9)

        self.assert_status(
            version,
            MotionVersion.Status.FAILED,
            "The server stopped the render, most often because it ran out of memory.\n"
            "The render process stopped unexpectedly (killed by signal 9, SIGKILL).",
        )

    def test_a_stop_by_the_server_says_so_first(self):
        version = make_version(self.motion, MotionVersion.Status.RUNNING)

        _after_render_exit(version.pk, -15)

        self.assert_status(
            version,
            MotionVersion.Status.FAILED,
            "The render was stopped on the server (for example by a restart) before it finished.\n"
            "The render process stopped unexpectedly (killed by signal 15, SIGTERM).",
        )

    def test_an_unknown_signal_number_is_still_named_by_number(self):
        version = make_version(self.motion, MotionVersion.Status.RUNNING)

        _after_render_exit(version.pk, -200)

        self.assert_status(
            version, MotionVersion.Status.FAILED, "The render process stopped unexpectedly (killed by signal 200)."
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


# ---- what a web user sees when a render fails -------------------------------------------------------------


def write_outputs(out_path, metrics=None):
    folder = os.path.dirname(out_path)
    frames = [{"t": 0.0, "joints": {}}, {"t": 0.5, "joints": {}}]
    with open(out_path, "w") as f:
        json.dump(frames, f)
    with open(os.path.join(folder, "out3d.bvh"), "w") as f:
        f.write("HIERARCHY\n")
    with open(os.path.join(folder, "calibration.json"), "w") as f:
        json.dump({"cameras": []}, f)
    if metrics is not None:
        with open(os.path.join(folder, "out3d.metrics.json"), "w") as f:
            json.dump(metrics, f)


class RenderFailureTestCase(TestCase):
    """
    The real render_version, run in the test's own process with the pipeline's run() replaced by stand-ins
    that succeed or fail in each way; each test reads the saved row and the motion API back, which is what a
    web user sees. Two parts of the render process are switched off here: the heartbeat thread (it opens its
    own database connection, which would not see the test's transaction) and the fresh connection before the
    last save (closing the connection inside a test's transaction would break it).
    """

    def setUp(self):
        # a space in the server's folder, as on a Mac or Windows server
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        self.media = root / "server folder" / "media"
        self.media.mkdir(parents=True)
        for patcher in (
            override_settings(MEDIA_ROOT=str(self.media)),
            mock.patch.object(rendering, "_fresh_connection", lambda: None),
        ):
            patcher.enable() if hasattr(patcher, "enable") else patcher.start()
            self.addCleanup(patcher.disable if hasattr(patcher, "disable") else patcher.stop)
        self.beats = []
        beat = mock.patch.object(rendering, "_beat", lambda pk, stop: self.beats.append((pk, stop)))
        beat.start()
        self.addCleanup(beat.stop)
        # plenty of memory, so a render waiting in line is handed a slot by memory alone (RenderQueueTests)
        memory = mock.patch.object(rendering, "available_memory", return_value=1000 * GB)
        memory.start()
        self.addCleanup(memory.stop)
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="unused")
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def make_take(self, names=("Front", "Side wall")):
        motion = Motion.objects.create(owner=self.user, name="Warm-up", performer_height=1.75)
        for slot, name in enumerate(names):
            recording = Recording.objects.create(owner=self.user, name=name, performer_height=1.75)
            recording.video.name = f"recording/{recording.uuid}/cam{slot}.mp4"
            recording.save()
            MotionRecording.objects.create(motion=motion, recording=recording, camera_slot=slot)
        return motion

    def use_pipeline(self, run):
        module = types.ModuleType("mocap_pipeline.run_pipeline")
        module.run = run
        patcher = mock.patch.dict(sys.modules, {"mocap_pipeline.run_pipeline": module})
        patcher.start()
        self.addCleanup(patcher.stop)

    def render(self, run, names=("Front", "Side wall")):
        """Renders a new version of a new motion with `run` as the pipeline; returns the motion and saved version."""
        self.use_pipeline(run)
        motion = self.make_take(names)
        version = MotionVersion.objects.create(motion=motion, number=1, height_m=1.75)
        render_version(version.pk)
        version.refresh_from_db()
        return motion, version

    def api_versions(self, motion):
        response = self.client.get(reverse("motion_detail", kwargs={"uuid": motion.uuid}))
        self.assertEqual(response.status_code, 200)
        return response.json()["versions"], json.dumps(response.json())


class RenderFailureTests(RenderFailureTestCase):
    def test_a_render_that_works_keeps_its_outputs_and_metrics(self):
        def run(video_paths, out_path, **kw):
            print("Detecting joints")
            write_outputs(out_path, metrics={"run": {"status": "ok"}})

        motion, version = self.render(run)
        self.assertEqual(version.status, MotionVersion.Status.DONE)
        self.assertEqual((version.frame_count, version.bvh), (2, "HIERARCHY\n"))
        # the pipeline's metrics as written, plus the notes on the quality and 2D points files (this fake run
        # writes neither)
        self.assertEqual(version.metrics, {
            "run": {"status": "ok"},
            "quality": {"stored": False, "stored_reason": "the pipeline did not write a quality file"},
            "points2d": {"stored": False,
                         "stored_reason": "the camera points could not be read from the render's files"},
        })
        seen = self.api_versions(motion)[0][-1]
        self.assertEqual((seen["error"], seen["log_tail"]), ("", []))
        # the heartbeat ran for the render, and was told to stop when it ended
        self.assertEqual(len(self.beats), 1)
        self.assertTrue(self.beats[0][1].is_set())

    def test_out_of_memory_says_so_first_and_keeps_the_name(self):
        def run(video_paths, out_path, **kw):
            print(f"Detecting joints in {video_paths[0]}")
            write_outputs(out_path, metrics={"run": {"status": "failed"}})
            raise MemoryError()

        motion, version = self.render(run)
        self.assertEqual(version.status, MotionVersion.Status.FAILED)
        self.assertEqual(version.error, "The server ran out of memory during the render.\nMemoryError")
        self.assertEqual(version.metrics, {"run": {"status": "failed"}})  # kept on a failure too (#99)
        self.assertIn("Traceback (most recent call last):", version.log)  # the full story stays on the server
        versions, whole = self.api_versions(motion)
        self.assertEqual(versions[-1]["error"], version.error)
        self.assertEqual(versions[-1]["log_tail"], ['Detecting joints in "Front" (Cam 1)', "MemoryError"])
        self.assertNotIn(str(self.media), whole)
        self.assertNotIn("Traceback", whole)

    def test_a_pipeline_stop_names_the_camera_and_ends_the_details(self):
        def run(video_paths, out_path, **kw):
            raise SystemExit(f"Could not find a clap in {video_paths[1]}.")

        motion, version = self.render(run)
        expected = 'The pipeline stopped: Could not find a clap in "Side wall" (Cam 2).'
        self.assertEqual(version.error, expected)
        versions, whole = self.api_versions(motion)
        self.assertEqual(versions[-1]["error"], expected)
        self.assertEqual(versions[-1]["log_tail"][-1], expected)  # the reason is in "Details" too
        self.assertNotIn(str(self.media), whole)

    def test_an_unnamed_recording_is_called_as_the_page_calls_it(self):
        def run(video_paths, out_path, **kw):
            raise SystemExit(f"{video_paths[0]} has no audio track.")

        _, version = self.render(run, names=("", "Side wall"))
        self.assertEqual(version.error, 'The pipeline stopped: "Untitled recording" (Cam 1) has no audio track.')

    def test_a_traceback_after_an_unfinished_line_stays_on_the_server(self):
        def run(video_paths, out_path, **kw):
            print("Detecting", end="")  # no newline before the traceback
            raise KeyError("Head")

        motion, version = self.render(run)
        self.assertEqual(version.error, "KeyError: 'Head'")
        self.assertEqual(self.api_versions(motion)[0][-1]["log_tail"], ["Detecting", "KeyError: 'Head'"])

    def test_an_interrupt_is_saved_then_still_ends_the_process(self):
        def run(video_paths, out_path, **kw):
            raise KeyboardInterrupt()

        self.use_pipeline(run)
        version = MotionVersion.objects.create(motion=self.make_take(), number=1, height_m=1.75)
        with self.assertRaises(KeyboardInterrupt):
            render_version(version.pk)
        version.refresh_from_db()
        self.assertEqual(version.status, MotionVersion.Status.FAILED)
        self.assertEqual(
            version.error,
            "The render was stopped on the server (for example by a restart) before it finished.\nKeyboardInterrupt",
        )
        self.assertTrue(self.beats[0][1].is_set())  # the heartbeat is stopped on the way out too

    def test_a_full_disk_says_so_and_names_the_file_alone(self):
        def run(video_paths, out_path, **kw):
            raise OSError(errno.ENOSPC, "No space left on device", out_path)

        _, version = self.render(run)
        self.assertEqual(
            version.error,
            "The server ran out of disk space during the render.\n"
            "OSError: [Errno 28] No space left on device: 'out3d.json'",
        )

    def test_an_error_whose_text_cannot_be_read_is_still_saved(self):
        class Broken(Exception):
            def __str__(self):
                raise RuntimeError("no text")

        def run(video_paths, out_path, **kw):
            raise Broken()

        _, version = self.render(run)
        self.assertEqual(version.status, MotionVersion.Status.FAILED)
        self.assertEqual(version.error, "Broken (its message could not be read)")

    def test_nul_characters_do_not_reach_the_database(self):
        # Postgres refuses them, which would lose the whole save
        def run(video_paths, out_path, **kw):
            print("odd\x00output")
            raise SystemExit("bad\x00 input")

        _, version = self.render(run)
        self.assertEqual(version.status, MotionVersion.Status.FAILED)
        self.assertNotIn("\x00", version.error + version.log)
        self.assertEqual(version.error, "The pipeline stopped: bad input")

    def test_when_the_full_save_fails_the_status_and_reason_are_still_saved(self):
        # a long render's idle database connection dropped, for example: the row must not stay "Rendering…"
        real_save = MotionVersion.save

        def save(self, *args, **kwargs):
            if "update_fields" not in kwargs and not kwargs.get("force_insert"):  # the row's own saves, not its creation
                raise OperationalError("server closed the connection unexpectedly")
            return real_save(self, *args, **kwargs)

        def run(video_paths, out_path, **kw):
            write_outputs(out_path)

        with mock.patch.object(MotionVersion, "save", save), self.assertLogs(rendering.logger, "ERROR"):
            _, version = self.render(run)
        self.assertEqual(version.status, MotionVersion.Status.FAILED)
        self.assertEqual(version.error, "OperationalError: server closed the connection unexpectedly")
        self.assertIsNotNone(version.finished_at)

    def test_a_failure_before_the_pipeline_starts_is_saved_and_no_heartbeat_starts(self):
        # the RUNNING save is inside the protection: a failure there is the reason, not "exit code 1" later
        real_save = MotionVersion.save

        def save(self, *args, **kwargs):
            if kwargs.get("update_fields"):
                raise OperationalError("database is locked")
            return real_save(self, *args, **kwargs)

        def run(video_paths, out_path, **kw):  # pragma: no cover - never reached
            raise AssertionError("the pipeline must not run")

        with mock.patch.object(MotionVersion, "save", save):
            _, version = self.render(run)
        self.assertEqual(version.status, MotionVersion.Status.FAILED)
        self.assertEqual(version.error, "OperationalError: database is locked")
        self.assertEqual(self.beats, [])


class RenderStartFailureTests(RenderFailureTestCase):
    """A render process that cannot start is saved failed at once, which gives its slot back."""

    def start(self, motion):
        url = reverse("motion_version_start", kwargs={"motion_uuid": motion.uuid})
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.post(url, {"pose_model": "mediapipe"}, format="json")

    def test_a_render_that_cannot_start_fails_with_the_reason_and_frees_its_slot(self):
        class End:
            closed = False

            def close(self):
                self.closed = True

        ends = []

        class NoProcess:
            def Pipe(self, duplex=True):
                ends.extend([End(), End()])
                return ends[-2], ends[-1]

            def Process(self, *args, **kwargs):
                return self

            def start(self):
                raise OSError(errno.EAGAIN, "Resource temporarily unavailable")

        motion = self.make_take()
        with mock.patch.object(rendering.multiprocessing, "get_context", lambda method: NoProcess()):
            self.assertEqual(self.start(motion).status_code, 202)
            first = self.api_versions(motion)[0][-1]
            self.assertEqual(first["status"], "failed")
            self.assertEqual(
                first["error"],
                "The server could not start the render.\n"
                f"BlockingIOError: [Errno {errno.EAGAIN}] Resource temporarily unavailable",
            )
            self.assertIsNone(first["queue_position"])
            # nothing is left queued or holding a slot, so the next render is not refused as still running
            self.assertEqual(self.start(motion).status_code, 202)
        self.assertEqual(motion.versions.count(), 2)
        self.assertFalse(motion.versions.filter(status__in=[MotionVersion.Status.QUEUED, MotionVersion.Status.RUNNING]).exists())
        # the pipe to the render process is not left open
        self.assertTrue(ends and all(end.closed for end in ends))


class RenderApiTests(RenderFailureTestCase):
    def test_the_api_cleans_old_rows_and_caps_long_text(self):
        motion = self.make_take()
        video = motion.motion_recordings.get(camera_slot=0).recording.video.path
        traceback_body = '  File "/srv/app/backend/x.py", line 1, in run\n' * (LOG_TAIL_WINDOW // 40)
        MotionVersion.objects.create(
            motion=motion,
            number=1,
            status=MotionVersion.Status.FAILED,
            # saved before paths were removed, and very long
            error=f"Could not open {video}. " + "x" * (ERROR_LIMIT * 2),
            # a traceback that starts before the end of the log the API reads, then one very long line
            log="Traceback (most recent call last):\n" + traceback_body + "KeyError: 'x'\n" + "y" * (LINE_LIMIT * 3),
        )
        versions, whole = self.api_versions(motion)
        seen = versions[-1]
        self.assertTrue(seen["error"].startswith('Could not open "Front" (Cam 1). xxx'))
        self.assertTrue(seen["error"].endswith("(cut short; the full text is in the server's log)"))
        self.assertLess(len(seen["error"]), ERROR_LIMIT + 80)
        self.assertEqual(seen["log_tail"][0], "KeyError: 'x'")  # no "File ..." line from the cut-off traceback
        self.assertEqual(seen["log_tail"][1], "y" * LINE_LIMIT + " … (line cut short)")
        self.assertNotIn(str(self.media), whole)

    def test_the_api_does_not_read_the_large_outputs(self):
        motion = self.make_take()
        MotionVersion.objects.create(motion=motion, number=1, status=MotionVersion.Status.DONE, out3d=[{"t": 0}], bvh="B")
        with CaptureQueriesContext(connection) as queries:
            self.api_versions(motion)
        versions_query = [q["sql"] for q in queries if '"log_end"' in q["sql"]]
        self.assertEqual(len(versions_query), 1)
        self.assertNotIn('"out3d"', versions_query[0])
        self.assertNotIn('"bvh"', versions_query[0])

    def test_a_failed_version_and_one_waiting_in_line_each_get_their_own_fields(self):
        motion = self.make_take()
        MotionVersion.objects.create(
            motion=motion, number=1, status=MotionVersion.Status.FAILED, error="KeyError: 'x'", log="Detecting\nKeyError: 'x'\n"
        )
        MotionVersion.objects.create(
            motion=motion, number=2, status=MotionVersion.Status.QUEUED, waiting_for_slot=True, log="not shown"
        )
        # every slot taken, so the waiting version stays in line when the detail view runs the line
        with mock.patch.object(rendering, "MAX_RENDERS_RUNNING", 0):
            failed, waiting = self.api_versions(motion)[0]
        self.assertEqual((failed["log_tail"], failed["queue_position"]), (["Detecting", "KeyError: 'x'"], None))
        self.assertEqual((waiting["log_tail"], waiting["queue_position"]), ([], 1))


class RenderFixTwoTests(RenderFailureTestCase):
    """Render fix commit 2, from the scan of 010a415: each fix, as a web user would meet it."""

    def test_running_out_of_memory_during_detection_says_so_first_and_does_not_blame_the_setup(self):
        def run(video_paths, out_path, **kw):
            print("Detecting joints in cam0.mp4")
            raise SystemExit(
                "Detection failed for cam0.mp4: MemoryError: \n"
                "Detection failed for cam1.mp4: MemoryError: \n"
                "Detection failed for 2 of 2 video(s): cam0.mp4, cam1.mp4. The computer ran out of memory while "
                "detecting, so neither the setup nor the videos are the cause: ..."
            )

        motion, version = self.render(run)
        seen = self.api_versions(motion)[0][-1]
        self.assertEqual(seen["error"].split("\n")[0], "The server ran out of memory during the render.")
        self.assertNotIn("the cause is the setup", seen["error"])

    def test_a_start_failure_naming_a_server_path_shows_no_server_folder(self):
        class Failing:
            def Pipe(self, duplex=True):
                return mock.Mock(), mock.Mock()

            def Process(self, *args, **kwargs):
                return self

            def start(self):
                raise OSError(errno.ENOMEM, "Cannot allocate memory", r"C:\Users\John Smith\AppData\Local\python.exe")

        motion = self.make_take()
        version = MotionVersion.objects.create(motion=motion, number=1, height_m=1.75)
        with mock.patch.object(rendering.multiprocessing, "get_context", lambda method: Failing()):
            self.assertFalse(rendering.start_render(version.pk))
        seen, whole = self.api_versions(motion)
        self.assertIn("python.exe", seen[-1]["error"])
        self.assertNotIn("John", whole)
        self.assertNotIn("AppData", whole)

    def test_a_render_that_works_keeps_its_log(self):
        def run(video_paths, out_path, **kw):
            print("Detecting joints in cam0.mp4")
            write_outputs(out_path)

        _, version = self.render(run)
        self.assertEqual(version.status, MotionVersion.Status.DONE)
        self.assertIn("Detecting joints in cam0.mp4", version.log)

    def test_the_api_reads_none_of_the_large_columns(self):
        motion = self.make_take()
        MotionVersion.objects.create(motion=motion, number=1, status=MotionVersion.Status.DONE, out3d=[{"t": 0}], bvh="B",
                                     calibration={"c": 1}, metrics={"m": 1}, log="L")
        with CaptureQueriesContext(connection) as queries:
            self.api_versions(motion)
        versions_query = [q["sql"] for q in queries if '"log_end"' in q["sql"]]
        self.assertEqual(len(versions_query), 1)
        for column in ('"out3d"', '"bvh"', '"calibration"', '"metrics"'):
            self.assertNotIn(column, versions_query[0])
        # the log only through the end the tail needs, never as a whole column
        outside_the_end = re.sub(r'(SUBSTR|RIGHT)\("motions_motionversion"\."log"', "", versions_query[0])
        self.assertNotIn('"log"', outside_the_end)

    def test_the_motion_list_reads_no_logs_and_the_motion_page_does(self):
        motion = self.make_take()
        MotionVersion.objects.create(motion=motion, number=1, status=MotionVersion.Status.FAILED, error="KeyError: 'x'",
                                     log="Detecting\nKeyError: 'x'\n")
        with CaptureQueriesContext(connection) as queries:
            listed = self.client.get(reverse("motion_list")).json()
        # the versions query (Motion.status, models.py, reads its own row: not this change's)
        versions_query = [q["sql"] for q in queries if '"motions_motionversion"."number" ASC' in q["sql"]]
        self.assertEqual(len(versions_query), 1)
        self.assertNotIn("log_end", versions_query[0])
        self.assertNotIn('"log"', versions_query[0])
        listed = listed["results"] if isinstance(listed, dict) else listed
        self.assertEqual(listed[0]["versions"][0]["log_tail"], [])
        self.assertEqual(listed[0]["versions"][0]["error"], "KeyError: 'x'")
        self.assertEqual(self.api_versions(motion)[0][0]["log_tail"], ["Detecting", "KeyError: 'x'"])

    def test_a_render_that_cannot_start_hands_its_slot_to_the_next_in_line_at_once(self):
        first = MotionVersion.objects.create(motion=self.make_take(), number=1, height_m=1.75, waiting_for_slot=True)
        second = MotionVersion.objects.create(motion=self.make_take(), number=1, height_m=1.75, waiting_for_slot=True)
        tried = []

        def start(pk):
            tried.append(pk)
            if pk == first.pk:
                rendering._save_failure(pk, None, "The server could not start the render.", fresh=False)
                return False
            return True

        with mock.patch.object(rendering, "MAX_RENDERS_RUNNING", 1), mock.patch.object(rendering, "start_render", start):
            start_next_renders()
        self.assertEqual(tried, [first.pk, second.pk])
        second.refresh_from_db()
        self.assertFalse(second.waiting_for_slot)

    def test_starts_that_keep_failing_end_the_line_instead_of_looping(self):
        versions = [MotionVersion.objects.create(motion=self.make_take(), number=1, height_m=1.75, waiting_for_slot=True)
                    for _ in range(3)]

        def start(pk):
            rendering._save_failure(pk, None, "The server could not start the render.", fresh=False)
            return False

        with mock.patch.object(rendering, "MAX_RENDERS_RUNNING", 1), mock.patch.object(rendering, "start_render", start):
            start_next_renders()
        self.assertEqual(
            [MotionVersion.objects.get(pk=v.pk).status for v in versions], [MotionVersion.Status.FAILED] * 3
        )

    def test_a_render_process_that_cannot_set_django_up_has_its_reason_saved(self):
        import multiprocessing

        motion = self.make_take()
        version = MotionVersion.objects.create(motion=motion, number=1, height_m=1.75, status=MotionVersion.Status.RUNNING)
        reader, writer = multiprocessing.Pipe(duplex=False)
        problem = ImportError("No module named 'motionboxpro.settings_local'")
        with mock.patch("django.setup", side_effect=problem), self.assertRaises(ImportError), self.assertLogs(rendering.logger):
            render_version(version.pk, writer)
        _after_render_exit(version.pk, 1, rendering._reported_reason(reader))
        version.refresh_from_db()
        self.assertEqual(
            version.error,
            "The render process could not load the server's settings or code.\n"
            "ImportError: No module named 'motionboxpro.settings_local'\n"
            "The render process stopped unexpectedly (exit code 1).",
        )

    def test_a_start_failure_with_an_unquoted_server_path_shows_no_server_folder(self):
        # the path in the error's own words, not as a quoted file name: the unquoted rules must cut it
        class Failing:
            def Pipe(self, duplex=True):
                return mock.Mock(), mock.Mock()

            def Process(self, *args, **kwargs):
                return self

            def start(self):
                raise RuntimeError(r"could not run C:\Users\John Smith\AppData\Local\python.exe, access denied")

        motion = self.make_take()
        version = MotionVersion.objects.create(motion=motion, number=1, height_m=1.75)
        with mock.patch.object(rendering.multiprocessing, "get_context", lambda method: Failing()):
            self.assertFalse(rendering.start_render(version.pk))
        seen, whole = self.api_versions(motion)
        self.assertEqual(
            seen[-1]["error"], "The server could not start the render.\nRuntimeError: could not run python.exe, access denied"
        )
        self.assertNotIn("John", whole)
        self.assertNotIn("AppData", whole)

    def test_a_started_render_gets_the_pipes_writing_end_and_the_watcher_its_reading_end(self):
        # the render process sends a setup failure's reason through the pipe; the web server's own copy of the
        # writing end is closed, or the watcher would never see the pipe end when the process exits
        reader, writer = mock.Mock(name="reader"), mock.Mock(name="writer")
        made = {}

        class Started:
            def Pipe(self, duplex=True):
                made["duplex"] = duplex
                return reader, writer

            def Process(self, target=None, args=(), name=None):
                made["process"] = (target, args)
                return self

            def start(self):
                made["started"] = True

        version = MotionVersion.objects.create(motion=self.make_take(), number=1, height_m=1.75)
        with mock.patch.object(rendering.multiprocessing, "get_context", lambda method: Started()), \
                mock.patch.object(rendering.threading, "Thread") as thread:
            self.assertTrue(rendering.start_render(version.pk))
        self.assertIs(made["duplex"], False)
        self.assertEqual(made["process"], (render_version, (version.pk, writer)))
        self.assertTrue(made["started"])
        writer.close.assert_called_once_with()
        reader.close.assert_not_called()
        self.assertEqual(thread.call_args.kwargs["args"][2], reader)
        thread.return_value.start.assert_called_once_with()

    def test_a_huge_setup_reason_is_cut_short_before_it_is_sent(self):
        # the watcher reads the pipe only after the process exits: a reason longer than the pipe holds would
        # keep send() waiting for ever
        sent = []

        class Report:
            def send(self, value):
                sent.append(value)

            def close(self):
                pass

        version = MotionVersion.objects.create(motion=self.make_take(), number=1, height_m=1.75,
                                               status=MotionVersion.Status.RUNNING)
        problem = ImportError("No module named " + "x" * 200_000)
        with mock.patch("django.setup", side_effect=problem), self.assertRaises(ImportError), \
                self.assertLogs(rendering.logger):
            render_version(version.pk, Report())
        self.assertEqual(len(sent), 1)
        self.assertLessEqual(len(sent[0]), SETUP_REASON_LIMIT + 80)
        self.assertTrue(sent[0].startswith("The render process could not load the server's settings or code.\n"))
        self.assertIn("cut short", sent[0])
        # the watcher's exit line under it still fits, so the web user sees how the process ended
        _after_render_exit(version.pk, 1, sent[0])
        seen = self.api_versions(version.motion)[0][-1]
        self.assertLessEqual(len(seen["error"]), ERROR_LIMIT)
        self.assertTrue(seen["error"].endswith("The render process stopped unexpectedly (exit code 1)."), seen["error"][-120:])

    def test_the_longest_exit_line_still_fits_under_a_capped_setup_reason(self):
        # a stop on the server (SIGTERM) adds two lines under the reason, the longest the watcher writes
        import signal as signals

        version = MotionVersion.objects.create(motion=self.make_take(), number=1, height_m=1.75,
                                               status=MotionVersion.Status.RUNNING)
        reason = rendering.cap("The render process could not load the server's settings or code.\nImportError: " + "x" * 5000,
                     SETUP_REASON_LIMIT)
        for number in (signals.SIGTERM, signals.SIGKILL):
            version.status = MotionVersion.Status.RUNNING
            version.save()
            _after_render_exit(version.pk, -number, reason)
            seen = self.api_versions(version.motion)[0][-1]
            self.assertLessEqual(len(seen["error"]), ERROR_LIMIT)
            self.assertTrue(seen["error"].endswith(rendering.exit_message(-number).split("\n")[-1]), seen["error"][-160:])

    def test_a_started_render_is_handed_the_writing_end_before_the_web_servers_copy_is_closed(self):
        # closing the writer before the process has started would leave the render process nothing to send on
        events = []
        reader, writer = mock.Mock(name="reader"), mock.Mock(name="writer")
        writer.close.side_effect = lambda: events.append("writer closed")

        class Started:
            def Pipe(self, duplex=True):
                return reader, writer

            def Process(self, target=None, args=(), name=None):
                return self

            def start(self):
                events.append("started")

        version = MotionVersion.objects.create(motion=self.make_take(), number=1, height_m=1.75)
        with mock.patch.object(rendering.multiprocessing, "get_context", lambda method: Started()), \
                mock.patch.object(rendering.threading, "Thread"):
            self.assertTrue(rendering.start_render(version.pk))
        self.assertEqual(events, ["started", "writer closed"])

    def test_a_render_process_that_sent_nothing_gets_the_exit_line_alone(self):
        import multiprocessing

        reader, writer = multiprocessing.Pipe(duplex=False)
        writer.close()
        self.assertIsNone(rendering._reported_reason(reader))
        self.assertIsNone(rendering._reported_reason(None))

    def test_the_heartbeat_reconnects_after_a_failed_beat(self):
        import threading

        version = MotionVersion.objects.create(motion=self.make_take(), number=1, height_m=1.75, status=MotionVersion.Status.RUNNING)
        stop = threading.Event()
        calls, closed = [], []
        real_filter = MotionVersion.objects.filter

        def flaky_filter(*args, **kwargs):
            calls.append(len(closed))
            if len(calls) == 1:
                raise OperationalError("server closed the connection unexpectedly")
            if len(calls) == 2:
                stop.set()
            return real_filter(*args, **kwargs)

        with (
            mock.patch.object(rendering, "HEARTBEAT_SECONDS", 0.01),
            mock.patch.object(MotionVersion.objects, "filter", side_effect=flaky_filter),
            mock.patch.object(connection, "close", lambda: closed.append(True)),
        ):
            REAL_BEAT(version.pk, stop)
        # the second beat came after the connection was closed, so it ran on a new one
        self.assertEqual(calls, [0, 1])

    def test_the_servers_home_and_temp_folders_are_known_to_the_api_too(self):
        # with no separator after them, no pattern can tell where such a folder's name ends
        motion = self.make_take()
        MotionVersion.objects.create(
            motion=motion, number=1, status=MotionVersion.Status.FAILED,
            error=r"Could not write to D:\Temp Files, nor to C:\Users\John Smith",
            log="Detecting\nCould not write to D:\\Temp Files\n",
        )
        with (
            mock.patch.object(rendering.tempfile, "gettempdir", return_value=r"D:\Temp Files"),
            mock.patch.object(rendering.Path, "home", return_value=r"C:\Users\John Smith"),
        ):
            versions, whole = self.api_versions(motion)
        self.assertEqual(versions[0]["error"], "Could not write to the server's temporary folder, nor to ~")
        self.assertEqual(versions[0]["log_tail"][-1], "Could not write to the server's temporary folder")
        self.assertNotIn("Smith", whole)
        self.assertNotIn("Temp Files", whole)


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


@override_settings(MEDIA_ROOT=tempfile.mkdtemp())
class RenderHeightTests(TestCase):
    """
    Which height a render uses: the motion's own performer's, for every camera (Gianni, 2026-11-29: "The
    performer height is only marked for one camera and not all ... It should be a performer per motion").
    """

    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="x")
        self.motion = Motion.objects.create(owner=self.user, name="Walk")
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def add_camera(self, slot, performer=None, own_height=None):
        recording = Recording(owner=self.user, name=f"Cam {slot}", performer=performer, performer_height=own_height)
        recording.video.save(f"cam{slot}.mp4", ContentFile(b"video"), save=False)
        recording.save()
        MotionRecording.objects.create(motion=self.motion, recording=recording, camera_slot=slot)

    def start_render(self):
        return StartRenderingSerializer(data={}, context={"motion": self.motion})

    def set_performer(self, body):
        return self.client.put(reverse("motion_performer", args=[self.motion.uuid]), body, format="json")

    def test_no_height_blocks_the_render(self):
        self.add_camera(0)
        self.add_camera(1)

        serializer = self.start_render()

        self.assertFalse(serializer.is_valid())
        self.assertIn("Set the performer's height for this motion first.", str(serializer.errors))
        self.assertIsNone(MotionSerializer(self.motion).data["render_height"])

    def test_one_performer_on_the_motion_sets_the_height_for_every_camera(self):
        performer = Performer.objects.create(owner=self.user, full_name="Alex", height_m=1.8)
        self.add_camera(0)
        self.add_camera(1)

        res = self.set_performer({"performer": performer.pk})

        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data["performer"], {"id": performer.pk, "full_name": "Alex", "height_m": 1.8})
        self.assertEqual(res.data["render_height"], {"height_m": 1.8})
        self.motion.refresh_from_db()
        serializer = self.start_render()
        self.assertTrue(serializer.is_valid(), serializer.errors)
        self.assertEqual(serializer.validated_data["height_m"], 1.8)

    def test_no_performer_uses_the_motions_own_height(self):
        self.add_camera(0)
        self.add_camera(1)

        res = self.set_performer({"performer": None, "performer_height": 1.72})

        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data["render_height"], {"height_m": 1.72})
        self.motion.refresh_from_db()
        self.assertTrue(self.start_render().is_valid())

    def test_choosing_a_performer_keeps_the_motions_own_height_for_later(self):
        performer = Performer.objects.create(owner=self.user, full_name="Alex", height_m=1.6)
        self.set_performer({"performer": None, "performer_height": 1.9})

        self.set_performer({"performer": performer.pk})
        self.motion.refresh_from_db()

        self.assertEqual((self.motion.performer_height, self.motion.effective_height), (1.9, 1.6))

    def test_a_performer_without_a_height_blocks_the_render(self):
        performer = Performer.objects.create(owner=self.user, full_name="Alex", height_m=None)
        self.add_camera(0)
        self.add_camera(1)
        self.set_performer({"performer": performer.pk})
        self.motion.refresh_from_db()

        self.assertFalse(self.start_render().is_valid())

    def test_the_recordings_own_performers_no_longer_decide_the_height(self):
        # before 2026-11-29 the first camera with a height won; now only the motion's performer counts
        self.add_camera(0, own_height=1.9)
        self.add_camera(1)

        self.assertFalse(self.start_render().is_valid())

    def test_someone_elses_performer_is_refused(self):
        stranger = get_user_model().objects.create_user(email="stranger@example.com", password="x")
        theirs = Performer.objects.create(owner=stranger, full_name="Not mine", height_m=1.7)

        res = self.set_performer({"performer": theirs.pk})

        self.assertEqual(res.status_code, 400)
        self.motion.refresh_from_db()
        self.assertIsNone(self.motion.performer)

    def test_a_height_out_of_range_is_refused(self):
        res = self.set_performer({"performer": None, "performer_height": 3.2})

        self.assertEqual(res.status_code, 400)

    def test_only_the_owner_can_set_the_performer(self):
        stranger = APIClient()
        stranger.force_authenticate(get_user_model().objects.create_user(email="other@example.com", password="x"))

        res = stranger.put(reverse("motion_performer", args=[self.motion.uuid]), {"performer": None, "performer_height": 1.7}, format="json")

        self.assertEqual(res.status_code, 404)


@override_settings(MEDIA_ROOT=tempfile.mkdtemp())
class PerformerCopyTests(TestCase):
    """Migration 0007: every motion takes the performer or height its renders used until now."""

    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="x")

    def camera(self, motion, slot, performer=None, own_height=None):
        recording = Recording(owner=self.user, name=f"Cam {slot}", performer=performer, performer_height=own_height)
        recording.video.save(f"cam{slot}.mp4", ContentFile(b"video"), save=False)
        recording.save()
        MotionRecording.objects.create(motion=motion, recording=recording, camera_slot=slot)

    def copy(self):
        from .performer_copy import copy_performer_from_cameras

        return copy_performer_from_cameras(Motion, MotionRecording)

    def test_the_first_camera_with_a_height_gives_the_motion_its_performer(self):
        alex = Performer.objects.create(owner=self.user, full_name="Alex", height_m=1.6)
        motion = Motion.objects.create(owner=self.user, name="Walk")
        self.camera(motion, 0)
        self.camera(motion, 1, performer=alex)
        self.camera(motion, 2, own_height=1.9)

        self.assertEqual(self.copy(), 1)
        motion.refresh_from_db()
        self.assertEqual((motion.performer, motion.effective_height), (alex, 1.6))

    def test_a_cameras_own_height_is_copied_when_it_has_no_performer(self):
        motion = Motion.objects.create(owner=self.user, name="Walk")
        self.camera(motion, 0, own_height=1.75)

        self.copy()
        motion.refresh_from_db()

        self.assertEqual((motion.performer, motion.performer_height), (None, 1.75))

    def test_a_performer_without_a_height_is_skipped_as_renders_skipped_it(self):
        nobody = Performer.objects.create(owner=self.user, full_name="No height", height_m=None)
        motion = Motion.objects.create(owner=self.user, name="Walk")
        self.camera(motion, 0, performer=nobody, own_height=1.7)
        self.camera(motion, 1, own_height=1.8)

        self.copy()
        motion.refresh_from_db()

        self.assertEqual((motion.performer, motion.effective_height), (None, 1.8))

    def test_a_motion_that_already_has_one_is_left_alone(self):
        motion = Motion.objects.create(owner=self.user, name="Walk", performer_height=1.5)
        self.camera(motion, 0, own_height=1.9)

        self.assertEqual(self.copy(), 0)
        motion.refresh_from_db()
        self.assertEqual(motion.performer_height, 1.5)

    def test_a_motion_without_any_height_stays_empty(self):
        motion = Motion.objects.create(owner=self.user, name="Walk")
        self.camera(motion, 0)

        self.assertEqual(self.copy(), 0)
