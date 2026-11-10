"""Removes a version's stored files when the version is deleted (PLAN.md 1.5). Connected in apps.py."""

from django.db.models.signals import post_delete
from django.dispatch import receiver

from . import quality_files
from .models import MotionVersion


@receiver(post_delete, sender=MotionVersion, dispatch_uid="motions.delete_version_quality_file")
def delete_version_quality_file(sender, instance, **kwargs):
    # Django sends post_delete for each version, also when its motion is deleted (cascade)
    quality_files.delete(instance)
