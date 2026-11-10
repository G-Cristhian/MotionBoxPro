from django.db import transaction
from django.http import HttpResponse
from django.shortcuts import get_object_or_404
from rest_framework import generics
from rest_framework.exceptions import NotFound
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from . import quality_files
from .models import Motion, MotionVersion
from .rendering import start_render
from .serializers import (
    MotionProjectAddSerializer,
    MotionRecordingsSetSerializer,
    MotionSerializer,
    StartRenderingSerializer,
)


class OwnMotionsMixin:
    """Only logged-in users, and only their own motions. Anyone else gets 'not found'."""

    permission_classes = [IsAuthenticated]
    serializer_class = MotionSerializer

    def get_queryset(self):
        return Motion.objects.filter(owner=self.request.user).order_by("-created_at")


class MotionListCreateView(OwnMotionsMixin, generics.ListCreateAPIView):
    """GET: the logged-in user's motions, newest first. POST: create a motion, optionally in one of their projects."""


class MotionDetailView(OwnMotionsMixin, generics.RetrieveAPIView):
    """GET one of the logged-in user's motions, with its projects, cameras, performers and versions."""

    lookup_field = "uuid"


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
    """PUT: set the recordings the motion uses, two to four. Returns the motion."""

    serializer_class = MotionRecordingsSetSerializer

    def put(self, request, *args, **kwargs):
        motion = self.get_motion()
        serializer = self.get_serializer(motion, data=request.data)
        serializer.is_valid(raise_exception=True)
        serializer.save()

        return Response(MotionSerializer(motion, context={"request": request}).data)


class MotionProjectCreateView(OneMotionMixin, generics.CreateAPIView):
    """POST: put the motion into one of the logged-in user's projects. A motion can be in several."""

    serializer_class = MotionProjectAddSerializer


class StartRenderingView(OneMotionMixin, APIView):
    """
    POST: render the motion as a new version, in the background. Answers at once with the
    motion; the new version's status says how the render is going.
    """

    def post(self, request, motion_uuid):
        motion = self.get_motion()
        serializer = StartRenderingSerializer(data=request.data, context={"request": request, "motion": motion})
        serializer.is_valid(raise_exception=True)
        version = serializer.save()
        # the render starts only once the version is in the database
        transaction.on_commit(lambda: start_render(version.pk))

        return Response(MotionSerializer(motion, context={"request": request}).data, status=202)


class MotionVersionBvhView(OneMotionMixin, APIView):
    """GET: the skeleton animation (.bvh) of one finished version of the motion, as text."""

    def get(self, request, motion_uuid, number):
        version = get_object_or_404(MotionVersion, motion=self.get_motion(), number=number)
        if version.status != MotionVersion.Status.DONE:
            raise NotFound("This version has no skeleton yet.")

        return HttpResponse(version.bvh, content_type="text/plain; charset=utf-8")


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
        has_quality = (version.status == MotionVersion.Status.DONE
                       and _quality_metrics(version).get("stored") is not False
                       and quality_files.exists(version))

        return Response({
            "number": version.number,
            "status": version.status,
            "stage": version.stage,
            "stage_label": version.get_stage_display() if version.stage else None,
            "error": version.error,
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
            "rig_sources": {joint: list(sources) for joint, sources in RIG_JOINT_SOURCES.items()},
        })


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
