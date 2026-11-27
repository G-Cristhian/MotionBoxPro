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
    """The video stopped giving frames well before the end of its video stream."""


class UnreadableVideoError(ValueError):
    """PyAV could not open the video, or read its packets, to find its length."""


def video_duration(video_path: str) -> float | None:
    """
    Length in seconds of the video's first video stream, so a read can be
    checked against it (seconds_missing). From the stream's header when it
    states one (no decoding); otherwise (live-recorded webm/mkv) from the
    end of its last packet, which reads the packets but decodes nothing.
    The container's own length is not used: it can include an audio track
    that runs past the video. None when no length can be found.

    Raises UnreadableVideoError when PyAV cannot open the file, it has no
    video stream, or its packets stop being readable.
    """
    import av   # PyAV, as in sync.py

    try:
        container = av.open(str(video_path))
    except (av.error.FFmpegError, OSError) as e:
        raise UnreadableVideoError(f"{video_path}: could not open ({e})") from e

    with container:
        if not container.streams.video:
            raise UnreadableVideoError(f"{video_path}: no video stream")
        stream = container.streams.video[0]
        if not stream.time_base:
            return None
        if stream.duration:
            return float(stream.duration * stream.time_base)

        first = end = None
        try:
            for packet in container.demux(stream):
                if packet.pts is None:
                    continue
                stop = packet.pts + (packet.duration or 0)
                first = packet.pts if first is None else min(first, packet.pts)
                end = stop if end is None else max(end, stop)
        except av.error.FFmpegError as e:
            raise UnreadableVideoError(f"{video_path}: packets stopped being readable ({e})") from e
        if end is None:
            return None
        return float((end - first) * stream.time_base)


def seconds_missing(last_frame_s: float, length_s: float | None, fps: float) -> float:
    """
    How many seconds of a video of length_s (video_duration) a read whose
    last frame was at last_frame_s left out, or 0.0 when that is within
    config.DETECT_SHORT_READ_S or the length is unknown. The last frame
    itself lasts one frame (1/fps), so a complete read ends there.
    """
    if not length_s or length_s <= 0:
        return 0.0
    frame_s = 1.0 / fps if fps and fps > 0 else 0.0
    short = length_s - (last_frame_s + frame_s)
    return short if short > config.DETECT_SHORT_READ_S + 1e-9 else 0.0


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

    Raises IncompleteVideoError when the frames stop before the end of the
    video stream (video_duration, seconds_missing): a read that failed
    partway is not returned as if it were the whole video. When no length
    can be found, a line says the video could not be checked.
    """

    cap = cv2.VideoCapture(str(video_path))

    if not cap.isOpened():
        raise FileNotFoundError(f"Could not open video: {video_path}")
    reader = cap.getBackendName()   # named if the read stops short (FFMPEG on every platform here)

    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    # MOCAP_PROGRESS=1 (set by the desktop tester) prints a line every 30 frames so a
    # progress bar can follow detection, the slow stage. The frame count is the
    # container's estimate and can be off by a few frames.
    progress_every = 30 if os.getenv("MOCAP_PROGRESS") else 0
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    # the length to check the read against, found before the long pass so a
    # share that drops partway cannot hide it
    try:
        length_s = video_duration(video_path)
        why_unknown = "the file states no length"
    except UnreadableVideoError as e:
        length_s, why_unknown = None, str(e)
    if length_s is None:
        print(f"{video_path}: could not check whether it was read to the end ({why_unknown})", flush=True)
    width = 0   # set to 0 for now, will be updated later!
    height = 0  # set to 0 for now, will be updated later!

    points, confidence, timestamps = [], [], []

    with create_backend(detector, model_path, **(options or {})) as backend:
        frame_idx = 0

        while True:     # while video can still be read, continues
            ok, frame = cap.read()
            if not ok:
                break   # the end, or a failed read: checked against length_s below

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
    if seconds_missing(timestamps[-1], length_s, fps):
        read_s = timestamps[-1] + 1.0 / fps
        raise IncompleteVideoError(
            f"Read only {read_s:.1f} s of the {length_s:.1f} s of {video_path} "
            f"({frame_idx} frames, OpenCV reader {reader}): the video stopped partway "
            f"(is the file complete, and is its drive or network share still connected?). "
            f"Its joints were not saved."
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
