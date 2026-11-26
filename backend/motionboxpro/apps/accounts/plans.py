"""
The two plans and their limits. Silver is free. Gold is $2.99 a month, but nothing is charged:
the card is only checked for a valid number and expiry date (see serializers.py) and is never stored.
"""

from django.db import models

MB = 1024 * 1024
GB = 1024 * MB

# No video is accepted above this size, whatever the plan
MAX_VIDEO_BYTES = 250 * MB


class Plan(models.TextChoices):
    SILVER = "silver", "Silver"
    GOLD = "gold", "Gold"


# Keyed by the plan's stored value. max_video_bytes: the largest single recording.
# storage_bytes: all the video files one account keeps together.
PLAN_LIMITS = {
    "silver": {"max_video_bytes": 100 * MB, "storage_bytes": 1 * GB},
    "gold": {"max_video_bytes": 250 * MB, "storage_bytes": 5 * GB},
}
