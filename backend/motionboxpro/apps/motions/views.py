import csv
import io
import json
import math
from pathlib import Path

from django.contrib.auth import get_user_model
from django.db import DatabaseError, transaction
from django.http import HttpResponse
from django.shortcuts import get_object_or_404
from django.utils.text import slugify
from rest_framework import generics
from rest_framework.exceptions import APIException, NotFound, ParseError
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from mocap_pipeline.joints import MEDIAPIPE_JOINTS

from . import points_files, quality_files
from motionboxpro.apps.projects.models import ProjectMotion

from .models import Motion, MotionVersion
from .rendering import start_next_renders
from .render_settings import normalised
from .website_words import website_words
from .serializers import (
    CameraOrderSerializer,
    MotionPerformerSerializer,
    MotionProjectAddSerializer,
    MotionRecordingsMoveSerializer,
    MotionRecordingsSetSerializer,
    MotionRenameSerializer,
    MotionSerializer,
    StartRenderingSerializer,
)


class Conflict(APIException):
    """409: the request clashes with the thing's current state (a render still going)."""

    status_code = 409
    default_detail = "This can't be done right now."


ACTIVE = (MotionVersion.Status.QUEUED, MotionVersion.Status.RUNNING)


def lock_user(user) -> None:
    """
    Holds the user's row until the transaction ends. Starting a render takes the same lock (StartRenderingView),
    so a delete and a start for one user never pass their checks at the same time: a render can't start on a
    motion or recording that is being deleted.
    """
    get_user_model().objects.select_for_update().get(pk=user.pk)


class OwnMotionsMixin:
    """Only logged-in users, and only their own motions. Anyone else gets 'not found'."""

    permission_classes = [IsAuthenticated]
    serializer_class = MotionSerializer

    def get_queryset(self):
        return Motion.objects.filter(owner=self.request.user).order_by("-created_at")


class MotionListCreateView(OwnMotionsMixin, generics.ListCreateAPIView):
    """GET: the logged-in user's motions, newest first. POST: create a motion, optionally in one of their projects."""

    def list(self, request, *args, **kwargs):
        # renders whose process died show as failed, not as still running, and their slots go to the
        # renders waiting in line (this also restarts the line after the web server restarts)
        start_next_renders()

        return super().list(request, *args, **kwargs)

    def get_serializer_context(self):
        context = super().get_serializer_context()
        # the list shows no failed render's log lines, so it does not read the logs (serializers.py)
        if self.request.method == "GET":
            context["list"] = True

        return context


class MotionDetailView(OwnMotionsMixin, generics.RetrieveDestroyAPIView):
    """
    GET one of the logged-in user's motions, with its projects, cameras, performers and versions. DELETE it with
    its renders (their stored files go too, signals.py); its recordings stay. Refused (409) while one of its
    renders waits or runs: cancel it first.
    """

    lookup_field = "uuid"

    def get_object(self):
        motion = super().get_object()
        # a render whose process died shows as failed, so the motion can render again, and a free slot
        # goes to the next render in line. The page polls this while a render waits or runs
        if self.request.method == "GET":
            start_next_renders()

        return motion

    def patch(self, request, *args, **kwargs):
        """Renames the motion (only `name` can change here) and answers with the whole motion."""
        motion = self.get_object()
        serializer = MotionRenameSerializer(motion, data=request.data, partial=False)
        serializer.is_valid(raise_exception=True)
        serializer.save()

        return Response(MotionSerializer(motion, context={"request": request}).data)

    def destroy(self, request, *args, **kwargs):
        with transaction.atomic():
            lock_user(request.user)
            motion = self.get_object()
            if motion.versions.filter(status__in=ACTIVE).exists():
                raise Conflict("A render of this motion is waiting or running. Cancel it first, then delete the motion.")
            motion.delete()

        return Response(status=204)


class OneMotionMixin:
    """An action on one of the logged-in user's motions, named by the motion's uuid in the URL."""

    permission_classes = [IsAuthenticated]

    def get_motion(self):
        return get_object_or_404(Motion, uuid=self.kwargs["motion_uuid"], owner=self.request.user)

    def get_serializer_context(self):
        context = super().get_serializer_context()
        context["motion"] = self.get_motion()

        return context


class MotionRecordingsView(OneMotionMixin, generics.GenericAPIView):
    """PUT: set the recordings the motion uses, zero to four. Returns the motion."""

    serializer_class = MotionRecordingsSetSerializer

    def put(self, request, *args, **kwargs):
        with transaction.atomic():
            # the same lock as starting a render: the cameras can't change while a render's settings are checked
            lock_user(request.user)
            motion = self.get_motion()
            serializer = self.get_serializer(motion, data=request.data)
            serializer.is_valid(raise_exception=True)
            serializer.save()

        return Response(MotionSerializer(motion, context={"request": request}).data)


class MotionRecordingsMoveView(OneMotionMixin, APIView):
    """POST: move a batch into this motion in one transaction. Returns the destination motion."""

    def post(self, request, motion_uuid):
        try:
            with transaction.atomic():
                # Render startup, recording edits and deletions take this lock too. Take it
                # before the ordered motion locks, so they cannot pass validation concurrently.
                lock_user(request.user)
                serializer = MotionRecordingsMoveSerializer(data=request.data, context={"request": request})
                serializer.is_valid(raise_exception=True)
                motion = serializer.save(destination_uuid=motion_uuid)
                data = MotionSerializer(motion, context={"request": request}).data
        except DatabaseError as exc:
            # Outside atomic: every source removal and destination addition has rolled back.
            raise APIException("Could not save the move. No recordings were moved. Try again.") from exc

        return Response(data)


class MotionPerformerView(OneMotionMixin, generics.GenericAPIView):
    """PUT: set who performs in the motion, for every camera (a performer, or none with a height). Returns the motion."""

    serializer_class = MotionPerformerSerializer

    def put(self, request, *args, **kwargs):
        with transaction.atomic():
            # the same lock as starting a render: the height can't change while a render's settings are checked
            lock_user(request.user)
            serializer = self.get_serializer(data=request.data)
            serializer.is_valid(raise_exception=True)
            motion = serializer.save()

        return Response(MotionSerializer(motion, context={"request": request}).data)


class MotionCameraOrderView(OneMotionMixin, generics.GenericAPIView):
    """PUT: put the motion's cameras in order, the first being the reference camera (SPEC-wave2.md item 5). Returns the motion."""

    serializer_class = CameraOrderSerializer

    def put(self, request, *args, **kwargs):
        with transaction.atomic():
            # the same lock as starting a render, so the order can't change while a render is being started
            lock_user(request.user)
            motion = self.get_motion()
            serializer = self.get_serializer(motion, data=request.data)
            serializer.is_valid(raise_exception=True)
            serializer.save()

        return Response(MotionSerializer(motion, context={"request": request}).data)


class MotionCalibrationsView(OneMotionMixin, APIView):
    """
    GET: the calibrations a render of this motion can reuse (SPEC-wave2.md item 7): the user's finished renders with
    the same number of cameras and the same video sizes camera by camera, newest first (render_settings.py).
    """

    def get(self, request, motion_uuid):
        from .render_settings import calibration_label, camera_sizes, matching_calibrations

        motion = self.get_motion()
        result = []
        for v, why_not in matching_calibrations(motion, request.user):
            errors = v.calibration.get("reprojection_error_px") if isinstance(v.calibration, dict) else None
            values = errors.values() if isinstance(errors, dict) else (errors if isinstance(errors, list) else [])
            numbers = [e for e in values if isinstance(e, (int, float)) and not isinstance(e, bool) and math.isfinite(e)]
            result.append({
                "uuid": str(v.uuid),
                "label": calibration_label(v),
                "same_motion": v.motion_id == motion.pk,
                "number": v.number,
                "pose_model": v.pose_model,
                "created_at": v.created_at.isoformat(),
                # the worst camera's calibration error, px; None when the calibration does not say
                "worst_error_px": round(max(numbers), 2) if numbers else None,
                # the source take's cameras in order, so the user can see they are the same cameras
                "cameras": getattr(v.motion, "_camera_names", None),
                "height_m": v.height_m,
                "usable": why_not is None,
                "why_not": why_not or "",
            })
        sizes = camera_sizes(motion)
        # sizes_known false: a video's size is not known, so nothing can be matched (fix plan item 26)
        return Response({"calibrations": result, "sizes_known": bool(sizes) and None not in sizes})


class MotionProjectCreateView(OneMotionMixin, generics.CreateAPIView):
    """POST: put the motion into one of the logged-in user's projects. A motion can be in several."""

    serializer_class = MotionProjectAddSerializer


class MotionProjectRemoveView(OneMotionMixin, APIView):
    """DELETE: take the motion out of one of the user's projects. The motion itself stays, as do its other projects."""

    def delete(self, request, motion_uuid, project_uuid):
        link = get_object_or_404(
            ProjectMotion, motion=self.get_motion(), project__uuid=project_uuid, project__owner=request.user
        )
        link.delete()

        return Response(status=204)


class StartRenderingView(OneMotionMixin, APIView):
    """
    POST: render the motion as a new version, in the background. Answers at once with the
    motion; the new version's status says how the render is going.
    """

    def post(self, request, motion_uuid):
        motion = self.get_motion()
        with transaction.atomic():
            # one start at a time per user: the user's row is locked until this request commits, so a
            # second request (another tab, a double submit) waits, then sees this one's version. Without
            # it, both pass the checks below: two renders of one motion, the per-user cap exceeded, or
            # the same version number twice (a database error)
            get_user_model().objects.select_for_update().get(pk=request.user.pk)
            serializer = StartRenderingSerializer(data=request.data, context={"request": request, "motion": motion})
            serializer.is_valid(raise_exception=True)
            serializer.save()
            # the version joins the line; once it is in the database it starts at once if a slot is free
            transaction.on_commit(start_next_renders)

        return Response(MotionSerializer(motion, context={"request": request}).data, status=202)


class MotionVersionBvhView(OneMotionMixin, APIView):
    """GET: the skeleton animation (.bvh) of one finished version of the motion, as text."""

    def get(self, request, motion_uuid, number):
        version = get_object_or_404(MotionVersion, motion=self.get_motion(), number=number)
        if version.status == MotionVersion.Status.CANCELLED:
            raise NotFound("This render was cancelled, so it has no skeleton.")
        if version.status != MotionVersion.Status.DONE:
            raise NotFound("This version has no skeleton yet.")

        return HttpResponse(version.bvh, content_type="text/plain; charset=utf-8")


class MotionVersionDetailView(OneMotionMixin, APIView):
    """
    DELETE one render (version) of the user's motion, whatever its result, with its stored files (signals.py).
    Refused (409) while it waits or runs: cancel it first. Once a motion has no renders left, its recordings
    can change again (MotionRecordingsSetSerializer). SPEC-wave2.md item 1.
    """

    def delete(self, request, motion_uuid, number):
        with transaction.atomic():
            lock_user(request.user)
            version = get_object_or_404(MotionVersion, motion=self.get_motion(), number=number)
            if version.status in ACTIVE:
                raise Conflict("This render is waiting or running. Cancel it first, then delete it.")
            version.delete()

        return Response(status=204)


class MotionVersionLogView(OneMotionMixin, APIView):
    """
    GET: what one version's render printed, for the log panel at the bottom of the motion page (desktop port
    SPEC done check 6): the lines so far while it runs, all of them once it has ended. Without the server's
    folder names or Python tracebacks, as the failure details are (rendering.log_lines). `running` says
    whether more is coming.
    """

    def get(self, request, motion_uuid, number):
        from .rendering import log_lines, path_replacements

        version = get_object_or_404(MotionVersion, motion=self.get_motion(), number=number)
        running = version.status in (MotionVersion.Status.QUEUED, MotionVersion.Status.RUNNING)
        return Response({
            "number": version.number,
            "status": version.status,
            "running": running,
            "lines": log_lines(version.log or "", path_replacements(version)),
        })


class MotionCheckVideosView(OneMotionMixin, APIView):
    """
    POST: the pre-flight check on the motion's recordings ("Check videos", desktop port SPEC done checks 1
    and 2): per video its size, frame rate, length, lens and clap, the warnings across cameras and a verdict,
    in plain words with what to do (video_check.py). 409 while the same motion is being checked.
    """

    def post(self, request, motion_uuid):
        from .video_check import AlreadyChecking, check_motion

        from .render_settings import RenderSettingsSerializer

        motion = self.get_motion()
        cameras = motion.motion_recordings.count()
        if cameras == 0:
            return Response({"detail": "Add recordings to this motion first."}, status=400)
        # the clap loudness, sync signal and typed clap times from "More settings", so the check hears what the
        # render will (SPEC-wave2.md item 3); an empty body checks with the defaults
        settings = RenderSettingsSerializer(data=request.data or {}, context={"cameras": cameras, "motion": motion,
                                                                               "for_check": True})
        settings.is_valid(raise_exception=True)
        try:
            return Response(check_motion(motion, dict(settings.validated_data)))
        except AlreadyChecking:
            return Response({"detail": "These videos are being checked already. Wait a moment."}, status=409)


class MotionVersionCancelView(OneMotionMixin, APIView):
    """
    POST: stop a waiting or running render of the user's motion (desktop port SPEC done check 5). A waiting
    one is cancelled at once; a running one within a few seconds, when its heartbeat sees the request
    (rendering.cancel_render). Answers the motion, as starting a render does, so the page shows it at once.
    409 when the version has already ended.
    """

    def post(self, request, motion_uuid, number):
        from .rendering import cancel_render

        motion = self.get_motion()
        version = get_object_or_404(MotionVersion, motion=motion, number=number)
        if cancel_render(version) == "ended":
            return Response({"detail": "This render has already ended, so there is nothing to cancel."}, status=409)
        motion.refresh_from_db()
        return Response(MotionSerializer(motion, context={"request": request}).data, status=202)


_sync_sound: bytes | None = None


class SyncSoundView(APIView):
    """
    GET: the sync sound as a WAV file (SPEC-wave2.md item 6): the half-second sweep the pipeline listens for when a
    render's sync signal is "chirp", made by the pipeline's own code (stage2_reconstruct/chirp.write_chirp_wav), so
    the sound played on set is exactly the one searched for. Played once from one speaker while every camera
    records. Made once per server process.

    No sign-in needed (issue #259): the speaker is often a helper's spare phone that is not signed in, and the file
    is the same for everyone and holds no account data (Gianni, 2026-11-30: "it's very sensible").
    """

    permission_classes = [AllowAny]

    def get(self, request):
        global _sync_sound
        if _sync_sound is None:
            import tempfile

            from mocap_pipeline.stage2_reconstruct.chirp import write_chirp_wav

            with tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "sync-chirp.wav"
                write_chirp_wav(str(path))
                _sync_sound = path.read_bytes()
        response = HttpResponse(_sync_sound, content_type="audio/wav")
        response["Content-Disposition"] = 'inline; filename="sync-chirp.wav"'
        # private, not public: a signed-in reply also carries the session cookie, which no shared cache may keep (scan 259, F1)
        response["Cache-Control"] = "private, max-age=86400"
        return response


def camera_labels(motion, count: int) -> list[str]:
    """
    "Camera 1 · Front phone": calibration lists cameras in camera-slot order (rendering.py), so
    camera i is the recording in slot i. If the motion's recordings no longer match the render
    (a different count, or a slot missing), the names could be wrong, so only numbers are given.
    """
    links = list(motion.motion_recordings.select_related("recording").order_by("camera_slot"))
    if len(links) != count or [link.camera_slot for link in links] != list(range(count)):
        return [f"Camera {i + 1}" for i in range(count)]
    return [f"Camera {i + 1} · {link.recording.name}" if link.recording.name else f"Camera {i + 1}"
            for i, link in enumerate(links)]


def _quality_metrics_like(version, key: str) -> dict:
    metrics = version.metrics if isinstance(version.metrics, dict) else {}
    note = metrics.get(key)
    return note if isinstance(note, dict) else {}


def _quality_metrics(version) -> dict:
    metrics = version.metrics if isinstance(version.metrics, dict) else {}
    quality = metrics.get("quality")
    return quality if isinstance(quality, dict) else {}


def quality_summary(version) -> dict | None:
    summary = _quality_metrics(version).get("summary")
    return summary if isinstance(summary, dict) else None


def quality_reason(version) -> str | None:
    """Why a version has no per-frame quality file, in words for the page; None while it is not finished."""
    if version.status != MotionVersion.Status.DONE:
        return None
    if version.source == MotionVersion.Source.MANUAL:
        return "This version is a manual edit, which has no measurement of its own."
    quality = _quality_metrics(version)
    if quality.get("stored") is False:
        return f"The quality data was not stored: {quality.get('stored_reason') or 'no reason was recorded'}."
    if quality.get("stored") is True:
        return "The quality file could not be found or read in storage."
    return "This version was rendered before quality data was stored."


def _metric(metrics: dict, path: str):
    """The number at a dotted path in a version's metrics, or None when it is missing or not a finite number."""
    node = metrics
    for key in path.split("."):
        if not isinstance(node, dict):
            return None
        node = node.get(key)
    if isinstance(node, bool) or not isinstance(node, (int, float)) or not math.isfinite(node):
        return None
    return node


def calibration_warning(version) -> dict | None:
    """
    Issue #191: a render whose calibration error is over the limit is kept, not failed (D-128). The pipeline flags
    it as metrics calibrate.over_max_error when the cameras' average error is over the limit. The page also warns
    when a single camera is over the limit though the average is not (Gianni, 2026-11-29, "3 a"; website only, the
    pipeline's rule is unchanged). None for a render that is not finished, one within the limit, and one whose
    quality is unknown (a reused calibration file without saved errors). A manual edit, which has no run of its
    own, takes its parent's.

    kind: "mean" (the pipeline's flag) or "camera" (one camera over the limit); mean_px, worst_px: px, None when a
    camera's error is not a number; worst_camera: the worst camera's name ("Camera 2 · Left phone"); limit_px: the
    limit the render was judged by (older renders: today's); reused: the render reused an earlier calibration;
    fov_used: a camera without iPhone lens data took its field of view from More settings (None: not recorded).
    """
    from mocap_pipeline import config

    if version.status != MotionVersion.Status.DONE:
        return None
    source = version
    if not _calibrate_metrics(version) and version.calibration is None and version.parent is not None:
        source = version.parent
    calibrate = _calibrate_metrics(source)
    errors = calibrate.get("reprojection_error_px")
    flag = calibrate.get("over_max_error")
    limit = calibrate.get("max_error_px")
    if not (_is_number(limit) and limit >= 0):
        limit = config.CALIB_MAX_ERROR_PX
    if not calibrate:
        # no run metrics (a metrics file that could not be read): the calibration keeps the same errors
        stored = source.calibration if isinstance(source.calibration, dict) else {}
        errors = stored.get("reprojection_error_px")
        flag = None
    # in camera-slot order, as the calibration lists its cameras (the camera list does the same, view_cameras.py):
    # the errors are a JSON object, and PostgreSQL's jsonb does not keep the order of an object's keys
    order = _camera_order(version.calibration if isinstance(version.calibration, dict) else source.calibration)
    if isinstance(errors, dict) and order and set(order) >= set(errors):
        values = [errors.get(camera_id) for camera_id in order]
    else:
        values = list(errors.values()) if isinstance(errors, dict) else []
    numbers = [e for e in values if _is_number(e)] if values and all(_is_number(e) for e in values) else []
    if flag is None and numbers:
        flag = sum(numbers) / len(numbers) > limit
    one_camera = bool(numbers) and max(numbers) > limit
    if flag is not True and not one_camera:
        return None
    worst_camera = None
    if numbers:
        labels = camera_labels(version.motion, len(numbers))
        worst_camera = labels[numbers.index(max(numbers))]
    types = calibrate.get("camera_types")
    kinds = list(types.values()) if isinstance(types, dict) else []
    settings = normalised(source.settings)
    return {
        "kind": "mean" if flag is True else "camera",
        "mean_px": sum(numbers) / len(numbers) if numbers else None,
        "worst_px": max(numbers) if numbers else None,
        "worst_camera": worst_camera,
        "limit_px": float(limit),
        "reused": bool(settings.get("calibration_from")),
        "fov_used": any(k != "iphone" for k in kinds) if kinds else None,
    }


def _camera_order(calibration) -> list[str]:
    """The calibration's camera ids in camera-slot order (rendering.py saves them so), or [] when it has none."""
    cameras = calibration.get("cameras") if isinstance(calibration, dict) else None
    if not isinstance(cameras, list):
        return []
    return [str(c.get("camera_id")) for c in cameras if isinstance(c, dict) and c.get("camera_id") is not None]


def _is_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _calibrate_metrics(version) -> dict:
    """The run's "calibrate" metrics, or an empty dict."""
    metrics = version.metrics
    calibrate = metrics.get("calibrate") if isinstance(metrics, dict) else None
    return calibrate if isinstance(calibrate, dict) else {}


def glance(version) -> dict | None:
    """
    The desktop tester's "at a glance" numbers for a version (desktop/src/shared/metrics.ts, summarise), taken
    from the metrics the pipeline wrote. Only these numbers go to the page: the metrics also hold file names.
    None when the version has no metrics; each number is None when the run did not record it.
    """
    metrics = version.metrics
    if not isinstance(metrics, dict):
        return None
    calibration = metrics.get("calibrate", {}).get("reprojection_error_px") if isinstance(
        metrics.get("calibrate"), dict) else None
    errors = [v for v in calibration.values()
              if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)] if isinstance(
        calibration, dict) else []
    bone = _metric(metrics, "rig.bone_lengths.mean_std_m")
    missing = _metric(metrics, "pose_final.missing_fraction")
    upright = _metric(metrics, "scale.upright_frames")
    return {
        "calibration_worst_px": max(errors) if errors else None,
        "triangulation_mean_px": _metric(metrics, "triangulate.mean_reprojection_px"),
        "bone_spread_mm": None if bone is None else bone * 1000,
        "missing_percent": None if missing is None else missing * 100,
        "upright_frames": None if upright is None else int(upright),
        "total_s": _metric(metrics, "timing.total_s"),
    }


class MotionCompareView(OneMotionMixin, APIView):
    """
    GET: one row per finished render of the motion, oldest first, for the "Compare versions" table (SPEC-wave2.md
    item 8, issue #240): its pose model, settings and at-a-glance numbers (glance), which the page grades as the
    results do. Only those numbers are read out of each render's metrics.
    """

    def get(self, request, motion_uuid):
        motion = self.get_motion()
        versions = (
            motion.versions.filter(status=MotionVersion.Status.DONE, source=MotionVersion.Source.PIPELINE)
            .only("uuid", "number", "pose_model", "settings", "metrics", "created_at", "motion")
            .order_by("number")
        )
        return Response([
            {
                "uuid": str(v.uuid),
                "number": v.number,
                "pose_model": v.pose_model,
                "settings": normalised(v.settings),
                "glance": glance(v),
            }
            for v in versions
        ])


def points2d_reason(version) -> str | None:
    """Why a finished version has no 2D points file, in words for the page; None while it is not finished."""
    if version.status != MotionVersion.Status.DONE:
        return None
    if version.source == MotionVersion.Source.MANUAL:
        return "This version is a manual edit, which has no camera points of its own."
    metrics = version.metrics if isinstance(version.metrics, dict) else {}
    note = metrics.get("points2d") if isinstance(metrics.get("points2d"), dict) else {}
    if note.get("stored") is False:
        return f"The camera points were not stored: {note.get('stored_reason') or 'no reason was recorded'}."
    if note.get("stored") is True:
        return "The camera points file could not be found or read in storage."
    return "This version was rendered before camera points were stored."


def video_cameras(motion) -> dict:
    """
    camera id -> the recording whose video it is, for the 2D view: the pipeline names each camera after its video's
    file name without the extension (IMG_5624), and lists them in its own order, so they are matched by name. A
    name two recordings share matches neither.
    """
    links = list(motion.motion_recordings.select_related("recording").order_by("camera_slot"))
    by_stem: dict[str, list] = {}
    for link in links:
        by_stem.setdefault(Path(link.recording.video.name).stem, []).append(link)
    return {
        stem: {"recording": str(link.recording.uuid), "slot": link.camera_slot,
               "label": f"Camera {link.camera_slot + 1} · {link.recording.name}" if link.recording.name
               else f"Camera {link.camera_slot + 1}"}
        for stem, (link, *others) in by_stem.items() if not others
    }


class MotionVersionResultsView(OneMotionMixin, APIView):
    """
    GET: what the take results view needs about one version besides its skeleton: status and
    progress, the cameras (where each stood, which way it faced, how good its calibration was),
    and the table of skeleton joints to the measured joints they are made from. Answers 200 for
    any version of the user's motion, whatever its status, so the page reads every state from
    one call; 404 for an unknown version or someone else's motion.
    """

    def get(self, request, motion_uuid, number):
        # imported here, like rendering.py: the pipeline is only needed for this answer
        from mocap_pipeline import config
        from mocap_pipeline.joints import RIG_JOINT_SOURCES
        from mocap_pipeline.view_cameras import cameras_for_view

        motion = self.get_motion()
        version = get_object_or_404(MotionVersion, motion=motion, number=number)

        cameras, problem = None, None
        if version.status == MotionVersion.Status.DONE:
            # a manual edit keeps no calibration of its own and reads its parent's (models.py)
            calibration = version.calibration
            if calibration is None and version.parent is not None:
                calibration = version.parent.calibration
            view = cameras_for_view(calibration)
            cameras, problem = view["cameras"], view["problem"]
            if cameras is not None:
                for camera, label in zip(cameras, camera_labels(motion, len(cameras))):
                    camera["label"] = label

        # a render that recorded "not stored" never shows a file, even one that somehow remained
        points_note = _quality_metrics_like(version, "points2d")
        has_points2d = (version.status == MotionVersion.Status.DONE and points_note.get("stored") is not False
                        and points_files.exists(version))
        has_quality = (version.status == MotionVersion.Status.DONE
                       and _quality_metrics(version).get("stored") is not False
                       and quality_files.exists(version))

        return Response({
            "number": version.number,
            "status": version.status,
            "stage": version.stage,
            "stage_label": version.get_stage_display() if version.stage else None,
            "error": website_words(version.error),
            # what "More settings" chose for this render (render_settings.py)
            "settings": normalised(version.settings),
            "fps": version.fps,
            "frame_count": version.frame_count,
            "duration_s": version.duration_s,
            "cameras": cameras,
            "cameras_problem": problem,
            "calibration_good_px": config.CALIB_GOOD_PX,
            # the joint colour cut-offs (good under, bad over), the same numbers the quality file carries
            "thresholds_px": {"good": config.QUALITY_GOOD_PX, "bad": config.QUALITY_BAD_PX},
            # per-frame quality is a file beside the version, not a database field (quality_files.py)
            "has_quality": has_quality,
            "quality_reason": None if has_quality else quality_reason(version),
            # the whole-take table's numbers, which the pipeline keeps in metrics (quality.summary)
            "quality_summary": quality_summary(version),
            # the desktop's "at a glance" numbers; the page grades them with the desktop's thresholds
            "glance": glance(version) if version.status == MotionVersion.Status.DONE else None,
            # a finished render whose calibration error is over the limit (issue #191); None otherwise
            "calibration_warning": calibration_warning(version),
            # the per-camera 2D view's points (points_files.py) and which recording each camera's video is
            "has_points2d": has_points2d,
            "points2d_reason": None if has_points2d else points2d_reason(version),
            "video_cameras": video_cameras(motion) if has_points2d else {},
            "rig_sources": {joint: list(sources) for joint, sources in RIG_JOINT_SOURCES.items()},
        })


class MotionVersionPoints2dView(OneMotionMixin, APIView):
    """
    GET: the per-camera 2D points of one finished version (points_files.py), as JSON. Stored gzip-compressed, so
    sent as it is with Content-Encoding: gzip. 404 when the version has none.
    """

    def get(self, request, motion_uuid, number):
        version = get_object_or_404(MotionVersion, motion=self.get_motion(), number=number)
        servable = (version.status == MotionVersion.Status.DONE
                    and _quality_metrics_like(version, "points2d").get("stored") is not False)
        body = points_files.read(version) if servable else None
        if body is None:
            raise NotFound("This version has no camera points.")
        response = HttpResponse(body, content_type="application/json")
        response["Content-Encoding"] = "gzip"
        return response


class MotionVersionQualityView(OneMotionMixin, APIView):
    """
    GET: the per-frame quality file of one finished version (quality_files.py), as JSON. The
    stored bytes are already gzip-compressed, so they are sent as they are with
    Content-Encoding: gzip and the browser unpacks them. 404 when the version has none.
    """

    def get(self, request, motion_uuid, number):
        version = get_object_or_404(MotionVersion, motion=self.get_motion(), number=number)
        servable = (version.status == MotionVersion.Status.DONE
                    and _quality_metrics(version).get("stored") is not False)
        body = quality_files.read(version) if servable else None
        if body is None:
            raise NotFound("This version has no quality file.")

        response = HttpResponse(body, content_type="application/json")
        response["Content-Encoding"] = "gzip"
        return response


# format -> (file extension, content type)
EXPORT_FORMATS = {
    "bvh": ("bvh", "text/plain; charset=utf-8"),
    "json": ("json", "application/json"),
    "csv": ("csv", "text/csv; charset=utf-8"),
}


def in_joint_order(frames):
    """
    The out3d frames with each frame's joints in the pipeline's order (the 33 MediaPipe
    joints, mocap_pipeline.joints.MEDIAPIPE_JOINTS), then any other names in the order
    they were stored. The pipeline writes that order (io.save_pose3d_json), but PostgreSQL,
    the production database, stores a JSONField as jsonb, which does not keep the order of
    object keys, so the order has to be put back here.
    """
    known = set(MEDIAPIPE_JOINTS)
    ordered = []
    for frame in frames:
        landmarks = frame["landmarks"]
        joints = [name for name in MEDIAPIPE_JOINTS if name in landmarks]
        joints += [name for name in landmarks if name not in known]
        ordered.append({**frame, "landmarks": {name: landmarks[name] for name in joints}})

    return ordered


def out3d_as_csv(frames) -> str:
    """
    The pipeline's out3d.json frames as a table: one row per frame, the time in seconds
    from the clap, then x, y and z in metres for each joint in the pipeline's order (the
    33 MediaPipe joints, in_joint_order), with empty cells where no camera saw a joint.
    """
    frames = in_joint_order(frames)
    seen = {name for frame in frames for name in frame["landmarks"]}
    # every name any frame has, in the pipeline's order, so one that a frame lacks keeps its place
    joints = [name for name in MEDIAPIPE_JOINTS if name in seen]
    joints += sorted(seen - set(MEDIAPIPE_JOINTS))

    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(["t"] + [f"{name}_{axis}" for name in joints for axis in "xyz"])
    for frame in frames:
        row = [frame["t"]]
        for name in joints:
            point = frame["landmarks"].get(name)
            row += ["", "", ""] if point is None else [point["x"], point["y"], point["z"]]
        writer.writerow(row)

    return out.getvalue()


class MotionVersionExportView(OneMotionMixin, APIView):
    """
    GET: one finished version of the motion as a file to download, in the format named in
    the URL: bvh (the skeleton animation the viewer plays), json (the 3D joints the
    pipeline wrote) or csv (those joints as a table, out3d_as_csv). The file is named after
    the motion and the version, e.g. walk-v2.bvh.

    The format is a path segment, not ?format=: REST framework reads ?format= itself to
    pick a renderer and answers 404 for any it doesn't have.
    """

    def get(self, request, motion_uuid, number, file_format):
        if file_format not in EXPORT_FORMATS:
            raise ParseError(f"Unknown format '{file_format}'. Choose bvh, json or csv.")
        version = get_object_or_404(MotionVersion, motion=self.get_motion(), number=number)
        if version.status == MotionVersion.Status.FAILED:
            raise NotFound("This version failed, so it has nothing to export.")
        if version.status == MotionVersion.Status.CANCELLED:
            raise NotFound("This render was cancelled, so it has nothing to export.")
        if version.status != MotionVersion.Status.DONE:
            raise NotFound("This version is still processing; it can be exported once it is done.")

        if file_format == "bvh":
            body = version.bvh
        elif version.out3d is None:
            body = ""
        elif file_format == "json":
            body = json.dumps(in_joint_order(version.out3d))
        else:
            body = out3d_as_csv(version.out3d)
        if not body:
            raise NotFound(f"This version has no {file_format.upper()} data.")

        extension, content_type = EXPORT_FORMATS[file_format]
        filename = f"{slugify(version.motion.name) or 'motion'}-v{version.number}.{extension}"
        response = HttpResponse(body, content_type=content_type)
        response["Content-Disposition"] = f'attachment; filename="{filename}"'

        return response
