import mimetypes
import re
from urllib.parse import quote

from django.conf import settings
from django.db import transaction
from django.http import FileResponse, Http404, HttpResponse, StreamingHttpResponse
from rest_framework import generics
from rest_framework.permissions import IsAuthenticated

from .models import Performer, Recording
from .serializers import PerformerSerializer, RecordingSerializer, RecordingUploadSerializer
from .video import read_video

# "bytes=start-end", "bytes=start-" or "bytes=-suffix"; several ranges at once are not supported
RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
CHUNK_SIZE = 64 * 1024


def _read_chunks(handle, length):
    try:
        remaining = length
        while remaining > 0:
            data = handle.read(min(CHUNK_SIZE, remaining))
            if not data:
                break
            remaining -= len(data)
            yield data
    finally:
        handle.close()


def _video_response(video, range_header, content_type):
    """
    The file, or the part of it the Range header asks for (206), so the browser can seek in a video.
    Used when Django serves the file itself (development); production hands the file to nginx.
    """
    size = video.size
    start, end, status = 0, size - 1, 200

    match = RANGE_RE.match((range_header or "").strip())
    if match and (match.group(1) or match.group(2)):
        first, last = match.groups()
        if first == "":
            start = max(0, size - int(last))
        else:
            start = int(first)
            end = min(int(last), size - 1) if last else size - 1
        if start > end or start >= size:
            response = HttpResponse(status=416)
            response["Content-Range"] = f"bytes */{size}"
            return response
        status = 206

    handle = video.open("rb")
    handle.seek(start)
    length = end - start + 1
    response = StreamingHttpResponse(_read_chunks(handle, length), status=status, content_type=content_type)
    response["Accept-Ranges"] = "bytes"
    response["Content-Length"] = str(length)
    if status == 206:
        response["Content-Range"] = f"bytes {start}-{end}/{size}"

    return response


class OwnRecordingsMixin:
    """Only logged-in users, and only their own recordings. Anyone else gets 'not found'."""

    permission_classes = [IsAuthenticated]

    def get_queryset(self):
        return Recording.objects.filter(owner=self.request.user).order_by("-created_at")


class WithMotionsMixin(OwnRecordingsMixin):
    """For views that answer with RecordingSerializer, which lists each recording's motions: one query for all."""

    def get_queryset(self):
        return super().get_queryset().prefetch_related("motion_links__motion")


class RecordingListCreateView(WithMotionsMixin, generics.ListCreateAPIView):
    """GET: the logged-in user's recordings. POST: upload one video as a new recording."""

    def get_serializer_class(self):
        return RecordingUploadSerializer if self.request.method == "POST" else RecordingSerializer


class RecordingDetailView(WithMotionsMixin, generics.RetrieveUpdateDestroyAPIView):
    """
    GET, PATCH (name, lens settings, performer) and DELETE for one of the logged-in user's recordings. DELETE
    also removes its video and preview from storage, which frees the plan's space, and takes it out of the
    motions that use it. Refused (409), naming them, while a motion with renders uses it: those renders were
    made from this video and the motion's recordings are locked (SPEC-wave2.md item 1).
    """

    serializer_class = RecordingSerializer
    lookup_field = "uuid"

    def destroy(self, request, *args, **kwargs):
        # imported here: the motions app imports this one
        from motionboxpro.apps.motions.views import Conflict, lock_user

        with transaction.atomic():
            lock_user(request.user)
            recording = self.get_object()
            rendered = sorted(
                {link.motion.name or "Untitled motion" for link in recording.motion_links.all() if link.motion.versions.exists()}
            )
            if rendered:
                names = ", ".join(f'"{name}"' for name in rendered)
                raise Conflict(
                    f"This recording is used by {names}, which {'has' if len(rendered) == 1 else 'have'} renders. "
                    "Delete those renders (or the motion) first."
                )
            files = [f for f in (recording.video, recording.thumbnail) if f]
            recording.delete()
            # the files go only once the delete is committed, so a rolled-back delete keeps them
            for f in files:
                transaction.on_commit(lambda f=f: f.storage.delete(f.name))

        return HttpResponse(status=204)


class RecordingVideoView(OwnRecordingsMixin, generics.GenericAPIView):
    """The video file of one of the logged-in user's recordings. Served through the API, not as a public media file."""

    lookup_field = "uuid"

    def get(self, request, *args, **kwargs):
        # get_object has already checked that the logged-in user owns this recording
        recording = self.get_object()
        content_type = mimetypes.guess_type(recording.video.name)[0] or "application/octet-stream"

        if settings.MEDIA_ACCEL_PREFIX:
            # nginx answers from its internal location, so the file is never read by a Python worker.
            # The name is URL-quoted: uploaded file names can contain spaces and non-ASCII characters.
            response = HttpResponse(content_type=content_type)
            response["X-Accel-Redirect"] = f"{settings.MEDIA_ACCEL_PREFIX}/{quote(recording.video.name)}"
            return response

        return _video_response(recording.video, request.headers.get("Range"), content_type)


class RecordingThumbnailView(OwnRecordingsMixin, generics.GenericAPIView):
    """The preview image of one of the logged-in user's recordings."""

    lookup_field = "uuid"

    def get(self, request, *args, **kwargs):
        recording = self.get_object()
        if not recording.thumbnail:
            # TEMPORARY: recordings uploaded before previews existed get one the first time they are shown
            try:
                read_video(recording)
            except ValueError:
                raise Http404


        return FileResponse(recording.thumbnail.open("rb"), content_type="image/jpeg")


class PerformerListCreateView(generics.ListCreateAPIView):
    """The logged-in user's performers. POST adds one to their list."""

    permission_classes = [IsAuthenticated]
    serializer_class = PerformerSerializer

    def get_queryset(self):
        return Performer.objects.filter(owner=self.request.user).order_by("full_name")


class PerformerDetailView(generics.RetrieveUpdateAPIView):
    """One of the logged-in user's performers: view and edit. Anyone else's gets 'not found'."""

    permission_classes = [IsAuthenticated]
    serializer_class = PerformerSerializer

    def get_queryset(self):
        return Performer.objects.filter(owner=self.request.user)
