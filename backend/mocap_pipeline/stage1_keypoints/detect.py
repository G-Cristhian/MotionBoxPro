"""
Stage 1: run a pose model on every frame of one video.

Starting point: backend/legacy/landmarks_from_image_test/ already does this for a
single image (detector.py, main.py). This module is the video version.

The model itself lives in backends.py (MediaPipe by default); this module
reads the video and builds the arrays, the same for every model.

Input : path to one phone's video.
Output: schemas.Keypoints2D for that camera.
"""
from __future__ import annotations

import os
from pathlib import Path

import cv2
import numpy as np

from .. import config
from ..joints import NUM_JOINTS
from ..schemas import Keypoints2D
from .backends import DEFAULT_BACKEND, create_backend


class IncompleteVideoError(ValueError):
    """The video stopped giving frames well before the frame count its container reports."""


def video_frame_count(video_path: str) -> int:
    """The frame count the video's container reports; 0 when the video cannot be opened or does not say."""
    cap = cv2.VideoCapture(str(video_path))
    try:
        if not cap.isOpened():
            return 0
        return max(0, int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0))
    finally:
        cap.release()


def frames_missing(frames_read: int, total_frames: int) -> int:
    """
    How many of the container's total_frames are missing from frames_read,
    or 0 when the shortfall is within what an estimated count can be off by
    (config.DETECT_SHORT_READ_FRAMES, DETECT_SHORT_READ_FRACTION) or the
    count is unknown (0 or less).
    """
    if total_frames <= 0:
        return 0
    allowed = max(config.DETECT_SHORT_READ_FRAMES,
                  int(config.DETECT_SHORT_READ_FRACTION * total_frames))
    short = total_frames - frames_read
    return short if short > allowed else 0


def detect_video(video_path: str, model_path: str, detector: str = DEFAULT_BACKEND,
                 options: dict | None = None) -> Keypoints2D:
    """
    Every frame of one video -> pixel joints + confidence + real timestamps.

    detector picks the pose model (a name in backends.BACKENDS); model_path
    is the model file for detectors that need one (MediaPipe's .task file).
    options are the detector's settings (backends.create_backend), e.g.
    RTMPose's mode; None means its defaults.

    Frames with no person get NaN points and 0 confidence; no frame is ever
    dropped, so the arrays stay aligned with timestamps. Low-confidence joints
    are kept (with their confidence), later stages decide what to ignore.

    Raises IncompleteVideoError when the frames stop well before the count
    the container reports (frames_missing): a read that failed partway is
    not returned as if it were the whole video.
    """

    cap = cv2.VideoCapture(str(video_path))

    if not cap.isOpened():
        raise FileNotFoundError(f"Could not open video: {video_path}")

    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    # MOCAP_PROGRESS=1 (set by the desktop tester) prints a line every 30 frames so a
    # progress bar can follow detection, the slow stage. The frame count is the
    # container's estimate and can be off by a few frames.
    progress_every = 30 if os.getenv("MOCAP_PROGRESS") else 0
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    width = 0   # set to 0 for now, will be updated later!
    height = 0  # set to 0 for now, will be updated later!

    points, confidence, timestamps = [], [], []

    with create_backend(detector, model_path, **(options or {})) as backend:
        frame_idx = 0

        while True:     # while video can still be read, continues
            ok, frame = cap.read()
            if not ok:
                break   # the end, or a failed read: checked against total_frames below

            # calculates based from decoded frame
            height, width = frame.shape[:2]

            # real time of this frame, read right after cap.read()
            frame_ms = cap.get(cv2.CAP_PROP_POS_MSEC)

            if frame_ms <= 0 and frame_idx > 0:
                frame_ms = frame_idx * 1000.0 / fps

            timestamps.append(frame_ms / 1000.0)

            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            frame_pts, frame_conf = backend.detect(rgb, frame_ms)

            points.append(frame_pts)
            confidence.append(frame_conf)
            frame_idx += 1
            if progress_every and frame_idx % progress_every == 0:
                print(f"progress: detect {video_path} {frame_idx}/{total_frames}", flush=True)

    cap.release()

    if frame_idx == 0:
        raise ValueError(f"No frames could be read from video: {video_path}")
    if frames_missing(frame_idx, total_frames):
        raise IncompleteVideoError(
            f"Read only {frame_idx} of {total_frames} frames of {video_path}: the video "
            f"stopped partway (is the file complete, and is its drive or network share "
            f"still connected?). Its joints were not saved."
        )

    return Keypoints2D(
        camera_id=Path(video_path).stem,
        video_path=str(video_path),
        width=width,
        height=height,
        fps=fps,
        timestamps=np.array(timestamps),
        points=np.array(points).reshape(-1, NUM_JOINTS, 2),
        confidence=np.array(confidence).reshape(-1, NUM_JOINTS),
    )
