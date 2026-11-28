"""
The per-camera 2D points file kept beside each motion version (desktop port SPEC done check 13): for every camera,
where its pose model placed each joint on every skeleton frame, how sure it was, and where the 3D joint lands back
in that camera's picture, with each camera's clap time so its video can play in step. Built by
mocap_pipeline.report from the files the render leaves in its temporary folder, trimmed to the joints the skeleton
is made from and gzip-compressed, at motionversion/<version uuid>/out3d.points2d.json.gz in Django's default
storage. No model field, as the quality file (quality_files.py), whose rules this follows: an earlier file is
removed first, and a problem here never costs the version its skeleton.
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

NAME = "out3d.points2d.json.gz"
# bump when the stored layout changes
FORMAT = 1


def path_for(version) -> str:
    return file_path(version, NAME)


def build(folder: Path, frames: int | None) -> dict:
    """The stored layout, from a render's folder. Raises when the run's files are missing or do not fit."""
    from mocap_pipeline import quality, report  # imported here: Django loads this module at start-up

    # every joint the skeleton is made from, whether or not a camera was ever sure of it (scan F3)
    data = report.for_web(folder / "out3d.json", list(quality.SKELETON_SOURCE_JOINTS), folder / "calibration.json")
    if frames is not None and len(data["times"]) != frames:
        raise ValueError(f"the 2D points cover {len(data['times'])} frames but the skeleton has {frames}")
    return {"format": FORMAT, **data}


def save(version, folder: Path, frames: int | None) -> str | None:
    """Stores this version's 2D points from the render's folder. None when stored, else the reason in words."""
    path = path_for(version)
    try:
        if default_storage.exists(path):
            default_storage.delete(path)
    except Exception:  # noqa: BLE001 - optional output, never fatal
        logger.exception("Could not remove the earlier 2D points file of version %s", version.uuid)
        return "the server could not replace the earlier 2D points file"
    try:
        try:
            data = build(folder, frames)
        except (OSError, ValueError, KeyError, IndexError):
            logger.warning("Version %s's 2D points could not be built", version.uuid, exc_info=True)
            return "the camera points could not be read from the render's files"
        body = gzip.compress(json.dumps(data, separators=(",", ":")).encode(), mtime=0)
        saved = default_storage.save(path, ContentFile(body))
        if saved != path:
            logger.error("Version %s's 2D points file was saved as %s, not %s", version.uuid, saved, path)
            default_storage.delete(saved)
            return "the server could not save the 2D points file under its name"
    except Exception:  # noqa: BLE001 - optional output, never fatal
        logger.exception("Could not store the 2D points file of version %s", version.uuid)
        return "the server could not save the 2D points file"
    return None


def exists(version) -> bool:
    try:
        return default_storage.exists(path_for(version))
    except Exception:  # noqa: BLE001
        logger.warning("Could not check the 2D points file of version %s", version.uuid, exc_info=True)
        return False


def read(version) -> bytes | None:
    try:
        with default_storage.open(path_for(version), "rb") as fp:
            return fp.read()
    except FileNotFoundError:
        return None


def delete(version) -> None:
    try:
        default_storage.delete(path_for(version))
    except Exception:  # noqa: BLE001 - must never block deleting the version itself
        logger.warning("Could not delete the 2D points file of version %s", version.uuid, exc_info=True)
