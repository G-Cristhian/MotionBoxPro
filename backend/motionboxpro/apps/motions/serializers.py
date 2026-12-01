from django.db import transaction
from django.db.models import Case, Max, TextField, Value, When
from django.db.models.functions import Right
from rest_framework import serializers
from rest_framework.exceptions import NotFound

from motionboxpro.apps.projects.models import Project, ProjectMotion
from motionboxpro.apps.recordings.models import Performer, Recording

from .models import Motion, MotionRecording, MotionVersion
from .render_settings import RenderSettingsSerializer, normalised
from .website_words import website_words
from .rendering import ERROR_LIMIT, LOG_TAIL_WINDOW, cap, fail_stale_renders, log_tail, path_replacements, remove_paths

# Camera slots run 0 to 3, so a motion has at most four cameras (see MotionRecording.camera_slot)
MIN_CAMERAS = 2
MAX_CAMERAS = 4

# How many renders one user can have waiting or running at once, across their motions, so one
# user can't fill the line. Arbitrary, not from any measurement. How many renders run at once on
# the whole server is decided by its free memory (rendering.start_next_renders).
MAX_RENDERS_PER_USER = 2


def performer_data(performer):
    if performer is None:
        return None

    return {"id": performer.pk, "full_name": performer.full_name, "height_m": performer.height_m}




class MotionSerializer(serializers.ModelSerializer):
    """
    A motion in the logged-in user's list. It can go into one of the user's projects when
    created, or none; it can be in several projects, listed in `projects`. Its cameras
    (`recordings`) come from the recordings it uses. Its performer, one for every camera, is the motion's
    own (`performer`, or `performer_height` without one); renders take that height (`render_height`).
    """

    # Optional: the project to put the new motion in, by its public id (only the user's own projects, see __init__)
    project = serializers.SlugRelatedField(
        slug_field="uuid",
        queryset=Project.objects.none(),
        write_only=True,
        required=False,
        allow_null=True,
    )
    projects = serializers.SerializerMethodField()
    status = serializers.CharField(read_only=True)
    recording_count = serializers.IntegerField(read_only=True)
    recordings = serializers.SerializerMethodField()
    performers = serializers.SerializerMethodField()
    performer = serializers.SerializerMethodField()
    render_height = serializers.SerializerMethodField()
    versions = serializers.SerializerMethodField()

    class Meta:
        model = Motion
        fields = (
            "uuid",
            "name",
            "project",
            "projects",
            "status",
            "recording_count",
            "recordings",
            "performers",
            "performer",
            "performer_height",
            "render_height",
            "versions",
            "created_at",
            "updated_at",
        )
        # the performer is set with MotionPerformerSerializer (PUT .../performer/), so both are read-only here
        read_only_fields = ("uuid", "performer_height", "created_at", "updated_at")

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        request = self.context.get("request")
        if request is not None and request.user.is_authenticated:
            self.fields["project"].queryset = Project.objects.filter(owner=request.user)

    def _camera_links(self, obj):
        return obj.motion_recordings.select_related("recording__performer").order_by("camera_slot")

    def get_projects(self, obj):
        links = obj.project_links.select_related("project").order_by("project__name")

        return [{"uuid": str(link.project.uuid), "name": link.project.name} for link in links]

    def get_recordings(self, obj):
        # uuid is the link's (the camera's); recording is the recording's own
        return [
            {
                "uuid": str(link.uuid),
                "recording": str(link.recording.uuid),
                "name": link.recording.name,
                "camera_slot": link.camera_slot,
                "width": link.recording.width,
                "height": link.recording.height,
                "fps": link.recording.fps,
                "duration_s": link.recording.duration_s,
                # no performer per camera: the motion has one for all (MotionSerializer.performer; scan 2, F4)
            }
            for link in self._camera_links(obj)
        ]

    def get_performers(self, obj):
        # kept for older pages: the motion's one performer, as a list
        return [performer_data(obj.performer)] if obj.performer is not None else []

    def get_performer(self, obj):
        return performer_data(obj.performer)

    def get_render_height(self, obj):
        height = obj.effective_height
        return None if height is None else {"height_m": height}

    def get_versions(self, obj):
        # this runs on every motion list and every 2-second poll: the large outputs are not read, and of a
        # failed version's log only the end, which is all log_tail looks at (one character more says it was cut).
        # The motion list shows no log lines, so it reads no log at all (MotionListCreateView sets "list")
        with_tail = not self.context.get("list")
        versions = obj.versions.order_by("number").defer("out3d", "bvh", "calibration", "metrics", "log")
        if with_tail:
            versions = versions.annotate(
                log_end=Case(
                    When(status=MotionVersion.Status.FAILED, then=Right("log", LOG_TAIL_WINDOW + 1)),
                    default=Value(""),
                    output_field=TextField(),
                )
            )
        versions = list(versions)
        # a version waiting for a render slot gets its place in the server-wide line, 1 = next to start.
        # The line is only read when this motion has a version in it
        line = []
        if any(v.waiting_for_slot for v in versions):
            line = list(
                MotionVersion.objects.filter(status=MotionVersion.Status.QUEUED, waiting_for_slot=True)
                .order_by("created_at", "pk")
                .values_list("pk", flat=True)
            )

        # a failed version also shows the last lines the pipeline printed, without server paths or tracebacks
        replacements = None
        result = []
        for v in versions:
            error, tail = v.error, []
            if v.status == MotionVersion.Status.FAILED:
                if replacements is None:
                    replacements = path_replacements(v)
                # renders saved before paths were removed (rendering.py) are cleaned here too
                # and the pipeline's command-line advice in website words (website_words.py)
                error = cap(website_words(remove_paths(v.error, replacements)), ERROR_LIMIT)
                if with_tail:
                    tail = log_tail(v.log_end or "", replacements)
            result.append(
                {
                    "uuid": str(v.uuid),
                    "number": v.number,
                    "source": v.source,
                    "label": v.label,
                    "pose_model": v.pose_model,
                    # what "More settings" chose (render_settings.py); the defaults for older renders
                    "settings": normalised(v.settings),
                    # the performer height the render used (fix plan item 8: a rerun uses the current one)
                    "height_m": v.height_m,
                    "status": v.status,
                    # how far a render has got, live while it runs and kept after (rendering._beat)
                    "stage": v.stage,
                    "stage_label": v.get_stage_display() if v.stage else None,
                    "progress": v.progress,
                    # Cancel was pressed; a running render stops within a few seconds (rendering.cancel_render)
                    "cancel_requested": v.cancel_requested_at is not None,
                    "error": error,
                    "log_tail": tail,
                    "fps": v.fps,
                    "frame_count": v.frame_count,
                    "duration_s": v.duration_s,
                    "created_at": v.created_at.isoformat(),
                    "queue_position": line.index(v.pk) + 1 if v.pk in line else None,
                }
            )
        return result

    def create(self, validated_data):
        project = validated_data.pop("project", None)
        validated_data["owner"] = self.context["request"].user

        # The motion and its place in the project are saved together, or not at all
        with transaction.atomic():
            motion = super().create(validated_data)
            if project is not None:
                ProjectMotion.objects.create(project=project, motion=motion, order=project.project_motions.count())

        return motion


class MotionRecordingsSetSerializer(serializers.Serializer):
    """
    The whole set of recordings a motion uses: up to four of the logged-in user's. Fewer than
    MIN_CAMERAS is allowed here, so the Recordings page can fill a motion one upload at a time;
    StartRenderingSerializer refuses to render until it has MIN_CAMERAS. Cameras whose recording
    stays keep their slot; new ones take the free slots. The motion is the instance.
    """

    recordings = serializers.ListField(
        child=serializers.UUIDField(),
        min_length=0,
        max_length=MAX_CAMERAS,
        error_messages={"max_length": "A motion can use at most four cameras."},
    )

    def validate_recordings(self, uuids):
        if self.context["motion"].versions.exists():
            raise serializers.ValidationError("This motion already has versions, so its recordings are locked.")
        if len(set(uuids)) != len(uuids):
            raise serializers.ValidationError("A recording can be used only once.")

        found = {r.uuid: r for r in Recording.objects.filter(owner=self.context["request"].user, uuid__in=uuids)}
        if len(found) != len(uuids):
            missing = next(u for u in uuids if u not in found)
            raise serializers.ValidationError(f"Recording {missing} was not found or is not yours.")

        # a recording is a camera of one motion only. Checked for the recordings this change adds, so a motion
        # whose recording is also in another (from before this rule) can still be edited
        motion = self.context["motion"]
        added = [r for r in found.values() if not motion.motion_recordings.filter(recording=r).exists()]
        taken = (
            MotionRecording.objects.filter(recording__in=added)
            .exclude(motion=motion)
            .select_related("recording", "motion")
            .order_by("recording__name")
        )
        if taken:
            names = "; ".join(f'"{link.recording}" is in "{link.motion}"' for link in taken)
            raise serializers.ValidationError(
                f"A recording can be in only one motion: {names}. Take it out of that motion first."
            )

        return [found[u] for u in uuids]

    def update(self, motion, validated_data):
        wanted = validated_data["recordings"]
        wanted_ids = {r.pk for r in wanted}

        with transaction.atomic():
            links = list(motion.motion_recordings.all())
            for link in links:
                if link.recording_id not in wanted_ids:
                    link.delete()

            kept = {link.recording_id: link for link in links if link.recording_id in wanted_ids}
            free_slots = [s for s in range(MAX_CAMERAS) if s not in {link.camera_slot for link in kept.values()}]
            for recording in wanted:
                if recording.pk not in kept:
                    MotionRecording.objects.create(motion=motion, recording=recording, camera_slot=free_slots.pop(0))

        return motion


class MotionRecordingMoveItemSerializer(serializers.Serializer):
    recording = serializers.UUIDField()
    source = serializers.UUIDField(required=False, allow_null=True, default=None)


class MotionRecordingsMoveSerializer(serializers.Serializer):
    """Move a whole selection, including loose recordings, using the set-recordings save path.

    The view holds the user's render lock and one transaction around validation and saving.
    All affected motions are locked in primary-key order before their membership is checked.
    """

    items = MotionRecordingMoveItemSerializer(many=True, allow_empty=False)

    def validate_items(self, items):
        seen = set()
        for item in items:
            if item["recording"] in seen:
                raise serializers.ValidationError(f'Recording {item["recording"]} is listed more than once.')
            seen.add(item["recording"])
        return items

    def _set_recordings(self, motion, uuids, role):
        serializer = MotionRecordingsSetSerializer(
            motion, data={"recordings": uuids}, context={**self.context, "motion": motion},
        )
        if not serializer.is_valid():
            # These UUIDs have already been checked, so this field has flat rule errors.
            message = " ".join(str(error) for error in serializer.errors["recordings"])
            raise serializers.ValidationError({"detail": f'{role} motion "{motion}": {message}'})
        return serializer.save()

    def create(self, validated_data):
        destination_uuid = validated_data["destination_uuid"]
        items = validated_data["items"]
        motion_uuids = {destination_uuid} | {item["source"] for item in items if item["source"] is not None}
        motions = {
            motion.uuid: motion for motion in Motion.objects.filter(
                owner=self.context["request"].user, uuid__in=motion_uuids,
            ).order_by("pk").select_for_update()
        }
        destination = motions.get(destination_uuid)
        if destination is None:
            raise NotFound(f"Destination motion {destination_uuid} was not found or is not yours.")

        removals = {}
        for item in items:
            source_uuid = item["source"]
            if source_uuid is None:
                continue
            source = motions.get(source_uuid)
            if source is None:
                raise NotFound(f"Source motion {source_uuid} was not found or is not yours.")
            if source == destination:
                raise serializers.ValidationError({"detail": "Source and destination motions must be different."})
            if not source.motion_recordings.filter(recording__uuid=item["recording"]).exists():
                raise serializers.ValidationError({
                    "detail": f'Source motion "{source}" does not contain recording {item["recording"]}.',
                })
            removals.setdefault(source_uuid, set()).add(item["recording"])

        # Source removals and destination additions use the same lock, ownership, single-motion,
        # camera-limit and slot rules as PUT recordings/. A later refusal rolls back every removal.
        for source_uuid, recording_uuids in removals.items():
            source = motions[source_uuid]
            remaining = list(source.motion_recordings.exclude(recording__uuid__in=recording_uuids)
                             .values_list("recording__uuid", flat=True))
            self._set_recordings(source, remaining, "Source")

        wanted = list(destination.motion_recordings.values_list("recording__uuid", flat=True))
        wanted.extend(item["recording"] for item in items if item["recording"] not in wanted)
        return self._set_recordings(destination, wanted, "Destination")


class CameraOrderSerializer(serializers.Serializer):
    """
    The order of a motion's cameras (SPEC-wave2.md item 5): the recordings it uses, each once, first the reference
    camera. Only while the motion has no renders, like its recordings. Slots become 0, 1, 2… in that order, so gaps
    left by a camera that was taken out close up. The motion is the instance.
    """

    recordings = serializers.ListField(child=serializers.UUIDField(), min_length=1, max_length=MAX_CAMERAS)

    def validate_recordings(self, uuids):
        motion = self.context["motion"]
        if motion.versions.exists():
            raise serializers.ValidationError("This motion already has versions, so its camera order is locked.")
        links = {link.recording.uuid: link for link in motion.motion_recordings.select_related("recording")}
        if len(set(uuids)) != len(uuids) or set(uuids) != set(links):
            raise serializers.ValidationError("Give each of this motion's recordings once, in the new order.")
        return [links[u] for u in uuids]

    def update(self, motion, validated_data):
        links = validated_data["recordings"]
        with transaction.atomic():
            # two steps, so no two cameras share a slot on the way (unique per motion)
            for i, link in enumerate(links):
                link.camera_slot = 100 + i
                link.save(update_fields=["camera_slot"])
            for i, link in enumerate(links):
                link.camera_slot = i
                link.save(update_fields=["camera_slot"])
        return motion


class MotionProjectAddSerializer(serializers.Serializer):
    """Puts a motion into one of the logged-in user's projects. The motion comes from the view."""

    project = serializers.SlugRelatedField(slug_field="uuid", queryset=Project.objects.none())

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        request = self.context.get("request")
        if request is not None and request.user.is_authenticated:
            self.fields["project"].queryset = Project.objects.filter(owner=request.user)

    def validate_project(self, project):
        motion = self.context["motion"]
        if motion.project_links.filter(project=project).exists():
            raise serializers.ValidationError("The motion is already in this project.")

        return project

    def create(self, validated_data):
        project = validated_data["project"]
        motion = self.context["motion"]

        return ProjectMotion.objects.create(project=project, motion=motion, order=project.project_motions.count())


class MotionRenameSerializer(serializers.ModelSerializer):
    """Gives one of the user's motions a new name (PATCH /motions/<uuid>/). Only the name can change here."""

    class Meta:
        model = Motion
        fields = ("name",)

    def validate_name(self, name):
        # the field already trims; a name of only spaces is refused as blank before this
        return name.strip()


class StartRenderingSerializer(serializers.Serializer):
    """
    Renders the motion as a new version. The motion comes from the view. Checks that the
    motion has enough cameras, that it isn't rendering already, that the user has fewer
    than MAX_RENDERS_PER_USER renders going, and that a height is known; the height is
    what the pipeline needs.
    """

    pose_model = serializers.ChoiceField(choices=MotionVersion.PoseModel.choices, default=MotionVersion.PoseModel.MEDIAPIPE)
    # "More settings" (render_settings.py); left out, the defaults
    settings = serializers.DictField(required=False, default=dict)

    def validate(self, attrs):
        motion = self.context["motion"]
        links = list(motion.motion_recordings.select_related("recording__performer").order_by("camera_slot"))

        checked = RenderSettingsSerializer(data=attrs.get("settings") or {}, context={**self.context, "cameras": len(links)})
        if not checked.is_valid():
            raise serializers.ValidationError({"settings": checked.errors})
        attrs["settings"] = dict(checked.validated_data)

        if len(links) < MIN_CAMERAS:
            raise serializers.ValidationError(f"Add at least {MIN_CAMERAS} recordings to the motion before rendering.")

        # one render per motion, and up to MAX_RENDERS_PER_USER across the user's motions; other users' renders
        # don't count. Renders whose process died are failed first, across the same motions the cap counts,
        # so a dead render on another motion doesn't use up a slot
        fail_stale_renders(MotionVersion.objects.filter(motion__owner=motion.owner))
        busy = MotionVersion.objects.filter(
            motion__owner=motion.owner,
            status__in=[MotionVersion.Status.QUEUED, MotionVersion.Status.RUNNING],
        )
        if busy.filter(motion=motion).exists():
            raise serializers.ValidationError("A render of this motion is still running. Wait until it has finished.")
        if busy.count() >= MAX_RENDERS_PER_USER:
            raise serializers.ValidationError(
                f"You already have {MAX_RENDERS_PER_USER} renders running or waiting. Wait until one has finished."
            )

        height = motion.effective_height
        if height is None:
            raise serializers.ValidationError("Set the performer's height for this motion first.")

        attrs["height_m"] = height

        return attrs

    def create(self, validated_data):
        motion = self.context["motion"]
        # no transaction of its own: StartRenderingView runs the checks and this inside one, holding the
        # user's lock, so no other start can take the same number in between
        # never a number given before, deleted versions included (Motion.last_version_number); the highest
        # existing number counts too, for versions made before the motion remembered it
        last = max(motion.last_version_number, motion.versions.aggregate(last=Max("number"))["last"] or 0)
        motion.last_version_number = last + 1
        motion.save(update_fields=["last_version_number"])

        return MotionVersion.objects.create(
            motion=motion,
            number=last + 1,
            source=MotionVersion.Source.PIPELINE,
            pose_model=validated_data["pose_model"],
            settings=validated_data["settings"],
            height_m=validated_data["height_m"],
            status=MotionVersion.Status.QUEUED,
            # in line until start_next_renders gives it a slot, which it does at once when one is free
            waiting_for_slot=True,
        )


class MotionPerformerSerializer(serializers.Serializer):
    """
    Sets who performs in a motion, for every camera at once: one of the user's performers (by id), or
    none with the motion's own height. With a performer only the performer changes, so the motion's own
    height stays as it was, as a recording's does (RecordingSerializer).
    """

    performer = serializers.PrimaryKeyRelatedField(queryset=Performer.objects.none(), allow_null=True)
    performer_height = serializers.FloatField(required=False, allow_null=True, min_value=1.0, max_value=2.5)

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        request = self.context.get("request")
        if request is not None and request.user.is_authenticated:
            self.fields["performer"].queryset = Performer.objects.filter(owner=request.user)

    def save(self, **kwargs):
        motion = self.context["motion"]
        motion.performer = self.validated_data["performer"]
        fields = ["performer", "updated_at"]
        if motion.performer is None and "performer_height" in self.validated_data:
            motion.performer_height = self.validated_data["performer_height"]
            fields.append("performer_height")
        motion.save(update_fields=fields)

        return motion
