"""
Removes a version's stored files when the version is deleted (docs/specs/take-results/PLAN.md 1.5). Connected in apps.py.

Known cost (check round 1, finding 4; Gianni, 10 November 2026: accepted for now, to be opened
as its own issue together with the missing delete endpoint): a receiver on MotionVersion stops
Django's fast cascade delete, so deleting a motion loads each version's row, outputs included.
There is no delete endpoint yet; deletes happen in the admin or the shell.
"""

from django.db import transaction
from django.db.models.signals import post_delete
from django.dispatch import receiver

from . import points_files, quality_files
from .models import MotionVersion


@receiver(post_delete, sender=MotionVersion, dispatch_uid="motions.delete_version_quality_file")
def delete_version_quality_file(sender, instance, **kwargs):
    # Django sends post_delete for each version, also when its motion is deleted (cascade). The
    # file goes only once the delete is committed, so a delete that is rolled back keeps it.
    transaction.on_commit(lambda: quality_files.delete(instance))


@receiver(post_delete, sender=MotionVersion, dispatch_uid="motions.delete_version_points_file")
def delete_version_points_file(sender, instance, **kwargs):
    # the per-camera 2D points file (points_files.py), on the same terms as the quality file
    transaction.on_commit(lambda: points_files.delete(instance))
