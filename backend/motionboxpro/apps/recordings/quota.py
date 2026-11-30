from motionboxpro.apps.accounts.plans import PLAN_LIMITS, Plan

from .models import Recording


def storage_used_bytes(user) -> int:
    """All the video bytes the user's recordings take up. A file that is missing from disk counts as 0."""
    total = 0
    for recording in Recording.objects.filter(owner=user).only("video"):
        try:
            total += recording.video.size
        except OSError:
            pass

    return total


def plan_status(user) -> dict:
    """The user's plan, its limits and how much of the storage is used. Sizes are in bytes."""
    limits = PLAN_LIMITS[user.plan]

    return {
        "plan": user.plan,
        # the name people see ("Silver"), so the app does not keep its own copy
        "plan_name": Plan(user.plan).label,
        "max_video_bytes": limits["max_video_bytes"],
        "storage_bytes": limits["storage_bytes"],
        "storage_used_bytes": storage_used_bytes(user),
    }
