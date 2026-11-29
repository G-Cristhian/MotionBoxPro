"""
A render's settings (SPEC-wave2.md item 3): what the motion page's "More settings" can change before a render,
stored on the render (MotionVersion.settings) and passed to the pipeline's run(). A render started without
settings stores DEFAULTS and calls run() with exactly the arguments it was called with before settings existed
(run_kwargs leaves every default out), so its result is the same.

    smoother        "savgol" (the pipeline's default) or "butterworth"
    clap_loudness   1.0 "Normal", 0.7 "Quiet", 0.5 "Very quiet" (named without the sound, as on the page): multiplies
                    how loud the clap or chirp must be
                    (run()'s clap_threshold)
    clap_times      None: each clap is found from the video's sound (the default); or one time in seconds per
                    camera, in camera order
    fov             None, or one horizontal field of view in degrees per camera, in camera order; None for a camera
                    keeps the pipeline's default. Used only for cameras without iPhone lens data
    sync_signal     "clap" (default) or "chirp" (the played sweep, stage2_reconstruct/chirp.py)
    calibration_from  None: a new calibration (default); or the uuid of an earlier finished render whose stored
                    calibration is reused: one of the user's, with the same number of cameras and the same video size
                    camera by camera (matching_calibrations; Gianni, 2026-11-28: "4a")
    calibration_from_label  set by the server with calibration_from, for the results: '"Arm raise" version 5'
"""
from __future__ import annotations

from rest_framework import serializers

SMOOTHERS = ("savgol", "butterworth")
CLAP_LOUDNESS = {1.0: "Normal", 0.7: "Quiet", 0.5: "Very quiet"}
SYNC_SIGNALS = ("clap", "chirp")
MIN_FOV_DEG, MAX_FOV_DEG = 30.0, 120.0
# a clap later than this in a video is a typing mistake; phones' takes are minutes long at most
MAX_CLAP_TIME_S = 600.0

DEFAULTS: dict = {
    "smoother": "savgol",
    "clap_loudness": 1.0,
    "clap_times": None,
    "fov": None,
    "sync_signal": "clap",
    "calibration_from": None,
    "calibration_from_label": None,
}


def camera_sizes(motion) -> list[tuple]:
    """The motion's video sizes (width, height) in camera order; None for a size the server does not know."""
    return [
        (link.recording.width, link.recording.height) if link.recording.width and link.recording.height else None
        for link in motion.motion_recordings.select_related("recording").order_by("camera_slot")
    ]


def _cameras(motion) -> list:
    return list(motion.motion_recordings.select_related("recording").order_by("camera_slot"))


def render_height(motion) -> float | None:
    """The height a render of `motion` takes now (StartRenderingSerializer: the first camera with a height)."""
    from .serializers import render_height_link

    link = render_height_link(_cameras(motion))
    return link.recording.effective_height if link else None


def matching_calibrations(motion, user) -> list[tuple]:
    """
    The user's finished renders whose calibration fits `motion`'s cameras, newest first, each as (version,
    why_not): why_not is None when it can be reused, or why not in words. A calibration fits when it has the same
    number of cameras, the same known video size camera by camera, and every recording the two motions share sits in
    the same place (fix plan item 2); one made at another performer height is listed but not usable, since a reused
    calibration keeps the scale it was made with (item 4). Whether the cameras stood in the same places can't be
    known; the page says so.
    """
    from .models import MotionVersion

    links = _cameras(motion)
    want = [(l.recording.width, l.recording.height) if l.recording.width and l.recording.height else None for l in links]
    if not want or None in want:
        return []
    place = {l.recording_id: i for i, l in enumerate(links)}
    height = render_height(motion)
    found = []
    candidates = (
        MotionVersion.objects.filter(motion__owner=user, status=MotionVersion.Status.DONE,
                                     source=MotionVersion.Source.PIPELINE, calibration__isnull=False)
        .select_related("motion")
        .defer("out3d", "bvh", "log")
        .order_by("-created_at")
    )
    seen: dict[int, bool] = {}
    names: dict[int, list[str]] = {}
    for version in candidates:
        if version.motion_id not in seen:
            theirs = _cameras(version.motion)
            sizes = [(l.recording.width, l.recording.height) if l.recording.width and l.recording.height else None
                     for l in theirs]
            same_places = all(place.get(l.recording_id, i) == i for i, l in enumerate(theirs))
            seen[version.motion_id] = sizes == want and same_places
            names[version.motion_id] = [l.recording.name or f"Cam {l.camera_slot + 1}" for l in theirs]
        # the source take's cameras in order, for the list (every version of that motion, not only the first)
        version.motion._camera_names = names[version.motion_id]
        if not seen[version.motion_id]:
            continue
        why_not = None
        if height is not None and version.height_m is not None and abs(version.height_m - height) > 0.005:
            why_not = (f"made at a performer height of {version.height_m:.2f} m, and this render's is {height:.2f} m; "
                       "a reused calibration keeps its scale, so make a new one")
        found.append((version, why_not))
    return found


def calibration_label(version) -> str:
    """How a reused calibration's render is named on the results: '"Arm raise" version 5'."""
    name = version.motion.name or "Untitled motion"
    return f'"{name}" version {version.number}'


def normalised(stored) -> dict:
    """A render's stored settings with every key present: DEFAULTS for a render from before settings existed."""
    result = dict(DEFAULTS)
    if isinstance(stored, dict):
        result.update({key: stored[key] for key in DEFAULTS if key in stored})
    return result


class RenderSettingsSerializer(serializers.Serializer):
    """Checks the settings sent with "Start rendering". `cameras` (in the context) is the motion's camera count."""

    smoother = serializers.ChoiceField(choices=SMOOTHERS, default=DEFAULTS["smoother"])
    clap_loudness = serializers.FloatField(default=DEFAULTS["clap_loudness"])
    clap_times = serializers.ListField(
        child=serializers.FloatField(min_value=0.0, max_value=MAX_CLAP_TIME_S), allow_null=True, required=False,
        default=None,
    )
    fov = serializers.ListField(
        child=serializers.FloatField(min_value=MIN_FOV_DEG, max_value=MAX_FOV_DEG, allow_null=True),
        allow_null=True, required=False, default=None,
    )
    sync_signal = serializers.ChoiceField(choices=SYNC_SIGNALS, default=DEFAULTS["sync_signal"])
    calibration_from = serializers.UUIDField(allow_null=True, required=False, default=None)
    # the recordings, in camera order, that the page filled its per-camera boxes for; checked against the motion's
    # order now and not stored (fix plan item 1). Left out, nothing is checked (older pages, the rerun button)
    cameras = serializers.ListField(child=serializers.UUIDField(), required=False, write_only=True)

    def validate_clap_loudness(self, value):
        if value not in CLAP_LOUDNESS:
            raise serializers.ValidationError(
                "Choose one of " + ", ".join(f"{k} ({v})" for k, v in CLAP_LOUDNESS.items()) + "."
            )
        return value

    def _per_camera(self, values, what):
        cameras = self.context["cameras"]
        if values is not None and len(values) != cameras:
            raise serializers.ValidationError(f"Give one {what} per camera ({cameras}), or none.")
        return values

    def validate_clap_times(self, values):
        return self._per_camera(values, "clap time")

    def validate_fov(self, values):
        values = self._per_camera(values, "field of view")
        # all empty is the same as none given
        return None if values is not None and all(v is None for v in values) else values

    def validate(self, attrs):
        attrs = super().validate(attrs)
        motion = self.context.get("motion")
        links = list(motion.motion_recordings.select_related("recording").order_by("camera_slot")) if motion else []
        filled_for = attrs.pop("cameras", None)
        if filled_for is not None and [str(u) for u in filled_for] != [str(l.recording.uuid) for l in links]:
            raise serializers.ValidationError({"cameras": (
                "The cameras of this motion changed since the page was filled in (a camera was moved, added or "
                "removed). Check the typed times and fields of view under \"More settings\" and start again."
            )})
        # a typed clap time at or past the end of its video would only fail the render after detection (item 12).
        # The video check says so in its answer instead (video_check._use_typed_times), so the rest still comes back
        sound = "chirp" if attrs.get("sync_signal") == "chirp" else "clap"
        for t, link in zip(attrs.get("clap_times") or [], links):
            length = link.recording.duration_s
            if length and t >= length and not self.context.get("for_check"):
                raise serializers.ValidationError({"clap_times": (
                    f"Cam {link.camera_slot + 1}'s {sound} time ({t:g} s) is at or past the end of its video "
                    f"({length:.1f} s long)."
                )})
        attrs["calibration_from_label"] = None
        chosen = attrs.get("calibration_from")
        if chosen is not None:
            match = next((v for v, why_not in matching_calibrations(motion, motion.owner)
                          if str(v.uuid) == str(chosen) and why_not is None), None) if motion else None
            if match is None:
                raise serializers.ValidationError({"calibration_from": (
                    "That calibration can't be reused here (its render is gone, its cameras differ, or it was made at "
                    "another performer height). Choose another under \"More settings\", or make a new calibration."
                )})
            attrs["calibration_from_label"] = calibration_label(match)
        return attrs

    def to_internal_value(self, data):
        value = super().to_internal_value(data)
        if value.get("calibration_from") is not None:
            value["calibration_from"] = str(value["calibration_from"])
        return value


def run_kwargs(settings: dict) -> dict:
    """The run() arguments for these settings, leaving out every one that is the default."""
    from mocap_pipeline import config

    s = normalised(settings)
    kwargs: dict = {}
    if s["smoother"] != DEFAULTS["smoother"]:
        kwargs["smoother"] = s["smoother"]
    if s["clap_loudness"] != DEFAULTS["clap_loudness"]:
        kwargs["clap_threshold"] = float(s["clap_loudness"])
    if s["clap_times"] is not None:
        kwargs["clap_times"] = [float(t) for t in s["clap_times"]]
    if s["fov"] is not None:
        kwargs["fov"] = [config.DEFAULT_HFOV_DEG if v is None else float(v) for v in s["fov"]]
    if s["sync_signal"] != DEFAULTS["sync_signal"]:
        kwargs["sync_signal"] = s["sync_signal"]
    return kwargs
