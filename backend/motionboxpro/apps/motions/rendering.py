"""
Renders one motion version: runs the mocap pipeline (backend/mocap_pipeline) on the motion's
recordings and keeps every output in the MotionVersion row, except the per-frame quality file,
which is kept beside it in file storage (quality_files.py). The pipeline writes its files to a
folder it is given; here that folder is temporary, and it is deleted once the outputs are saved.

The render runs in its own process, so the web server stays responsive and the pipeline's
memory is given back when it finishes. The process is a fresh interpreter, which is why it
sets Django up itself. Keep this module free of heavy imports: the pipeline is imported inside
the render, not when Django loads the app.

While it runs, the render process writes a heartbeat on its version. If the process dies before
it can save a result (killed, out of memory, a native crash, the machine sleeping or rebooting),
the heartbeat stops, and fail_stale_renders marks the version failed so the motion can render again.
Most of those deaths are caught at once: a thread in the web server waits for the process to exit
and fails the version if it is still queued or running then (_after_render_exit). The heartbeat
covers what that thread can't see, e.g. the web server itself restarting.

How many renders run at once is decided by the machine's free memory, up to a hard limit of
MAX_RENDERS_RUNNING; the rest wait in line, oldest first. A render is created waiting
(waiting_for_slot), with no process, and start_next_renders gives it a slot and starts its process
once there is memory for it. Waiting renders have no heartbeat to miss, so the stale check skips them.
"""

from __future__ import annotations

import contextlib
import errno
import io
import json
import logging
import multiprocessing
import os
import re
import signal
import sys
import tempfile
import threading
import traceback
from datetime import timedelta
from pathlib import Path

logger = logging.getLogger(__name__)

# in a render process: version pk -> (LiveLog, ProgressReader, path replacements, temporary folder), for its
# heartbeat to save. A render process renders one version, so this holds at most one entry
_live: dict = {}
# in a render process: set by the heartbeat once the render is being cancelled, so the main thread, which then
# meets the stopped workers' errors, saves no result over "cancelled"; and set by the main thread when it is done
_cancelling = threading.Event()
_main_done = threading.Event()
# set by the main thread once it is saving its result: from then on a cancel is too late. _decision decides
# between the two, so exactly one of "cancelled" (heartbeat) and the render's own result is ever saved
_finishing = threading.Event()
_decision = threading.Lock()
# how long a cancelled render's main thread gets to unwind (removing its temporary folder) before its process is
# ended from the heartbeat thread; long enough for an error from the stopped workers to travel back
CANCEL_GRACE_SECONDS = 3

# how often a running render writes its heartbeat
HEARTBEAT_SECONDS = 10
# how often a running render also saves its stage, per-camera progress and log so far, so the motion page can
# follow it (desktop port SPEC done checks 3 and 6). The heartbeat thread does both, at the shorter of the two
PROGRESS_SECONDS = 2
# a queued or running render with no sign of life for this long counts as dead. Matches the
# frontend's one-minute lost-connection window
STALE_AFTER_SECONDS = 60
GB = 1024**3
# Memory one render takes, per camera, by pose model. Measured on one dev machine (12 cores, 14 GB
# RAM) with a 2-camera take of two ~82 s videos (1080p and 720p): one render, i.e. its process plus
# its detection workers, peaked at ~0.76 GB with MediaPipe (~5 min) and ~1.26 GB with RTMPose balanced
# (~25 min, CPU busy throughout), and stayed flat for the whole run, so it comes from loading the
# pipeline and models more than from video length. Split evenly per camera, which overestimates a
# 3-4 camera take (part of it is the shared main process) rather than underestimating it
RENDER_MEMORY_PER_CAMERA = {"mediapipe": 0.4 * GB, "rtmpose": 0.65 * GB}
# memory always left free for the web server, the database and everything else on the machine
MEMORY_HEADROOM = 1 * GB
# a render loads the pipeline and its models in its first seconds; until then its memory doesn't show
# in the machine's free memory yet, so it is set aside from its start for this long
RENDER_LOAD_SECONDS = 60
# The hard limit on renders running at once, whatever the free memory: the CPU's. Each render runs
# one detection worker per camera (up to 4) and RTMPose keeps them busy for minutes, so one render
# per 4 cores keeps renders from starving each other (3 on a 12-core machine). A heuristic, not measured
MAX_RENDERS_RUNNING = max(1, (os.cpu_count() or 4) // 4)

# How many of the pipeline's last printed lines a failed version shows on the web (serializers.py)
LOG_TAIL_LINES = 30
# Only the end of a log is read for those lines, so a huge log costs no more than a small one (serializers.py
# asks the database for this many characters, plus one to tell that it was cut)
LOG_TAIL_WINDOW = 256 * 1024
# Where an error and a log line the web is sent are cut; a cut one ends in a short marker that says so (cap), so
# it can run that much longer. The full text stays in the version's log on the server
ERROR_LIMIT = 2000
SETUP_REASON_LIMIT = ERROR_LIMIT - 300  # room for the exit line under a setup failure's reason
LINE_LIMIT = 500


def render_memory(pose_model: str, cameras: int) -> float:
    """The memory one render is expected to take, in bytes (RENDER_MEMORY_PER_CAMERA)."""
    return RENDER_MEMORY_PER_CAMERA[pose_model] * cameras


def available_memory() -> int:
    """The machine's memory free for new processes now, in bytes, as the operating system reports it."""
    import psutil

    return psutil.virtual_memory().available


def start_next_renders() -> None:
    """
    Starts the renders waiting in line, oldest first, while fewer than MAX_RENDERS_RUNNING run and
    the next one's render_memory fits in the free memory, after MEMORY_HEADROOM and after the memory
    of renders still loading. A render that doesn't fit holds back the ones behind it, so a big one
    isn't passed over forever; with none running, the next starts whatever the memory, so the line
    never stalls. Called when a render is asked for, when a render process exits, and when a motion is
    opened or polled, which also restarts the line after a server restart or once memory frees up.

    A render whose process could not start is saved failed, which frees its slot; the line is then run
    again, so the next render does not wait for someone to open a motion. Each pass that fails a start
    takes that render out of the line, so this ends.
    """
    while _start_next_renders_once():
        pass


def _start_next_renders_once() -> bool:
    """One pass of start_next_renders. True when a render's process could not start (its slot is free again)."""
    from django.db import transaction
    from django.db.models import Count
    from django.utils import timezone

    from motionboxpro.apps.motions.models import MotionRecording, MotionVersion

    # slots are shared by every user, so any user's dead render must give its slot back
    fail_stale_renders(MotionVersion.objects.all())

    # the usual case on every page view and poll: nobody waits, so there is nothing to hand out and
    # no lock is taken. A render that joins the line just after this check starts from its own call
    if not MotionVersion.objects.filter(status=MotionVersion.Status.QUEUED, waiting_for_slot=True).exists():
        return False

    with transaction.atomic():
        # every queued or running version is locked, so two callers at once can't both hand out the
        # same memory: the second waits for the first's choice and then counts it
        active = list(
            MotionVersion.objects.select_for_update()
            .filter(status__in=[MotionVersion.Status.QUEUED, MotionVersion.Status.RUNNING])
            .order_by("created_at", "pk")
            .values("pk", "waiting_for_slot", "started_at", "pose_model", "motion_id")
        )
        # counted apart: FOR UPDATE can't be combined with the GROUP BY a count needs
        cameras = dict(
            MotionRecording.objects.filter(motion_id__in={v["motion_id"] for v in active})
            .values("motion_id")
            .annotate(n=Count("id"))
            .values_list("motion_id", "n")
        )

        for v in active:
            v["need"] = render_memory(v["pose_model"], cameras.get(v["motion_id"], 0))
        running = [v for v in active if not v["waiting_for_slot"]]
        waiting = [v for v in active if v["waiting_for_slot"]]

        loading_since = timezone.now() - timedelta(seconds=RENDER_LOAD_SECONDS)
        loading = sum(v["need"] for v in running if v["started_at"] is None or v["started_at"] > loading_since)
        free = available_memory() - MEMORY_HEADROOM - loading

        chosen = []
        for v in waiting:
            if len(running) + len(chosen) >= MAX_RENDERS_RUNNING:
                break
            if (running or chosen) and v["need"] > free:
                break
            chosen.append(v["pk"])
            free -= v["need"]

        if chosen:
            # the sign of life starts now, not at creation: a render that waited a long time still gets
            # STALE_AFTER_SECONDS for its process to start
            MotionVersion.objects.filter(pk__in=chosen).update(waiting_for_slot=False, heartbeat_at=timezone.now())

    # only once the slots are saved: a process started earlier could find its version still waiting
    started = [start_render(pk) for pk in chosen]
    return not all(started)


def start_render(version_pk: int) -> bool:
    """
    Starts the render in a new process and returns at once, True if the process started. The version's
    status shows how it goes. If the process cannot start (out of memory, too many processes), the version
    is saved as failed with the reason, which also gives its slot back at once instead of after
    STALE_AFTER_SECONDS, and this returns False.
    """
    reader = writer = None
    try:
        context = multiprocessing.get_context("spawn")
        # one way only, render process to watcher: the reason, if the render process cannot set Django up
        # (then it cannot save that reason itself)
        reader, writer = context.Pipe(duplex=False)
        process = context.Process(
            target=render_version, args=(version_pk, writer), name=f"render-version-{version_pk}"
        )
        process.start()
    except Exception as error:
        for end in (reader, writer):
            with contextlib.suppress(Exception):
                end.close()
        # this runs in a web request or a watcher thread, whose database connection must stay as it is
        reason = _reason(error, {})
        _save_failure(version_pk, None, f"The server could not start the render.\n{reason}", fresh=False)
        return False

    # the render process has its own copy now; with this one closed, the reader sees the pipe end when it exits
    writer.close()
    threading.Thread(
        target=_watch_render, args=(process, version_pk, reader), name=f"render-watcher-{version_pk}", daemon=True
    ).start()
    return True


def _watch_render(process, version_pk: int, reader=None) -> None:
    """The watcher thread, in the web server: waits for the render process to exit, then checks its version."""
    from django.db import connection

    try:
        process.join()
        _after_render_exit(version_pk, process.exitcode, _reported_reason(reader))
        # the slot this render held is free now
        start_next_renders()
    finally:
        if reader is not None:
            with contextlib.suppress(Exception):
                reader.close()
        # the thread has its own database connection; close it rather than leave it open in the web server
        connection.close()


def _reported_reason(reader) -> str | None:
    """The reason the render process sent before it exited (render_version's setup failed), if any. Never raises."""
    try:
        if reader is not None and reader.poll():
            reason = reader.recv()
            return reason if isinstance(reason, str) and reason else None
    except Exception:  # nothing sent: the process exited, closing its end
        pass
    return None


def _after_render_exit(version_pk: int, exitcode: int, reason: str | None = None) -> None:
    """
    Called once the render process has exited. A render that finished has saved done or failed
    by then, so a version still queued or running means the process died first. That holds for
    any exit code, 0 included. mark_failed_if_active leaves a finished version alone. `reason` is
    what the render process sent when it could not even set Django up: it goes first, the exit under it.
    """
    message = exit_message(exitcode)
    if reason:
        message = f"{reason}\n{message}"
    mark_failed_if_active(version_pk, message)


def exit_message(exitcode: int) -> str:
    """
    Why a render process that ended without saving a result stopped. The server's own reasons (the system
    stopped it, most often for memory, or it was stopped by a restart) are said in plain words first, so the
    person knows it was not their recordings; the original line, with the signal's name, stays under it.
    """
    if exitcode >= 0:
        return f"The render process stopped unexpectedly (exit code {exitcode})."
    # multiprocessing reports a process killed by a signal as minus the signal number
    number = -exitcode
    try:
        name = f", {signal.Signals(number).name}"
    except ValueError:
        name = ""
    original = f"The render process stopped unexpectedly (killed by signal {number}{name})."
    if number == getattr(signal, "SIGKILL", 9):
        return f"{_KILLED}\n{original}"
    if number == signal.SIGTERM:
        return f"{_STOPPED}\n{original}"
    return original


def render_version(version_pk: int, report=None) -> None:
    """
    Entry point of the render process: runs the pipeline and saves the outputs on the version. `report` is
    the pipe start_render listens on: when Django cannot be set up here (a settings or import problem only
    this fresh process meets), the reason cannot be saved from here, so it is sent there for the watcher
    to save, instead of the version showing only "exit code 1".
    """
    try:
        import django

        django.setup()

        from django.utils import timezone

        from motionboxpro.apps.motions.models import MotionVersion
    except BaseException as error:
        reason = f"The render process could not load the server's settings or code.\n{_reason(error, {})}"
        # cut short before it is sent: the watcher reads the pipe only once this process has exited, so a
        # reason longer than the pipe holds would keep send() waiting, and the process would never exit. Short
        # enough that the exit line the watcher adds under it still fits in ERROR_LIMIT
        reason = cap(reason, SETUP_REASON_LIMIT)
        if report is not None:
            with contextlib.suppress(Exception):
                report.send(reason)
        # the whole traceback for the server's console; the person gets the reason above
        logger.exception("Render %s could not set Django up", version_pk)
        raise
    finally:
        if report is not None:
            with contextlib.suppress(Exception):
                report.close()

    from .progress import LiveLog, ProgressReader

    # what the pipeline prints: kept whole for the version's log, and read line by line for its progress
    reader: ProgressReader | None = None
    log = LiveLog()
    _cancelling.clear()
    _main_done.clear()
    _finishing.clear()
    # each server path a message may hold, and what the person sees instead; filled once the version is read
    replacements: dict[str, str] = {}
    version = None
    stop = threading.Event()
    heartbeat = None
    try:
        # inside the protection too: a database failure here is saved as the reason, not shown later as
        # "stopped unexpectedly (exit code 1)"
        version = MotionVersion.objects.get(pk=version_pk)
        if version.status == MotionVersion.Status.CANCELLED:
            # cancelled while its process was starting: nothing to do (cancel_render)
            return
        version.status = MotionVersion.Status.RUNNING
        version.error = ""
        version.started_at = version.heartbeat_at = timezone.now()
        version.save(update_fields=["status", "error", "started_at", "heartbeat_at", "updated_at"])

        # detection prints "progress: detect <video> <frame>/<total>" with this set (detect.py); the detection
        # workers inherit it. This process renders this one version, so setting it here touches nothing else
        os.environ["MOCAP_PROGRESS"] = "1"
        reader = ProgressReader(_video_paths(version))
        log.reader = reader

        # only once the version is saved running: the beat keeps alive a render that has really started
        heartbeat = threading.Thread(
            target=_beat, args=(version_pk, stop), name=f"render-heartbeat-{version_pk}", daemon=True
        )
        heartbeat.start()

        with tempfile.TemporaryDirectory(prefix="motion-version-") as name:
            folder = Path(name)
            replacements = path_replacements(version, folder)
            # the heartbeat saves the progress and the log so far from here on, and on a cancel removes the folder
            _live[version_pk] = (log, reader, replacements, folder)
            try:
                _run_pipeline(version, folder, log)
            finally:
                # the pipeline writes its metrics also when it fails, and they help explain why (#99). Read
                # before the outputs: keeping the quality file adds its notes to them (_keep_quality_file)
                _keep_metrics(version, folder, log)
            _keep_outputs(version, folder)
        if not _claim_result():
            return  # cancelled while it finished: the heartbeat has saved "cancelled"
        version.log = log.getvalue()
        _keep_progress(version, reader, replacements)
        _finish(version, MotionVersion.Status.DONE)
    except SystemExit as error:
        # the pipeline stops this way when it knows what is wrong; its message is the reason, and goes in the
        # log too, so the web's "Details" ends with it
        if not _claim_result():
            return  # the stopped workers' error, not a failure: the heartbeat has saved "cancelled"
        log.write(f"\n{describe_error(error)}\n")
        _keep_progress(version, reader, replacements)
        _save_failure(version_pk, version, _reason(error, replacements), log.getvalue())
    except BaseException as error:
        # anything else, a bug or an interrupt included: keep the traceback in the log, which stays on the
        # server; on its own line, so the web's "Details" can leave it out
        if isinstance(error, Exception) and not _claim_result():
            return  # the stopped workers' error, not a failure: the heartbeat has saved "cancelled"
        log.write("\n" + traceback.format_exc())
        _keep_progress(version, reader, replacements)
        _save_failure(version_pk, version, _reason(error, replacements), log.getvalue())
        if not isinstance(error, Exception):
            raise  # an interrupt still ends the process, now with the reason saved
    finally:
        # first: a heartbeat stopping a cancelled render waits for this, and is joined just below
        _main_done.set()
        stop.set()
        if heartbeat is not None:
            heartbeat.join()
        _live.pop(version_pk, None)


def _claim_result() -> bool:
    """
    The main thread, about to save its result (done or failed): True if it may, after which a cancel is too late
    and the heartbeat leaves the version alone; False if the render is being cancelled (scan A-F2).
    """
    with _decision:
        if _cancelling.is_set():
            return False
        _finishing.set()
        return True


def _keep_progress(version, reader, replacements: dict[str, str]) -> None:
    """
    Puts the render's last progress on the version before it is saved whole: the final save writes every
    field, so without this it would put back the empty progress and stage read at the start. Never raises.
    """
    if version is None or reader is None:
        return
    try:
        snapshot = reader.snapshot(clean=lambda text: remove_paths(text, replacements))
        version.progress = snapshot
        if snapshot["stage"]:
            version.stage = snapshot["stage"]
    except Exception:
        logger.exception("Render %s: its progress could not be kept", getattr(version, "pk", None))


def _beat(version_pk: int, stop: threading.Event) -> None:
    """
    The heartbeat thread of the render process: stamps the version every HEARTBEAT_SECONDS until stopped, and
    every PROGRESS_SECONDS also saves what changed of its stage, per-camera progress and log so far (_live).
    """
    from django.db import connection
    from django.utils import timezone

    from motionboxpro.apps.motions.models import MotionVersion

    # read here, not at import, so a test can shorten either
    tick = min(HEARTBEAT_SECONDS, PROGRESS_SECONDS)
    saved_log = -1
    try:
        while not stop.wait(tick):
            fields = {"heartbeat_at": timezone.now()}
            live = _live.get(version_pk)
            had_change = False
            try:
                if live is not None:
                    log, reader, replacements = live[:3]
                    if reader is not None and reader.changed:
                        had_change, reader.changed = True, False
                        snapshot = reader.snapshot(clean=lambda text: remove_paths(text, replacements))
                        fields["progress"] = snapshot
                        if snapshot["stage"]:
                            fields["stage"] = snapshot["stage"]
                    text = log.getvalue()
                    if len(text) != saved_log:
                        # Postgres refuses the NUL character in text (as _finish)
                        fields["log"] = text.replace("\x00", "")
                # update(), never save(): the beat must not write over anything the render saves. Only while it
                # runs: once the render has saved its result, a late beat must not put an older log back
                beats = MotionVersion.objects.filter(pk=version_pk, status=MotionVersion.Status.RUNNING,
                                                     cancel_requested_at__isnull=True).update(**fields)
                if "log" in fields and beats:
                    saved_log = len(text)
                if not beats and MotionVersion.objects.filter(
                        pk=version_pk, status=MotionVersion.Status.RUNNING, cancel_requested_at__isnull=False).exists():
                    _stop_for_cancel(version_pk)
                    return
            except Exception:
                if had_change:
                    live[1].changed = True  # saved on the next beat instead
                # a missed beat (e.g. the database was briefly unreachable) is retried on the next one, on a new
                # connection: outside a web request Django does not replace a broken one by itself, so every
                # later beat would fail too and the render would be taken for dead while it runs
                with contextlib.suppress(Exception):
                    connection.close()
    finally:
        # the thread has its own database connection; close it rather than leave it to the process exit
        connection.close()


CANCELLED_LINE = "Cancelled by its owner."


def cancel_render(version) -> str:
    """
    Cancel on the motion page (desktop port SPEC done check 5). A render waiting for a slot has no process
    yet, so it is cancelled at once and its place in line freed: "cancelled". A running render (or one whose
    process is starting) is asked to stop: "requested"; its heartbeat sees the request within PROGRESS_SECONDS
    and stops it (_stop_for_cancel). A render that has already ended is left alone: "ended".
    """
    from django.utils import timezone

    from motionboxpro.apps.motions.models import MotionVersion

    now = timezone.now()
    waiting = MotionVersion.objects.filter(
        pk=version.pk, status=MotionVersion.Status.QUEUED, waiting_for_slot=True
    ).update(status=MotionVersion.Status.CANCELLED, waiting_for_slot=False, cancel_requested_at=now,
             finished_at=now, updated_at=now)
    if waiting:
        start_next_renders()
        return "cancelled"
    # queued without waiting: its process has been started and will set it running; it checks first
    starting = MotionVersion.objects.filter(pk=version.pk, status=MotionVersion.Status.QUEUED).update(
        status=MotionVersion.Status.CANCELLED, cancel_requested_at=now, finished_at=now, updated_at=now)
    if starting:
        return "cancelled"
    running = MotionVersion.objects.filter(pk=version.pk, status=MotionVersion.Status.RUNNING).update(
        cancel_requested_at=now, updated_at=now)
    return "requested" if running else "ended"


def _stop_for_cancel(version_pk: int) -> None:
    """
    In the render process, from the heartbeat thread, once its owner has asked to cancel: saves the version
    as cancelled with its log and progress so far and stops every process the render started (the detection
    workers and their manager). The main thread then unwinds and the process ends; if it has not within
    CANCEL_GRACE_SECONDS, this removes the temporary folder and ends the process. The web server's watcher
    then sees the process end and starts the next render waiting for a slot.
    """
    import shutil

    from django.db import connection
    from django.utils import timezone

    from motionboxpro.apps.motions.models import MotionVersion

    # from now on the main thread saves no result (render_version); unless it is already saving one, in which case
    # the cancel came too late and the render's own result stands (the page then shows it)
    with _decision:
        if _finishing.is_set():
            return
        _cancelling.set()
    now = timezone.now()
    fields = {"status": MotionVersion.Status.CANCELLED, "error": "", "finished_at": now, "updated_at": now}
    live = _live.get(version_pk)
    folder = None
    if live is not None:
        log, reader, replacements = live[:3]
        folder = live[3] if len(live) > 3 else None
        fields["log"] = (log.getvalue() + f"\n{CANCELLED_LINE}\n").replace("\x00", "")
        if reader is not None:
            reader.cancel()
            fields["progress"] = reader.snapshot(clean=lambda text: remove_paths(text, replacements))
    try:
        MotionVersion.objects.filter(pk=version_pk, status=MotionVersion.Status.RUNNING).update(**fields)
    except Exception:
        # the process still stops: the watcher then marks it failed, which also frees its slot
        logger.exception("Render %s: saving its cancel did not work", version_pk)
    _stop_children()
    with contextlib.suppress(Exception):
        connection.close()
    # the main thread now meets the stopped workers' error and unwinds, which removes its temporary folder;
    # one busy in work that has no workers (triangulating, say) is not waited for
    if _main_done.wait(CANCEL_GRACE_SECONDS):
        return
    if folder is not None:
        shutil.rmtree(folder, ignore_errors=True)
    _exit_process()


def _stop_children() -> None:
    """Kills every process this one started, and theirs (the detection pool's workers and its manager)."""
    import psutil

    try:
        children = psutil.Process().children(recursive=True)
    except Exception:
        return
    for child in children:
        with contextlib.suppress(Exception):
            child.kill()
    with contextlib.suppress(Exception):
        psutil.wait_procs(children, timeout=5)


def _exit_process() -> None:
    """Ends the render process at once, from any thread (the main thread is inside the pipeline)."""
    os._exit(0)


def mark_failed_if_active(version_pk: int, message: str) -> None:
    """
    Marks the version failed, but only while it is still queued or running. One conditional
    update, never save(), so a render that has already finished is never overwritten.
    """
    from django.utils import timezone

    from motionboxpro.apps.motions.models import MotionVersion

    MotionVersion.objects.filter(
        pk=version_pk,
        status__in=[MotionVersion.Status.QUEUED, MotionVersion.Status.RUNNING],
    ).update(status=MotionVersion.Status.FAILED, error=message, finished_at=timezone.now())


def fail_stale_renders(queryset) -> None:
    """
    Marks failed every queued or running version in the queryset that has shown no sign of
    life for STALE_AFTER_SECONDS: its last heartbeat, or its creation if the render process
    never picked it up. A render waiting in line for a slot is left alone: it has no process yet,
    so no sign of life is expected. Pass a scoped queryset, e.g. one motion's or one user's
    versions; start_next_renders passes all of them, since slots are shared.
    """
    from django.db.models import Q
    from django.utils import timezone

    from motionboxpro.apps.motions.models import MotionVersion

    now = timezone.now()
    cutoff = now - timedelta(seconds=STALE_AFTER_SECONDS)
    # one conditional update, like mark_failed_if_active: only versions still queued or running are written
    queryset.filter(
        Q(heartbeat_at__lt=cutoff) | Q(heartbeat_at__isnull=True, created_at__lt=cutoff),
        status__in=[MotionVersion.Status.QUEUED, MotionVersion.Status.RUNNING],
        waiting_for_slot=False,
    ).update(
        status=MotionVersion.Status.FAILED,
        error=f"{_LOST}\nThe render stopped unexpectedly (no sign of life for over a minute).",
        finished_at=now,
    )


def _video_paths(version) -> list[str]:
    """The motion's videos in camera order: the order of the links, slot 0 being the reference camera."""
    links = version.motion.motion_recordings.select_related("recording").order_by("camera_slot")
    return [link.recording.video.path for link in links]


def _run_pipeline(version, folder: Path, log) -> None:
    # imported here: the pipeline pulls in mediapipe, which only a render needs
    from mocap_pipeline.run_pipeline import run

    from .render_settings import normalised, run_kwargs

    videos = _video_paths(version)
    # a reused calibration (More settings, SPEC-wave2.md item 7): the earlier render's stored calibration is written
    # where the pipeline looks for one, and the pipeline uses it instead of making its own
    reuse = _reused_calibration(version, folder)

    with contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
        if reuse:
            print(f"Reusing the calibration of {reuse}. The cameras must not have moved since that take.")
        typed = normalised(version.settings)["clap_times"]
        if typed:
            # done check 5: the log says the times were given (the pipeline's own line reads the same either way)
            sound = "Chirp" if normalised(version.settings)["sync_signal"] == "chirp" else "Clap"
            print(f"{sound} times typed under More settings, so the sound is not searched: "
                  + ", ".join(f"Cam {i + 1} {t:.2f} s" for i, t in enumerate(typed)))
        run(
            video_paths=videos,
            out_path=str(folder / "out3d.json"),
            performer_height_m=version.height_m,
            calibration_path=str(folder / "calibration.json"),
            recalibrate=not reuse,
            detector=version.pose_model,
            bvh=True,
            # what "More settings" changed; nothing for a render with the defaults (render_settings.py)
            **run_kwargs(version.settings),
        )


def _camera_ids(video_paths: list[str]) -> list[str]:
    """
    The pipeline's camera id per video (mocap_pipeline/run_pipeline.py camera_ids_for; change both together): the file
    stem, prefixed with camN_ when two videos share one. Copied, not imported: run_pipeline pulls in mediapipe.
    """
    stems = [Path(v).stem for v in video_paths]
    if len(set(stems)) < len(stems):
        return [f"cam{c}_{s}" for c, s in enumerate(stems)]
    return stems


def _reused_calibration(version, folder: Path) -> str | None:
    """
    Writes the calibration chosen under "More settings" into the render's folder and returns its render's name, or
    None when the render makes its own. The choice was checked when the render was started; a source deleted since
    fails the render with what to do.
    """
    from .render_settings import normalised

    settings = normalised(version.settings)
    chosen = settings["calibration_from"]
    if not chosen:
        return None
    source = (
        type(version).objects.filter(uuid=chosen, motion__owner=version.motion.owner).values_list("calibration", flat=True).first()
    )
    if not source:
        raise SystemExit(
            "The render whose calibration was chosen has been deleted. Choose another calibration under "
            '"More settings", or make a new one, and render again.'
        )
    # named after this render's videos, in camera order (the pipeline names cameras by file stem), so the 2D view and
    # the camera labels find this render's files (fix plan item 3); the geometry is unchanged
    ids = _camera_ids(_video_paths(version))
    calibration = dict(source)
    cameras = list(calibration.get("cameras") or [])
    if len(cameras) == len(ids):
        errors = calibration.get("reprojection_error_px")
        old = [c.get("camera_id") for c in cameras]
        calibration["cameras"] = [{**c, "camera_id": new} for c, new in zip(cameras, ids)]
        if isinstance(errors, dict):
            calibration["reprojection_error_px"] = {new: errors[o] for o, new in zip(old, ids) if o in errors}
    (folder / "calibration.json").write_text(json.dumps(calibration))
    return settings["calibration_from_label"] or "an earlier render"


def _keep_outputs(version, folder: Path) -> None:
    """Reads what the pipeline wrote into the version's fields. Missing files raise, which fails the render."""
    frames = json.loads((folder / "out3d.json").read_text())
    version.out3d = frames
    version.bvh = (folder / "out3d.bvh").read_text()
    version.calibration = json.loads((folder / "calibration.json").read_text())

    version.frame_count = len(frames)
    if len(frames) > 1:
        duration = frames[-1]["t"] - frames[0]["t"]
        version.duration_s = duration
        version.fps = (len(frames) - 1) / duration if duration > 0 else None

    _keep_quality_file(version, folder, len(frames))
    _keep_points_file(version, folder, len(frames))


def _keep_points_file(version, folder: Path, frames: int) -> None:
    """
    Stores the per-camera 2D points beside the version (points_files.py) and notes in metrics whether they were
    stored and why not. Optional: a problem here never fails the render.
    """
    from .points_files import save

    reason = save(version, folder, frames)
    metrics = version.metrics if isinstance(version.metrics, dict) else {}
    metrics["points2d"] = {"stored": reason is None, "stored_reason": reason}
    version.metrics = metrics


def _keep_quality_file(version, folder: Path, frames: int) -> None:
    """
    Stores the per-frame quality file beside the version (quality_files.py) and notes in metrics
    whether it was stored and why not. Optional: a missing or broken file never fails the render.
    """
    from .quality_files import save

    reason = save(version, folder / "out3d.quality.json", frames)
    metrics = version.metrics if isinstance(version.metrics, dict) else {}
    quality = metrics.get("quality") if isinstance(metrics.get("quality"), dict) else {}
    skipped = quality.get("skipped")
    if reason and skipped:
        # the pipeline's own reasons are words, except a failed write, which carries the error text
        # (a type and possibly a server path); that stays in metrics, the page gets words
        shown = "it could not write the file" if "could not be written (" in skipped else skipped
        reason = f"{reason}: {shown}"
    quality.update({"stored": reason is None, "stored_reason": reason})
    metrics["quality"] = quality
    version.metrics = metrics


def _keep_metrics(version, folder: Path, log) -> None:
    """
    Keeps the metrics the pipeline wrote, done or failed. Never raises: on a failed render it runs while
    the real error is on its way out, and must not replace it. A file that cannot be read is noted in the log.
    """
    metrics = folder / "out3d.metrics.json"
    if not metrics.exists():
        version.metrics = None
        return
    try:
        version.metrics = json.loads(metrics.read_text())
    except (OSError, ValueError) as error:
        version.metrics = None
        log.write(f"\nout3d.metrics.json could not be read: {describe_error(error)}\n")


def describe_error(error: BaseException) -> str:
    """
    A failure in one line for the person: the pipeline's own message when it stopped itself, otherwise the
    error's name and its text. Never blank: some errors (MemoryError) have no text, and their name is the reason.
    Never raises either: an error whose text cannot be read is still named.
    """
    name = type(error).__name__
    try:
        if isinstance(error, SystemExit):
            code = error.code
            if code is None or code == 0:
                return "The pipeline stopped before writing its outputs, without giving a reason."
            if isinstance(code, int):
                return f"The pipeline stopped with exit code {code}."
            text = str(code).strip()
            return f"The pipeline stopped: {text}" if text else "The pipeline stopped without giving a reason."

        text = str(error).strip()
    except Exception:
        return f"{name} (its message could not be read)"
    return f"{name}: {text}" if text else name


# Failures of the server itself, said in plain words first; the error follows on the next line (explain_error)
_OUT_OF_MEMORY = "The server ran out of memory during the render."
_STOPPED = "The render was stopped on the server (for example by a restart) before it finished."
_KILLED = "The server stopped the render, most often because it ran out of memory."
_LOST = "The server lost track of the render, for example because it restarted or the machine slept."
_DISK_FULL = "The server ran out of disk space during the render."
_WORKER_KILLED = "A part of the render was stopped on the server, most often because the server ran out of memory."

# What the pipeline's own message (a SystemExit's text) or an error's text holds when the cause was the
# server's memory or disk: the pipeline turns each video's detection error into text (run_pipeline.py), so
# the error's class is gone by the time it reaches explain_error, and only its name and message are left
_MEMORY_SIGNS = ("MemoryError", "Cannot allocate memory", "Unable to allocate", "out of memory", "[WinError 1455]",
                 "paging file is too small", "Failed to allocate")
_WORKER_SIGNS = ("BrokenProcessPool", "terminated abruptly")
_DISK_SIGNS = ("[Errno 28]", "No space left on device", "Disk quota exceeded", "[Errno 122]", "[WinError 112]",
               "There is not enough space on the disk")


def explain_error(error: BaseException) -> str:
    """
    describe_error, with a plain sentence first when the failure is the server's own (out of memory, stopped,
    disk full), so the person knows it was not their recordings. The original stays on the line under it.
    """
    original = describe_error(error)
    if isinstance(error, MemoryError):  # numpy's "Unable to allocate" is a MemoryError too
        return f"{_OUT_OF_MEMORY}\n{original}"
    if isinstance(error, OSError) and error.errno in (errno.ENOSPC, getattr(errno, "EDQUOT", errno.ENOSPC)):
        return f"{_DISK_FULL}\n{original}"
    if not isinstance(error, (Exception, SystemExit)):  # KeyboardInterrupt and the like
        return f"{_STOPPED}\n{original}"
    # the pipeline's own message (SystemExit) or a worker pool's error: read the text for the cause. The disk
    # first (a full disk's advice may name memory too), then memory (a worker lost beside a MemoryError was
    # stopped for memory as well), then a worker that died without a word. The pipeline's advice for that
    # last case avoids "out of memory" (run_pipeline.py, _resource_advice), so it does not read as memory
    if isinstance(error, SystemExit) or type(error).__name__ == "BrokenProcessPool":
        if any(sign in original for sign in _DISK_SIGNS):
            return f"{_DISK_FULL}\n{original}"
        if any(sign in original for sign in _MEMORY_SIGNS):
            return f"{_OUT_OF_MEMORY}\n{original}"
        if any(sign in original for sign in _WORKER_SIGNS):
            return f"{_WORKER_KILLED}\n{original}"
    return original


def _reason(error: BaseException, replacements: dict[str, str]) -> str:
    """The reason a web user sees, without server paths. Never raises: it is built while a failure is on its way out."""
    try:
        return remove_paths(explain_error(error), replacements)
    except Exception:
        return type(error).__name__


def cap(text: str, limit: int, marker: str = " … (cut short; the full text is in the server's log)") -> str:
    """Text no longer than limit characters, plus a marker that says it was cut."""
    return text if len(text) <= limit else text[:limit].rstrip() + marker


# Path pieces. A separator is "/" or "\\", or "\\\\" as Python prints a Windows path inside quotes (repr). A
# piece of a path stops at a space, a quote, ":" ";" or ",", so a list of paths keeps its separators.
_SEP = r"(?:\\\\|\\|/)"
_PIECE = r"[^\s'\"\\/:;,]+"
# A folder in a path that may hold spaces ("John Smith", "Program Files"): only ever taken as one when a
# separator follows it. At most four words, single spaces, and no word but the last may read like a file
# name, so "a.mp4 failed and/or x" is a file and text, not a folder called "a.mp4 failed and". A file name
# followed by punctuation ("a.mp4)", "a.mp4.") ends the path too; its extension needs two characters or
# more there, so initials such as "J.R." stay part of an account name ("C:\Users\J.R. Smith\..."), and the
# word must not start with an opening bracket, so a dotted word in brackets stays part of its folder
# ("C:\Clients (acme.com) Renders\...", "C:\Renders (Vol.II) Final\...").
# Privacy comes first: a folder with spaces is always taken whole, even when what follows it is ordinary
# words ("/home/x/out failed and/or retry" shows "or retry"). Words lost that way are still in the server's
# log; a server folder or an account name shown to a web user cannot be taken back.
_NOT_A_FILE_WORD = (
    r"(?![^\s'\"\\/:;,]*\.[A-Za-z][A-Za-z0-9]{0,7} "
    r"|(?![(\[{])[^\s'\"\\/:;,]*\.[A-Za-z][A-Za-z0-9]{1,7}[)\]}.!?]+ )"
)
_FOLDER = rf"(?:{_NOT_A_FILE_WORD}{_PIECE} ){{0,3}}{_PIECE}"

# An absolute POSIX path, a home path (~/...), or a relative one that says so (./..., ../...). Not after a
# letter, a digit, "." or a slash: "km/h" and "and/or" stay. A web address stays too: after "https:" comes
# "//", an empty piece. An ellipsis may come before one ("Loading.../srv/..."), and "file://" goes with it.
_POSIX_PATH = re.compile(
    rf"(?:(?P<scheme>file://)|(?<=\.\.\.)|(?<![\w./\\~]))(?P<prefix>~|\.\.?)?/(?P<path>(?:{_PIECE}/)+{_PIECE}/?)"
)
# A drive-letter path; its folders may hold spaces (C:\Users\John Smith\AppData\a.mp4, C:/Program Files/x.py)
_WINDOWS_PATH = re.compile(rf"(?<![\w])[A-Za-z]:{_SEP}(?P<path>(?:{_FOLDER}{_SEP})+{_PIECE}(?:{_SEP})?)")
# A network path: \\server\share\a.mp4, the same with Python's doubled backslashes, or //server/share/a.mp4
# (that one needs a third piece, so "a // b/c" stays text; and never after ":", which keeps "https://...")
_UNC_PATH = re.compile(
    rf"(?<![\w\\/:])(?:(?:\\\\\\\\|\\\\)(?:{_FOLDER}{_SEP})+{_PIECE}|//{_PIECE}/(?:{_FOLDER}/)+{_PIECE})"
)
# A home folder's path, whose account name and folders may hold spaces ("/home/john smith/a.mp4", "/Users/Jane
# Doe/Movies/a.mov", WSL's "/mnt/c/Users/John Smith/out.json", "~/my videos/a.mp4")
_HOME_PATH = re.compile(
    rf"(?<![\w./\\~])(?:~|(?:/mnt/[A-Za-z])?/(?:home|Users))/(?:{_FOLDER}/)+{_PIECE}/?"
)
# A whole quoted path, as Python prints file names in errors; it may hold spaces ('/home/john smith/a.mp4')
_QUOTED_PATH = re.compile(r"""(?P<q>['"])(?P<path>(?:[A-Za-z]:(?:\\\\|\\|/)|\\\\|~?/|\.\.?/|file://)[^'"\n;,]*)(?P=q)""")

# Top folders of a server's disk (Linux's Filesystem Hierarchy Standard, macOS, and the usual container
# folders), and those this server's own paths start in (_server_roots). A short absolute path that starts
# anywhere else and names no file is ordinary text ("120 /ms/frame", "(3)/4/5"); see _is_server_path.
_ROOTS = {
    "bin", "boot", "dev", "etc", "home", "lib", "lib32", "lib64", "media", "mnt", "nix", "opt", "proc", "root",
    "run", "sbin", "snap", "srv", "sys", "tmp", "usr", "var",
    "Applications", "Library", "System", "Users", "Volumes", "private",
    "app", "code", "data", "workspace", "workspaces",
}
# A folder directly in one of these is a person's home folder, and its name their account name
_HOMES = {"home", "Users"}


def _server_roots() -> set[str]:
    roots = set(_ROOTS)
    places = [tempfile.gettempdir(), str(Path.home()), sys.prefix]
    try:
        from django.conf import settings

        places += [str(settings.BASE_DIR), str(settings.MEDIA_ROOT)]
    except Exception:  # without Django (the helpers' own tests) the fixed list is enough
        pass
    for place in places:
        parts = [p for p in re.split(r"[\\/]", place) if p]
        if parts and not re.fullmatch(r"[A-Za-z]:", parts[0]):
            roots.add(parts[0])
    return roots


# A file name's extension, such as ".mp4" or ".onnx"
_EXTENSION = re.compile(r"\.[A-Za-z0-9]{1,8}$")


def _is_server_path(path: str, roots: set[str]) -> bool:
    """
    Whether an absolute POSIX path is a path on the server, not ordinary text: it starts in a top folder of a
    disk, or it is long (three pieces or more), or it ends in a file name with an extension.
    """
    pieces = [p for p in path.split("/") if p]
    if not pieces:
        return False
    if pieces[0] in roots or _EXTENSION.search(pieces[-1]):
        return True
    # numbers and short units, however many: "(3)/4/5/6", "10/20/30", "/s/ms/x" are text, not folders
    if all(re.fullmatch(r"[\d.()]+|[A-Za-z]{1,2}", p) for p in pieces):
        return False
    return len(pieces) >= 3


def _short(path: str) -> str:
    """A path cut to its last piece; a home folder itself becomes "~" (its name is an account name)."""
    folder = bool(re.search(rf"{_SEP}$", path))
    pieces = [p for p in re.split(_SEP, path) if p]
    if not pieces:
        return path
    if len(pieces) == 2 and pieces[0] in _HOMES or len(pieces) == 3 and pieces[1] in _HOMES and pieces[0].endswith(":"):
        return "~/" if folder else "~"
    return pieces[-1] + ("/" if folder else "")


def remove_paths(text: str, replacements: dict[str, str] | None = None) -> str:
    """
    Takes the server's folders out of a message a web user sees: they show how the server is laid out and
    often its account name. Known paths become what the person knows them by (the video's recording and
    camera), also in the escaped form Python prints for a Windows path; any other path on the server's disk
    is cut to its file name. The full text stays in the version's log.
    """
    for path in sorted(replacements or {}, key=len, reverse=True):
        if not path:
            continue
        value = replacements[path]
        # as given, with Python's doubled backslashes, and with forward slashes (as ffmpeg and others print a
        # Windows path)
        for form in {path, path.replace("\\", "\\\\"), path.replace("\\", "/")}:
            if form.endswith(("/", "\\")):
                text = text.replace(form, value)  # a folder followed by its file: the file stays
            else:
                # a longer path inside it (media/other/b.mp4) is cut to its file name here, in one step, so a
                # space in the known folder's own path ("C:\\Users\\John Smith\\...") does not matter
                inside = re.escape(form) + rf"{_SEP}(?:{_FOLDER}{_SEP})*({_PIECE})"
                text = re.sub(inside, lambda m: m[1], text)
                # the path alone, by what the person knows it as
                # ("a.mp4.bak" is another file: it is cut to its name below instead)
                text = re.sub(re.escape(form) + r"(?![\w/\\]|\.\w)", lambda _m: value, text)

    roots = _server_roots()

    def quoted(match: re.Match) -> str:
        path = match["path"]
        if path.startswith("/") and not path.startswith("//") and not _is_server_path(path, roots):
            return match[0]
        return match["q"] + _short(path.removeprefix("file://")) + match["q"]

    def posix(match: re.Match) -> str:
        if match["prefix"] is None and not _is_server_path(match["path"], roots):
            return match[0]  # ordinary text
        return _short(match["path"])

    text = _QUOTED_PATH.sub(quoted, text)
    text = _UNC_PATH.sub(lambda m: _short(m[0]), text)
    text = _WINDOWS_PATH.sub(lambda m: _short(m[0]), text)
    text = _HOME_PATH.sub(lambda m: _short(m[0]), text)
    return _POSIX_PATH.sub(posix, text)


def path_replacements(version, folder: Path | None = None) -> dict[str, str]:
    """
    The server paths that messages about this version can hold, and what to show instead: each camera's
    video as its recording and camera ("Warm-up" (Cam 2), named and numbered as the motion page shows them),
    the render's temporary folder, the media folder, and the server's own temporary and home folders (the
    API, which never knows the render's temporary folder, still cuts a path in them to its file name).
    """
    from django.conf import settings

    replacements: dict[str, str] = {}
    for link in version.motion.motion_recordings.select_related("recording").order_by("camera_slot"):
        video = link.recording.video
        if video:
            name = link.recording.name or "Untitled recording"
            replacements[video.path] = f'"{name}" (Cam {link.camera_slot + 1})'
    if folder is not None:
        # a file in it is named alone ("out3d.json"); the folder itself by what it is
        replacements[f"{folder}{os.sep}"] = ""
        replacements[str(folder)] = "the render's working folder"
    replacements[str(settings.MEDIA_ROOT)] = "media"
    # a folder of one piece ("/", "C:\\") would match every path: those are left to the patterns
    for place, name in ((tempfile.gettempdir(), "the server's temporary folder"), (str(Path.home()), "~")):
        if len([p for p in re.split(r"[\\/]", place) if p]) >= 2:
            replacements.setdefault(place, name)

    return replacements


_TRACEBACK_START = "Traceback (most recent call last):"
_TRACEBACK_JOINS = (
    "During handling of the above exception, another exception occurred:",
    "The above exception was the direct cause of the following exception:",
)


def _traceback_starts(line: str) -> bool:
    # "Traceback (most recent call last):", and the indented "  + Exception Group Traceback ..." of Python 3.11+
    bare = line.lstrip(" |+")
    return bare.startswith(_TRACEBACK_START) or bare.startswith("Exception Group Traceback") or line.strip() in _TRACEBACK_JOINS


def log_tail(log: str, replacements: dict[str, str] | None = None, limit: int = LOG_TAIL_LINES,
             window: int | None = None) -> list[str]:
    """
    The last lines the pipeline printed, for a failed version's details on the web, with its command-line advice
    in website words (website_words.py). Python tracebacks are
    left out (they show the server's code and folders, and stay in the full log on the server); the error
    line that ends each one is kept, since it names the failure. A line rewritten with "\\r" (a progress
    counter) counts once, as a terminal shows it. Paths are removed as in remove_paths, and each line is cut
    at LINE_LIMIT characters. Only the last LOG_TAIL_WINDOW characters are read.
    """
    # a window that starts mid-way may start inside a traceback: its indented lines are skipped as if it had
    window = LOG_TAIL_WINDOW if window is None else window
    cut = len(log) > window
    if cut:
        log = log[-window:]
        log = log[log.find("\n") + 1:] if "\n" in log else ""

    kept: list[str] = []
    in_traceback = cut
    # a worker process's traceback, as concurrent.futures passes it on: "..._RemoteTraceback:", then the whole
    # traceback between two lines of three quotes. Its error line comes again at the end of the traceback after it
    quotes_left = 0
    for line in log.split("\n"):
        line = line.rstrip("\r").rsplit("\r", 1)[-1]
        if line.strip().endswith("_RemoteTraceback:"):
            quotes_left = 2
            continue
        if quotes_left:
            if line.strip() == '"""':
                quotes_left -= 1
            continue
        if _traceback_starts(line):
            in_traceback = True
            continue
        if in_traceback:
            if not line.strip() or line[0].isspace():
                continue  # the traceback's "File ..." lines and the code under them
            in_traceback = False  # the error line that ends it
        if line.strip():
            kept.append(line.rstrip())

    kept = kept[-limit:] if limit > 0 else []
    # the pipeline's command-line advice in website words (website_words.py)
    from .website_words import website_words

    return [cap(website_words(remove_paths(line, replacements)), LINE_LIMIT, " … (line cut short)") for line in kept]


# the log panel (desktop port SPEC done check 6) reads this much of a log at most, from the end, and shows at
# most this many lines: a long take prints a few hundred
LOG_PANEL_WINDOW = 500_000
LOG_PANEL_LINES = 5000


def log_lines(log: str, replacements: dict[str, str] | None = None) -> list[str]:
    """
    The whole log for the log panel, cleaned as log_tail cleans the failure details: no tracebacks, no paths.
    The per-frame "progress: detect" counters are left out: the progress panel shows them, and a long take
    prints hundreds, which would bury every other line. The stored log keeps them.
    """
    kept = "\n".join(line for line in log.split("\n") if not line.startswith("progress: "))
    return log_tail(kept, replacements, limit=LOG_PANEL_LINES, window=LOG_PANEL_WINDOW)


def _fresh_connection() -> None:
    """
    Closes the render's database connection, so the next save opens a new one. A render can run for many
    minutes; a connection idle that long may have been dropped by the database or a firewall, and outside a
    web request Django does not notice that on its own.
    """
    from django.db import connections

    try:
        connections.close_all()
    except Exception:
        pass  # a connection that cannot even close is replaced by the next query anyway


def _finish(version, status: str, error: str = "") -> None:
    from django.utils import timezone

    _fresh_connection()
    version.status = status
    # Postgres refuses the NUL character in text, and one printed by a library would lose the whole save
    version.error = error.replace("\x00", "")
    version.log = (version.log or "").replace("\x00", "")
    version.finished_at = timezone.now()
    # Unconditional on purpose: the render's own result is final, even over a "failed" that
    # fail_stale_renders wrote while it seemed dead. A render that resumes after the machine
    # slept can still end as done. But only onto its own row: if the user deleted the render
    # meanwhile (it showed as failed), a plain save would insert it again (fix plan item 9), so the
    # result is dropped with the files it wrote
    from django.db import DatabaseError, transaction

    try:
        # its own savepoint, so a refused update leaves the connection usable for the clean-up below
        with transaction.atomic():
            version.save(force_update=True)
    except DatabaseError:
        if type(version).objects.filter(pk=version.pk).exists():
            raise
        from . import points_files, quality_files

        quality_files.delete(version)
        points_files.delete(version)


def _save_failure(version_pk: int, version, error: str, log: str | None = None, fresh: bool = True) -> None:
    """
    Saves the version as failed with its reason, whatever else has gone wrong. First the whole row (outputs
    and log included); if that save fails too, or the version was never read, a small save of the status,
    the reason and the finish time only, so the page stops showing "Rendering…" and other renders can start.
    fresh=False keeps the current database connection (a web request's), and is for a version not yet read.
    """
    from django.utils import timezone

    from motionboxpro.apps.motions.models import MotionVersion

    if version is not None:
        try:
            if log is not None:
                version.log = log
            _finish(version, MotionVersion.Status.FAILED, error)
            return
        except Exception:
            # the reason for this second failure goes to the server's console; the saved error stays the first
            logger.exception("Saving failed render %s in full did not work; saving its status alone", version_pk)

    if fresh:
        _fresh_connection()
    now = timezone.now()
    try:
        MotionVersion.objects.filter(pk=version_pk).update(
            status=MotionVersion.Status.FAILED,
            error=error.replace("\x00", ""),
            finished_at=now,
            updated_at=now,
        )
    except Exception:
        logger.exception("Render %s failed and its failure could not be saved either: %s", version_pk, error)
