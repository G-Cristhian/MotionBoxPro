"""
The per-frame quality file kept beside each motion version (PLAN.md 1.1): the pipeline's
out3d.quality.json, trimmed to the joints the skeleton is made from and gzip-compressed, in
Django's default file storage (the one recording videos use) at
motionversion/<version uuid>/out3d.quality.json.gz.

The path is worked out from the version's uuid, so no model field or migration is needed
("2 B", 10 November 2026). Everything that touches the file goes through this module, so the
storage can change in one place. Keep it free of heavy imports: the pipeline's quality module is
imported inside save().
"""

from __future__ import annotations

import gzip
import json
import logging
from pathlib import Path

from django.core.files.base import ContentFile
from django.core.files.storage import default_storage

from motionboxpro.utils.files import file_path

logger = logging.getLogger(__name__)

NAME = "out3d.quality.json.gz"


def path_for(version) -> str:
    """Where this version's quality file is kept, in the repo's <model>/<uuid>/<file> pattern."""
    return file_path(version, NAME)


def save(version, source: Path, frames: int | None) -> str | None:
    """
    Stores the pipeline's quality file at `source` for this version, replacing any earlier one.
    `frames` is the skeleton's frame count; a file for another count is not stored, since the
    page could not line it up with the skeleton. Returns None when stored, or the reason it was
    not. Never raises: a quality problem must not cost the version its skeleton.
    """
    try:
        if not source.exists():
            return "the pipeline did not write a quality file"
        from mocap_pipeline import quality  # imported here: Django loads this module at start-up

        data = json.loads(source.read_text())
        if data.get("format") != quality.FORMAT:
            return f"the quality file has format {data.get('format')!r}, not {quality.FORMAT}"
        if frames is not None and data.get("frames") != frames:
            return f"the quality file has {data.get('frames')} frames but the skeleton has {frames}"
        trimmed = quality.trim_joints(data, quality.SKELETON_SOURCE_JOINTS)
        body = gzip.compress(json.dumps(trimmed, separators=(",", ":")).encode(), mtime=0)
        path = path_for(version)
        # the default storage renames rather than overwrites, so the old file goes first
        if default_storage.exists(path):
            default_storage.delete(path)
        saved = default_storage.save(path, ContentFile(body))
        if saved != path:
            default_storage.delete(saved)
            return f"the storage saved the quality file under another name ({saved})"
    except Exception as error:  # noqa: BLE001 - optional output, never fatal (see the docstring)
        return f"the quality file could not be stored ({type(error).__name__}: {error})"
    return None


def exists(version) -> bool:
    """Whether this version has a stored quality file. A storage error reads as no file."""
    try:
        return default_storage.exists(path_for(version))
    except Exception:  # noqa: BLE001 - the page then shows the neutral skeleton with a reason
        logger.warning("Could not check the quality file of version %s", version.pk, exc_info=True)
        return False


def read(version) -> bytes | None:
    """The stored file's bytes, still gzip-compressed, or None when there is none."""
    path = path_for(version)
    try:
        with default_storage.open(path, "rb") as fp:
            return fp.read()
    except FileNotFoundError:
        return None


def delete(version) -> None:
    """Removes this version's quality file, if any. A storage error is logged, never raised."""
    try:
        default_storage.delete(path_for(version))
    except Exception:  # noqa: BLE001 - must never block deleting the version itself
        logger.warning("Could not delete the quality file of version %s", version.pk, exc_info=True)
