"""
A render's settings (SPEC-wave2.md item 3): what the motion page's "More settings" can change before a render,
stored on the render (MotionVersion.settings) and passed to the pipeline's run(). A render started without
settings stores DEFAULTS and calls run() with exactly the arguments it was called with before settings existed
(run_kwargs leaves every default out), so its result is the same.

    smoother        "savgol" (the pipeline's default) or "butterworth"
    clap_loudness   1.0 "Normal", 0.7 "Quiet clap", 0.5 "Very quiet clap": multiplies how loud the clap must be
                    (run()'s clap_threshold)
    clap_times      None: each clap is found from the video's sound (the default); or one time in seconds per
                    camera, in camera order
    fov             None, or one horizontal field of view in degrees per camera, in camera order; None for a camera
                    keeps the pipeline's default. Used only for cameras without iPhone lens data
    sync_signal     "clap" (default) or "chirp" (the played sweep, stage2_reconstruct/chirp.py)
    calibration_from  None: a new calibration (default); or the uuid of an earlier finished render whose stored
                    calibration is reused (slice 7)
"""
from __future__ import annotations

from rest_framework import serializers

SMOOTHERS = ("savgol", "butterworth")
CLAP_LOUDNESS = {1.0: "Normal", 0.7: "Quiet clap", 0.5: "Very quiet clap"}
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
}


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

    def validate_calibration_from(self, value):
        if value is not None:
            # reusing a calibration comes with slice 7 (SPEC-wave2.md item 7); until then it is refused, not ignored
            raise serializers.ValidationError("Reusing a calibration is not available yet.")
        return value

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
