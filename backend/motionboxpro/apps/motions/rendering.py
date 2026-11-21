"""
Renders one motion version: runs the mocap pipeline (backend/mocap_pipeline) on the motion's
recordings and keeps every output in the MotionVersion row. The pipeline writes its files to a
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
import io
import json
import multiprocessing
import os
import tempfile
import threading
import traceback
from datetime import timedelta
from pathlib import Path

# how often a running render writes its heartbeat
HEARTBEAT_SECONDS = 10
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
    """
    from django.db import transaction
    from django.db.models import Count
    from django.utils import timezone

    from motionboxpro.apps.motions.models import MotionRecording, MotionVersion

    # slots are shared by every user, so any user's dead render must give its slot back
    fail_stale_renders(MotionVersion.objects.all())

    # the usual case on every page view and poll: nobody waits, so there is nothing to hand out and
    # no lock is taken. A render that joins the line just after this check starts from its own call
    if not MotionVersion.objects.filter(status=MotionVersion.Status.QUEUED, waiting_for_slot=True).exists():
        return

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
    for pk in chosen:
        start_render(pk)


def start_render(version_pk: int) -> None:
    """Starts the render in a new process and returns at once. The version's status shows how it goes."""
    context = multiprocessing.get_context("spawn")
    process = context.Process(target=render_version, args=(version_pk,), name=f"render-version-{version_pk}")
    process.start()

    threading.Thread(
        target=_watch_render, args=(process, version_pk), name=f"render-watcher-{version_pk}", daemon=True
    ).start()


def _watch_render(process, version_pk: int) -> None:
    """The watcher thread, in the web server: waits for the render process to exit, then checks its version."""
    from django.db import connection

    try:
        process.join()
        _after_render_exit(version_pk, process.exitcode)
        # the slot this render held is free now
        start_next_renders()
    finally:
        # the thread has its own database connection; close it rather than leave it open in the web server
        connection.close()


def _after_render_exit(version_pk: int, exitcode: int) -> None:
    """
    Called once the render process has exited. A render that finished has saved done or failed
    by then, so a version still queued or running means the process died first. That holds for
    any exit code, 0 included. mark_failed_if_active leaves a finished version alone.
    """
    if exitcode < 0:
        # multiprocessing reports a process killed by a signal as minus the signal number
        message = f"The render process stopped unexpectedly (killed by signal {-exitcode})."
    else:
        message = f"The render process stopped unexpectedly (exit code {exitcode})."

    mark_failed_if_active(version_pk, message)


def render_version(version_pk: int) -> None:
    """Entry point of the render process: runs the pipeline and saves the outputs on the version."""
    import django

    django.setup()

    from django.utils import timezone

    from motionboxpro.apps.motions.models import MotionVersion

    version = MotionVersion.objects.get(pk=version_pk)
    version.status = MotionVersion.Status.RUNNING
    version.error = ""
    version.started_at = version.heartbeat_at = timezone.now()
    version.save(update_fields=["status", "error", "started_at", "heartbeat_at", "updated_at"])

    stop = threading.Event()
    heartbeat = threading.Thread(
        target=_beat, args=(version_pk, stop), name=f"render-heartbeat-{version_pk}", daemon=True
    )
    heartbeat.start()

    log = io.StringIO()
    try:
        with tempfile.TemporaryDirectory(prefix="motion-version-") as folder:
            _run_pipeline(version, Path(folder), log)
            _keep_outputs(version, Path(folder))
        version.log = log.getvalue()
        _finish(version, MotionVersion.Status.DONE)
    except SystemExit as error:
        version.log = log.getvalue()
        _finish(version, MotionVersion.Status.FAILED, f"The pipeline stopped: {error.code}")
    except Exception as error:
        log.write(traceback.format_exc())
        version.log = log.getvalue()
        _finish(version, MotionVersion.Status.FAILED, str(error))
    finally:
        stop.set()
        heartbeat.join()


def _beat(version_pk: int, stop: threading.Event) -> None:
    """The heartbeat thread of the render process: stamps the version every HEARTBEAT_SECONDS until stopped."""
    from django.db import connection
    from django.utils import timezone

    from motionboxpro.apps.motions.models import MotionVersion

    try:
        while not stop.wait(HEARTBEAT_SECONDS):
            try:
                # update(), never save(): the beat must not write over anything the render saves
                MotionVersion.objects.filter(pk=version_pk).update(heartbeat_at=timezone.now())
            except Exception:
                # a missed beat (e.g. the database was briefly unreachable) is retried on the next one
                pass
    finally:
        # the thread has its own database connection; close it rather than leave it to the process exit
        connection.close()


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
        error="The render stopped unexpectedly (no sign of life for over a minute).",
        finished_at=now,
    )


def _run_pipeline(version, folder: Path, log: io.StringIO) -> None:
    # imported here: the pipeline pulls in mediapipe, which only a render needs
    from mocap_pipeline.run_pipeline import run

    links = version.motion.motion_recordings.select_related("recording").order_by("camera_slot")
    # camera order is the order of the links: slot 0 is the reference camera
    videos = [link.recording.video.path for link in links]

    with contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
        run(
            video_paths=videos,
            out_path=str(folder / "out3d.json"),
            performer_height_m=version.height_m,
            calibration_path=str(folder / "calibration.json"),
            recalibrate=True,
            detector=version.pose_model,
            bvh=True,
        )


def _keep_outputs(version, folder: Path) -> None:
    """Reads what the pipeline wrote into the version's fields. Missing files raise, which fails the render."""
    frames = json.loads((folder / "out3d.json").read_text())
    version.out3d = frames
    version.bvh = (folder / "out3d.bvh").read_text()
    version.calibration = json.loads((folder / "calibration.json").read_text())

    metrics = folder / "out3d.metrics.json"
    version.metrics = json.loads(metrics.read_text()) if metrics.exists() else None

    version.frame_count = len(frames)
    if len(frames) > 1:
        duration = frames[-1]["t"] - frames[0]["t"]
        version.duration_s = duration
        version.fps = (len(frames) - 1) / duration if duration > 0 else None


def _finish(version, status: str, error: str = "") -> None:
    from django.utils import timezone

    version.status = status
    version.error = error
    version.finished_at = timezone.now()
    # Unconditional on purpose: the render's own result is final, even over a "failed" that
    # fail_stale_renders wrote while it seemed dead. A render that resumes after the machine
    # slept can still end as done.
    version.save()
