from pathlib import Path

from rest_framework import serializers

from motionboxpro.apps.accounts.plans import MAX_VIDEO_BYTES, MB, PLAN_LIMITS, Plan

from .models import Performer, Recording
from .quota import storage_used_bytes
from .video import VIDEO_EXTENSIONS, read_video


def _megabytes(size: int) -> str:
    return f"{size / MB:.0f} MB"


class PerformerSerializer(serializers.ModelSerializer):
    """A performer in the logged-in user's list."""

    class Meta:
        model = Performer
        fields = ("id", "full_name", "email", "phone", "height_m", "created_at")
        read_only_fields = ("id", "created_at")

    def validate_full_name(self, value):
        owner = self.context["request"].user
        same_name = Performer.objects.filter(owner=owner, full_name=value)
        if self.instance is not None:
            same_name = same_name.exclude(pk=self.instance.pk)
        if same_name.exists():
            raise serializers.ValidationError("You already have a performer with this name.")

        return value

    def create(self, validated_data):
        validated_data["owner"] = self.context["request"].user

        return super().create(validated_data)


class RecordingSerializer(serializers.ModelSerializer):
    """What the API returns for a recording. The name, lens settings, performer and height can be changed; the video cannot."""

    # The performer is chosen by id, and only from the logged-in user's own list (see __init__)
    has_thumbnail = serializers.SerializerMethodField()
    # The motions this recording is a camera of (motions.MotionRecording), oldest first, so the
    # recordings list and page can name and link them. Empty when it is in none
    motions = serializers.SerializerMethodField()
    # How many bytes the video takes up, so Home can show what uses the most storage. 0 when the file is missing
    size_bytes = serializers.SerializerMethodField()

    class Meta:
        model = Recording
        fields = (
            "uuid",
            "name",
            "motions",
            "performer",
            "performer_height",
            "lens_source",
            "field_of_view_deg",
            "width",
            "height",
            "fps",
            "duration_s",
            "has_thumbnail",
            "size_bytes",
            "created_at",
        )
        read_only_fields = ("uuid", "width", "height", "fps", "duration_s", "created_at")

    def get_has_thumbnail(self, obj):
        return bool(obj.thumbnail)

    def get_size_bytes(self, obj):
        # the same rule as quota.storage_used_bytes, so these add up to the total on Home
        try:
            return obj.video.size if obj.video else 0
        except OSError:
            return 0

    def get_motions(self, obj):
        # .all() so the list view's prefetch_related("motion_links__motion") is used; sorted here
        links = sorted(obj.motion_links.all(), key=lambda link: (link.motion.created_at, link.motion.pk))

        return [{"uuid": str(link.motion.uuid), "name": link.motion.name} for link in links]

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        request = self.context.get("request")
        if request is not None and request.user.is_authenticated:
            self.fields["performer"].queryset = Performer.objects.filter(owner=request.user)


class RecordingUploadSerializer(serializers.ModelSerializer):
    """Creating a recording: upload one video. The name defaults to the file name, and the video is read at once."""

    has_thumbnail = serializers.SerializerMethodField()

    class Meta:
        model = Recording
        fields = ("uuid", "name", "video", "has_thumbnail", "created_at")
        read_only_fields = ("uuid", "created_at")

    def get_has_thumbnail(self, obj):
        return bool(obj.thumbnail)

    def to_representation(self, instance):
        # The answer has the same shape as a recording read later (RecordingSerializer), so the measured
        # values (duration, size, frame rate) and the motions are there at once, not only after a reload
        return RecordingSerializer(instance, context=self.context).data

    def validate_video(self, video):
        """Checks the file before it is written: type, size for the 250 MB cap and the plan, and room left in the plan's storage."""
        if Path(video.name).suffix.lower() not in VIDEO_EXTENSIONS:
            raise serializers.ValidationError("Only .mov and .mp4 videos are accepted.")
        # Browsers send the type they guess from the file, so only a clearly non-video type is refused
        content_type = video.content_type or ""
        if content_type and not (content_type.startswith("video/") or content_type == "application/octet-stream"):
            raise serializers.ValidationError("This file is not a video.")

        if video.size > MAX_VIDEO_BYTES:
            raise serializers.ValidationError(
                f"Videos can be up to {_megabytes(MAX_VIDEO_BYTES)}. This one is {_megabytes(video.size)}."
            )

        user = self.context["request"].user
        limits = PLAN_LIMITS[user.plan]
        on_silver = user.plan == Plan.SILVER
        if video.size > limits["max_video_bytes"]:
            upgrade = " Switch to Gold for larger recordings." if on_silver else ""
            raise serializers.ValidationError(
                f"{user.get_plan_display()} recordings can be up to "
                f"{_megabytes(limits['max_video_bytes'])}.{upgrade}"
            )

        used = storage_used_bytes(user)
        if used + video.size > limits["storage_bytes"]:
            upgrade = " Switch to Gold for more storage." if on_silver else ""
            raise serializers.ValidationError(
                f"Not enough {user.get_plan_display()} storage left: "
                f"{_megabytes(used)} used of {_megabytes(limits['storage_bytes'])}. "
                f"Delete a recording to make room.{upgrade}"
            )

        return video

    def create(self, validated_data):
        video = validated_data["video"]
        if not validated_data.get("name"):
            validated_data["name"] = Path(video.name).stem[:100]
        validated_data["owner"] = self.context["request"].user

        recording = super().create(validated_data)
        try:
            read_video(recording)
        except ValueError as error:
            recording.video.delete(save=False)
            recording.delete()
            raise serializers.ValidationError({"video": str(error)})

        return recording
