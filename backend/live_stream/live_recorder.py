"""
Live footage recording and Mocap Pipeline BVH processing module.
Handles multi-camera synchronized video recording, real-time keypoint logging,
and seamless post-recording reconstruction to .bvh and .json via mocap_pipeline.
"""
from __future__ import annotations

import json
import logging
import os
import queue
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Any, Tuple, Union

import secrets
import cv2
import numpy as np

from .security import validate_safe_id, validate_calibration_path

logger = logging.getLogger("live_recorder")

BACKEND_DIR = Path(__file__).resolve().parent.parent
RECORDINGS_DIR = BACKEND_DIR / "output"

# Ensure backend directory is on sys.path so mocap_pipeline can always be found
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

try:
    from mocap_pipeline.schemas import Pose3D
except ImportError:
    try:
        from backend.mocap_pipeline.schemas import Pose3D  # type: ignore
    except ImportError:
        @dataclass
        class Pose3D:  # type: ignore
            fps: float
            points: Any
            num_views: Any


def _write_json_atomic(path: Path, data: Any) -> None:
    """Writes JSON atomically via temp file + os.replace so readers never see truncated files."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.stem}-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        os.replace(tmp_name, path)
    except BaseException:
        Path(tmp_name).unlink(missing_ok=True)
        raise


class CameraVideoWriter:
    """
    Non-blocking threaded video writer for a single camera stream.
    Uses an internal queue so writing to disk never blocks the camera capture loop.
    """
    def __init__(self, file_path: Path, fps: float = 30.0, width: int = 0, height: int = 0):
        self.file_path = Path(file_path)
        self.fps = float(fps) if (fps and float(fps) > 0) else 30.0
        self.width = int(width)
        self.height = int(height)

        self._queue: queue.Queue = queue.Queue(maxsize=150)
        self._state_lock = threading.Lock()
        self._writer: Optional[cv2.VideoWriter] = None
        self._last_written_frame: Optional[np.ndarray] = None
        self._running = True
        self._thread = threading.Thread(target=self._worker_loop, name=f"Writer-{self.file_path.stem}", daemon=True)
        self._thread.start()
        self.frames_written = 0

    def _init_writer(self, w: int, h: int) -> bool:
        self.width = w
        self.height = h
        self.file_path.parent.mkdir(parents=True, exist_ok=True)

        # Codec candidates for mp4 / avi
        fourcc_candidates = [
            ("mp4v", self.file_path),
            ("avc1", self.file_path),
            ("MJPG", self.file_path.with_suffix(".avi")),
            ("XVID", self.file_path.with_suffix(".avi")),
        ]

        for code, path in fourcc_candidates:
            try:
                fourcc = cv2.VideoWriter.fourcc(code[0], code[1], code[2], code[3])
                writer = cv2.VideoWriter(str(path), fourcc, self.fps, (w, h))
                if writer.isOpened():
                    self.file_path = path
                    self._writer = writer
                    logger.info(f"Initialized VideoWriter for {self.file_path.name} with codec '{code}' ({w}x{h} @ {self.fps} FPS)")
                    return True
                writer.release()
            except Exception as e:
                logger.debug(f"Failed codec {code}: {e}")

        logger.error(f"Could not initialize any VideoWriter codec for {self.file_path}")
        return False

    def _worker_loop(self):
        try:
            while self._running or not self._queue.empty():
                try:
                    item = self._queue.get(timeout=0.05)
                except queue.Empty:
                    continue

                if item is None:
                    self._queue.task_done()
                    break

                frame, rel_time = item
                h, w = frame.shape[:2]

                if self._writer is None:
                    if not self._init_writer(w, h):
                        self._queue.task_done()
                        continue

                # Ensure frame matches initialized dimensions
                if w != self.width or h != self.height:
                    frame = cv2.resize(frame, (self.width, self.height), interpolation=cv2.INTER_LINEAR)

                try:
                    if rel_time is not None:
                        target_idx = int(round(max(0.0, float(rel_time)) * self.fps))
                        if target_idx < self.frames_written:
                            # Frame falls into an already-filled CFR slot
                            continue
                        if target_idx > self.frames_written:
                            max_gap = max(1, int(round(self.fps * 30.0)))
                            gap = min(target_idx - self.frames_written, max_gap)
                            filler = (
                                self._last_written_frame
                                if self._last_written_frame is not None
                                else np.zeros((self.height, self.width, 3), dtype=np.uint8)
                            )
                            for _ in range(gap):
                                self._writer.write(filler)
                                self.frames_written += 1

                    self._writer.write(frame)
                    self.frames_written += 1
                    self._last_written_frame = frame
                except Exception as e:
                    logger.warning(f"Error writing frame to {self.file_path.name}: {e}")
                finally:
                    self._queue.task_done()
        finally:
            if self._writer:
                try:
                    self._writer.release()
                finally:
                    self._writer = None
                    logger.info(f"Closed video writer for {self.file_path.name}: {self.frames_written} frames saved.")

    def write_frame(self, frame: np.ndarray, rel_time: Optional[float] = None):
        """Pushes frame (with optional take-relative timestamp in seconds) into writer queue without blocking."""
        with self._state_lock:
            if not self._running:
                return
            try:
                self._queue.put_nowait((frame.copy(), rel_time))
            except queue.Full:
                # Drop frame rather than blocking camera capture loop
                logger.debug(f"Writer queue full for {self.file_path.name}, frame dropped")

    def close(self):
        with self._state_lock:
            if not self._running and not self._thread.is_alive():
                return
            self._running = False
            try:
                self._queue.put_nowait(None)
            except queue.Full:
                # _worker_loop exits automatically once self._running is False and queue drains
                pass
        if self._thread.is_alive():
            self._thread.join(timeout=30.0)
        if not self._thread.is_alive() and self._writer is not None:
            try:
                self._writer.release()
            finally:
                self._writer = None


class LiveRecorder:
    """
    Manages live multi-camera footage recording sessions and handles
    post-recording mocap pipeline processing to BVH.
    """
    def __init__(self, base_output_dir: Optional[Path] = None):
        self.base_dir = Path(base_output_dir or RECORDINGS_DIR)
        self.base_dir.mkdir(parents=True, exist_ok=True)

        self._lock = threading.Lock()
        self.is_recording: bool = False
        self.is_processing: bool = False

        self.current_take_id: Optional[str] = None
        self.current_take_dir: Optional[Path] = None
        self.start_time: float = 0.0
        self.stop_time: float = 0.0

        self.writers: Dict[str, CameraVideoWriter] = {}
        self.camera_metadata: Dict[str, Dict[str, Any]] = {}
        self.frame_counts: Dict[str, int] = {}

        # Logged keypoints, live poses, and per-camera raw capture timestamps
        self.recorded_keypoints_2d: Dict[str, List[Dict[str, Any]]] = {}
        self.recorded_world_3d: Dict[str, List[Dict[str, Any]]] = {}
        self.recorded_poses_3d: List[Dict[str, Any]] = []
        self.recorded_timestamps: Dict[str, List[float]] = {}
        self._default_fps: float = 30.0
        self.current_performer: str = "self"
        self.current_performer_height_m: float = 1.75
        self.current_tpose_calibration: Optional[Dict[str, Any]] = None

        self.last_result: Optional[Dict[str, Any]] = None

    def start_recording(
        self,
        take_id: Optional[str] = None,
        active_cameras: Optional[Dict[str, Dict[str, Any]]] = None,
        performer_height_m: float = 1.75,
        tpose_calibration: Optional[Dict[str, Any]] = None,
        performer: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Starts recording live footage for all active cameras.
        """
        with self._lock:
            if self.is_recording:
                return {
                    "ok": True,
                    "already_recording": True,
                    "take_id": self.current_take_id,
                    "take_dir": str(self.current_take_dir),
                }

            if not take_id:
                while True:
                    now_dt = datetime.now()
                    take_id = f"{now_dt:%Y%m%d-%H%M%S}-{secrets.token_hex(2)}"
                    target_dir = (self.base_dir / take_id).resolve()
                    if not target_dir.exists():
                        break
            else:
                validate_safe_id(take_id, field_name="take_id")
                target_dir = (self.base_dir / take_id).resolve()
                if not target_dir.is_relative_to(self.base_dir.resolve()):
                    raise ValueError(f"take_id path traversal detected: {take_id}")
                if target_dir.exists():
                    raise FileExistsError(f"Take '{take_id}' already exists")

            # Pre-validate active camera IDs before mutating filesystem state
            active_cameras = active_cameras or {}
            # Exclude offline, stopped, or error cameras from recording
            active_cameras = {
                cid: s for cid, s in active_cameras.items()
                if s.get("status") not in ("offline", "error", "stopped")
            }

            for cid in active_cameras.keys():
                validate_safe_id(cid, field_name="cam_id")
                video_file = (target_dir / f"{cid}.mp4").resolve()
                if not video_file.is_relative_to(target_dir.resolve()):
                    raise ValueError(f"cam_id path traversal detected: {cid}")

            self.current_take_id = take_id
            self.current_take_dir = target_dir
            self.base_dir.mkdir(parents=True, exist_ok=True)
            self.current_take_dir.mkdir(parents=False, exist_ok=False)

            self.start_time = time.time()
            self.stop_time = 0.0
            self.writers.clear()
            self.camera_metadata.clear()
            self.frame_counts.clear()
            self.recorded_keypoints_2d.clear()
            self.recorded_world_3d.clear()
            self.recorded_poses_3d.clear()
            self.recorded_timestamps.clear()
            self.current_performer = (performer or "self").strip() or "self"
            self.current_performer_height_m = float(performer_height_m or 1.75)
            self.current_tpose_calibration = dict(tpose_calibration) if tpose_calibration else None

            for cid, s in active_cameras.items():
                w = s.get("width") or 1280
                h = s.get("height") or 720
                raw_fps = s.get("target_fps") or s.get("fps") or self._default_fps
                fps = float(raw_fps) if float(raw_fps) > 0 else self._default_fps
                video_file = (self.current_take_dir / f"{cid}.mp4").resolve()

                self.writers[cid] = CameraVideoWriter(video_file, fps=fps, width=w, height=h)
                self.frame_counts[cid] = 0
                self.camera_metadata[cid] = {
                    "cam_id": cid,
                    "name": s.get("name", cid),
                    "source": str(s.get("source", "")),
                    "width": w,
                    "height": h,
                    "fps": fps,
                    "video_file": str(video_file),
                }
                self.recorded_keypoints_2d[cid] = []
                self.recorded_world_3d[cid] = []
                self.recorded_timestamps[cid] = []

            self.is_recording = True
            logger.info(f"Started recording live take '{take_id}' with {len(self.writers)} camera(s) at {self.current_take_dir}")

            # Write initial take info
            self._save_take_info("recording")

            return {
                "ok": True,
                "take_id": self.current_take_id,
                "take_dir": str(self.current_take_dir),
                "cameras": list(self.writers.keys()),
                "start_time": self.start_time,
            }

    def record_camera_frame(
        self,
        cam_id: str,
        frame: np.ndarray,
        timestamp: float,
        landmarks_2d: Optional[List[Dict[str, Any]]] = None,
        world_landmarks_3d: Optional[List[Dict[str, Any]]] = None,
    ):
        """
        Feeds a newly captured camera frame into recording.
        """
        validate_safe_id(cam_id, field_name="cam_id")
        if not self.is_recording:
            return

        with self._lock:
            writer = self.writers.get(cam_id)
            if not writer:
                # Lazy initialization for dynamically added cameras
                if self.current_take_dir:
                    h, w = frame.shape[:2]
                    v_file = (self.current_take_dir / f"{cam_id}.mp4").resolve()
                    if not v_file.is_relative_to(self.current_take_dir.resolve()):
                        raise ValueError(f"cam_id path traversal detected: {cam_id}")
                    writer = CameraVideoWriter(v_file, fps=self._default_fps, width=w, height=h)
                    self.writers[cam_id] = writer
                    self.frame_counts[cam_id] = 0
                    self.recorded_keypoints_2d[cam_id] = []
                    self.recorded_world_3d[cam_id] = []
                    self.recorded_timestamps[cam_id] = []
                    self.camera_metadata[cam_id] = {
                        "cam_id": cam_id,
                        "name": cam_id,
                        "source": "",
                        "width": w,
                        "height": h,
                        "fps": self._default_fps,
                        "video_file": str(v_file),
                    }
                else:
                    return

            rel_time = max(0.0, float(timestamp) - self.start_time)
            writer.write_frame(frame, rel_time=rel_time)
            self.recorded_timestamps.setdefault(cam_id, []).append(rel_time)
            self.frame_counts[cam_id] = self.frame_counts.get(cam_id, 0) + 1

            if landmarks_2d:
                self.recorded_keypoints_2d.setdefault(cam_id, []).append({
                    "time": rel_time,
                    "frame_idx": self.frame_counts[cam_id],
                    "landmarks": landmarks_2d,
                })

            if world_landmarks_3d:
                self.recorded_world_3d.setdefault(cam_id, []).append({
                    "time": rel_time,
                    "frame_idx": self.frame_counts[cam_id],
                    "landmarks": world_landmarks_3d,
                })

    def record_camera_landmarks(
        self,
        cam_id: str,
        timestamp: float,
        landmarks_2d: Optional[List[Dict[str, Any]]] = None,
        world_landmarks_3d: Optional[List[Dict[str, Any]]] = None,
    ):
        """
        Logs 2D and world 3D landmarks produced by the pose detector without writing duplicate video frames.
        """
        validate_safe_id(cam_id, field_name="cam_id")
        if not self.is_recording or (not landmarks_2d and not world_landmarks_3d):
            return

        with self._lock:
            if not self.is_recording:
                return
            rel_time = max(0.0, float(timestamp) - self.start_time)
            frame_idx = self.frame_counts.get(cam_id, 0)

            if landmarks_2d:
                self.recorded_keypoints_2d.setdefault(cam_id, []).append({
                    "time": rel_time,
                    "frame_idx": frame_idx,
                    "landmarks": landmarks_2d,
                })

            if world_landmarks_3d:
                self.recorded_world_3d.setdefault(cam_id, []).append({
                    "time": rel_time,
                    "frame_idx": frame_idx,
                    "landmarks": world_landmarks_3d,
                })

    def record_live_pose_3d(
        self,
        pose_3d_joints: List[Dict[str, Any]],
        timestamp: float,
        source_type: str = "live",
        tpose_applied: bool = False,
    ):
        """
        Logs a combined/triangulated 3D pose during recording.
        """
        if not self.is_recording:
            return
        with self._lock:
            self.recorded_poses_3d.append({
                "time": timestamp - self.start_time,
                "source": source_type,
                "tpose_applied": tpose_applied,
                "joints": pose_3d_joints,
            })

    def stop_recording(self) -> Dict[str, Any]:
        """
        Stops recording and finalizes all video files.
        """
        with self._lock:
            if not self.is_recording:
                return {"ok": False, "error": "Not currently recording"}

            self.is_recording = False
            self.stop_time = time.time()
            duration = max(0.1, round(self.stop_time - self.start_time, 2))

            # Close all writers cleanly
            for cid, writer in self.writers.items():
                writer.close()
                ts_list = self.recorded_timestamps.get(cid, [])
                if cid in self.camera_metadata:
                    self.camera_metadata[cid]["video_file"] = str(writer.file_path)
                    self.camera_metadata[cid]["frames_written"] = writer.frames_written
                    self.camera_metadata[cid]["raw_frame_count"] = len(ts_list)
                    if ts_list:
                        self.camera_metadata[cid]["first_frame_time_s"] = round(ts_list[0], 4)
                        self.camera_metadata[cid]["last_frame_time_s"] = round(ts_list[-1], 4)
                        span = ts_list[-1] - ts_list[0]
                        if len(ts_list) >= 2 and span > 0:
                            self.camera_metadata[cid]["actual_fps"] = round((len(ts_list) - 1) / span, 2)
                if writer.frames_written > 0:
                    self.frame_counts[cid] = writer.frames_written

            # Identify cameras that actually wrote frames and generated valid video files
            valid_cameras = [
                cid for cid, w in self.writers.items()
                if w.frames_written > 0 and w.file_path.exists()
            ]
            if valid_cameras:
                self.camera_metadata = {
                    cid: meta for cid, meta in self.camera_metadata.items()
                    if cid in valid_cameras
                }
                self.frame_counts = {
                    cid: count for cid, count in self.frame_counts.items()
                    if cid in valid_cameras
                }

            take_id = self.current_take_id
            take_dir = self.current_take_dir

            if take_dir and self.recorded_poses_3d:
                try:
                    _write_json_atomic(
                        take_dir / "live_poses_3d.json",
                        {
                            "take_id": take_id,
                            "performer_height_m": self.current_performer_height_m,
                            "tpose_calibration": self.current_tpose_calibration,
                            "poses": list(self.recorded_poses_3d),
                        },
                    )
                except Exception as e:
                    logger.warning(f"Failed to write live_poses_3d.json: {e}")

            self._save_take_info("completed")
            logger.info(f"Stopped recording take '{take_id}': duration {duration}s, frames: {self.frame_counts}")

            ret_cameras = valid_cameras if valid_cameras else list(self.writers.keys())
            ret_video_paths = [
                str(self.writers[cid].file_path) for cid in ret_cameras
                if cid in self.writers and self.writers[cid].file_path.exists()
            ]
            frame_counts_out = dict(self.frame_counts)

            # Clear per-take in-memory buffers so a subsequent take/process_take never reads stale poses
            self.recorded_poses_3d.clear()
            self.recorded_keypoints_2d.clear()
            self.recorded_world_3d.clear()
            self.recorded_timestamps.clear()

            return {
                "ok": True,
                "take_id": take_id,
                "take_dir": str(take_dir),
                "duration_s": duration,
                "frame_counts": frame_counts_out,
                "cameras": ret_cameras,
                "video_paths": ret_video_paths,
            }

    def _write_status_json(
        self,
        take_dir: Path,
        take_id: str,
        camera_count: int,
        height_m: float,
        status: str,
        stage: Optional[str] = None,
        error: Optional[str] = None,
        finished_at: Optional[str] = None,
    ) -> None:
        status_path = take_dir / "status.json"
        created_at = datetime.now().astimezone().isoformat(timespec="seconds")
        if status_path.exists():
            try:
                with open(status_path, "r", encoding="utf-8") as f:
                    existing = json.load(f)
                if isinstance(existing, dict) and existing.get("created_at"):
                    created_at = existing["created_at"]
            except (OSError, json.JSONDecodeError):
                pass

        status_record = {
            "id": take_id,
            "name": f"Live Take {take_id}",
            "project_id": None,
            "created_at": created_at,
            "camera_count": camera_count,
            "height_m": height_m,
            "status": status,
            "stage": stage,
            "error": error,
            "finished_at": finished_at,
        }
        _write_json_atomic(status_path, status_record)

    def _save_take_info(self, status: str):
        if not self.current_take_dir:
            return
        info = {
            "take_id": self.current_take_id,
            "status": status,
            "start_time": self.start_time,
            "stop_time": self.stop_time,
            "duration_s": round((self.stop_time or time.time()) - self.start_time, 2),
            "performer": self.current_performer,
            "performer_height_m": self.current_performer_height_m,
            "tpose_calibration": self.current_tpose_calibration,
            "cameras": self.camera_metadata,
            "frame_counts": self.frame_counts,
            "live_poses_count": len(self.recorded_poses_3d),
        }
        info_path = self.current_take_dir / "take_info.json"
        try:
            _write_json_atomic(info_path, info)

            # A stopped recording is "recorded", never "done", until process_take() completes
            api_status = "recorded" if status == "completed" else ("recording" if status == "recording" else status)
            self._write_status_json(
                take_dir=self.current_take_dir,
                take_id=self.current_take_id or self.current_take_dir.name,
                camera_count=len(self.camera_metadata) or len(self.writers),
                height_m=self.current_performer_height_m,
                status=api_status,
                stage=None,
                error=None,
                finished_at=None,
            )
        except Exception as e:
            logger.warning(f"Failed to write take_info/status.json: {e}")

    def process_take(
        self,
        take_id: Optional[str] = None,
        calibration_path: Optional[str] = None,
        performer_height_m: float = 1.75,
        smoother: str = "savgol",
        clap_times: Optional[Union[List[float], Dict[str, float]]] = None,
    ) -> Dict[str, Any]:
        """
        Processes recorded footage the same way as mocap_pipeline and exports it as a BVH file.
        Supports both multi-camera calibration/triangulation and single-camera MediaPipe world reconstruction.
        """
        self.is_processing = True
        take_dir: Optional[Path] = None
        target_id: Optional[str] = None
        cam_count = 0
        try:
            target_id = take_id or self.current_take_id
            if not target_id:
                raise ValueError("No take specified to process.")
            validate_safe_id(target_id, field_name="take_id")
            take_dir = (self.base_dir / target_id).resolve()
            if not take_dir.is_relative_to(self.base_dir.resolve()):
                raise ValueError(f"take_id path traversal detected: {target_id}")
            if not take_dir.exists():
                raise FileNotFoundError(f"Take directory not found: {take_dir}")

            validated_cal: Optional[str] = None
            if calibration_path:
                validated_cal = str(validate_calibration_path(calibration_path, self.base_dir))

            info_path = take_dir / "take_info.json"
            take_info: Dict[str, Any] = {}
            if info_path.exists():
                try:
                    with open(info_path, "r", encoding="utf-8") as f:
                        loaded = json.load(f)
                        if isinstance(loaded, dict):
                            take_info = loaded
                except (OSError, json.JSONDecodeError) as e:
                    logger.warning(f"Ignoring unreadable take_info.json in {take_dir}: {e}")

            # Discover video files in take directory
            video_extensions = (".mp4", ".avi", ".mov", ".mkv")
            found_videos = [p for p in take_dir.iterdir() if p.suffix.lower() in video_extensions]
            if not found_videos:
                raise FileNotFoundError(f"No video files found in take directory {take_dir}")
            cam_count = len(found_videos)

            try:
                self._write_status_json(
                    take_dir=take_dir,
                    take_id=target_id,
                    camera_count=cam_count,
                    height_m=performer_height_m,
                    status="running",
                    stage="processing",
                )
            except Exception as e:
                logger.warning(f"Failed to update status.json to running: {e}")

            # Order videos according to registered take cameras metadata if available, else sorted
            take_cameras = list(take_info.get("cameras", {}).keys()) if isinstance(take_info.get("cameras"), dict) else []
            if take_cameras:
                cam_order = {cid: idx for idx, cid in enumerate(take_cameras)}
                found_videos.sort(key=lambda p: (cam_order.get(p.stem, 9999), p.name))
            else:
                found_videos.sort()

            # Map clap times / frame sync offsets per video
            if isinstance(clap_times, dict):
                clap_times_sync = [float(clap_times.get(v.stem, 0.0)) for v in found_videos]
            elif isinstance(clap_times, list):
                if take_cameras and len(clap_times) == len(take_cameras):
                    mapping = {cid: float(t) for cid, t in zip(take_cameras, clap_times)}
                    clap_times_sync = [mapping.get(v.stem, 0.0) for v in found_videos]
                elif len(clap_times) == len(found_videos):
                    clap_times_sync = [float(t) for t in clap_times]
                elif take_cameras:
                    mapping = {cid: float(t) for cid, t in zip(take_cameras, clap_times)}
                    clap_times_sync = [mapping.get(v.stem, 0.0) for v in found_videos]
                else:
                    clap_times_sync = [float(t) for t in clap_times[:len(found_videos)]]
                    while len(clap_times_sync) < len(found_videos):
                        clap_times_sync.append(0.0)
            else:
                clap_times_sync = [0.0] * len(found_videos)

            logger.info(f"Processing take '{target_id}' with {len(found_videos)} video(s)...")

            out_json = take_dir / "out3d.json"
            out_bvh = take_dir / "out3d.bvh"

            from mocap_pipeline.schemas import Keypoints2D, Pose3D
            from mocap_pipeline import io as p_io, config as p_cfg
            from mocap_pipeline.run_pipeline import run as run_pipeline_stages, export_bvh
            from mocap_pipeline.stage2_reconstruct import smooth
            from mocap_pipeline.joints import NUM_JOINTS, JOINT_INDEX

            bvh_exported = False
            method_used = "none"
            multi_cam_error: Optional[str] = None

            # Case A: Multi-camera recording (>= 2 cameras) -> Run full mocap_pipeline
            if len(found_videos) >= 2:
                try:
                    logger.info("Attempting full multi-camera mocap_pipeline run...")
                    video_paths_str = [str(v) for v in found_videos]
                    cal_arg = validated_cal if validated_cal else str(take_dir / "calibration.json")

                    run_pipeline_stages(
                        video_paths=video_paths_str,
                        out_path=str(out_json),
                        performer_height_m=performer_height_m,
                        calibration_path=cal_arg,
                        recalibrate=(validated_cal is None),
                        clap_times=clap_times_sync,
                        bvh=True,
                        smoothing=True,
                        smoother=smoother,
                        resume=False,
                    )

                    if out_bvh.exists():
                        bvh_exported = True
                        method_used = "mocap_pipeline (multi-camera)"
                        logger.info(f"Successfully processed take with mocap_pipeline: {out_bvh}")
                except (Exception, SystemExit) as e:
                    multi_cam_error = str(e)
                    logger.warning(f"Multi-camera run_pipeline encountered: {e}. Falling back to 3D trajectory reconstruction.")

            # Case B: Fallback or Single-Camera recording (< 2 cameras or calibration failure)
            if not bvh_exported:
                logger.info("Reconstructing 3D pose trajectory from recorded live footage...")
                pose_3d_seq = self._extract_pose3d_trajectory(
                    found_videos,
                    take_dir,
                    fps=self._default_fps,
                    performer_height_m=performer_height_m,
                    take_info=take_info,
                )

                if pose_3d_seq is not None and len(pose_3d_seq.points) > 0:
                    # Apply smoothing
                    smoothed_pose = smooth.smooth(smooth.fill_gaps(pose_3d_seq), method=smoother)

                    # Export BVH using Stage 3 skeleton and rotation solver
                    export_bvh(smoothed_pose, str(out_bvh))

                    # Export JSON
                    timestamps = np.arange(len(smoothed_pose.points)) / smoothed_pose.fps
                    p_io.save_pose3d_json(smoothed_pose, str(out_json), timestamps)

                    bvh_exported = True
                    method_used = (
                        "live_stream_reconstruct (fallback)"
                        if multi_cam_error is not None
                        else "live_stream_reconstruct (MediaPipe 3D)"
                    )
                    logger.info(f"Successfully reconstructed and exported BVH: {out_bvh}")
                else:
                    raise RuntimeError("Failed to extract valid 3D skeleton joints from footage.")

            try:
                self._write_status_json(
                    take_dir=take_dir,
                    take_id=target_id,
                    camera_count=cam_count,
                    height_m=performer_height_m,
                    status="done",
                    stage=None,
                    error=None,
                    finished_at=datetime.now().astimezone().isoformat(timespec="seconds"),
                )
            except Exception as e:
                logger.warning(f"Failed to update status.json to done: {e}")

            result = {
                "ok": True,
                "take_id": target_id,
                "method": method_used,
                "fallback_reason": multi_cam_error,
                "bvh_path": str(out_bvh),
                "json_path": str(out_json),
                "video_paths": [str(v) for v in found_videos],
                "bvh_exists": out_bvh.exists(),
                "file_size_bytes": out_bvh.stat().st_size if out_bvh.exists() else 0,
            }
            self.last_result = result
            return result

        except (Exception, SystemExit) as e:
            logger.error(f"Processing take failed: {e}", exc_info=True)
            if take_dir and take_dir.exists() and target_id:
                try:
                    self._write_status_json(
                        take_dir=take_dir,
                        take_id=target_id,
                        camera_count=cam_count,
                        height_m=performer_height_m,
                        status="failed",
                        stage=None,
                        error=str(e),
                        finished_at=datetime.now().astimezone().isoformat(timespec="seconds"),
                    )
                except Exception:
                    pass
            err_result = {"ok": False, "error": str(e), "take_id": take_id}
            self.last_result = err_result
            return err_result
        finally:
            self.is_processing = False

    def _extract_pose3d_trajectory(
        self,
        video_paths: List[Path],
        take_dir: Path,
        fps: float = 30.0,
        performer_height_m: float = 1.75,
        take_info: Optional[Dict[str, Any]] = None,
    ) -> Optional[Pose3D]:
        """
        Extracts a clean (F, 33, 3) Pose3D sequence in meters, Y-up, floor at Y=0.
        Missing joints are represented as NaN (never 0) with num_views=0.
        Uses live poses saved for this specific take (live_poses_3d.json), or
        analyzes the primary recorded video.
        """
        from mocap_pipeline.joints import NUM_JOINTS, JOINT_INDEX

        # 1. Load live poses saved specifically for this take (never stale in-memory state)
        saved_poses: List[Dict[str, Any]] = []
        saved_tpose: Optional[Dict[str, Any]] = (
            take_info.get("tpose_calibration") if isinstance(take_info, dict) else None
        )
        live_poses_path = take_dir / "live_poses_3d.json"
        if live_poses_path.exists():
            try:
                with open(live_poses_path, "r", encoding="utf-8") as f:
                    payload = json.load(f)
                if isinstance(payload, dict):
                    raw_poses = payload.get("poses", [])
                    if isinstance(raw_poses, list):
                        saved_poses = raw_poses
                    if payload.get("tpose_calibration") and not saved_tpose:
                        saved_tpose = payload.get("tpose_calibration")
                elif isinstance(payload, list):
                    saved_poses = payload
            except (OSError, json.JSONDecodeError) as e:
                logger.warning(f"Failed to read {live_poses_path}: {e}")

        if len(saved_poses) >= 5:
            frames = len(saved_poses)
            points = np.full((frames, NUM_JOINTS, 3), np.nan, dtype=np.float64)
            num_views = np.zeros((frames, NUM_JOINTS), dtype=np.float64)

            times = [
                float(item["time"])
                for item in saved_poses
                if isinstance(item, dict) and isinstance(item.get("time"), (int, float))
            ]
            if len(times) >= 2 and (times[-1] - times[0]) > 0:
                pose_fps = max(1.0, (len(times) - 1) / (times[-1] - times[0]))
            else:
                pose_fps = float(fps or self._default_fps)

            for f_idx, item in enumerate(saved_poses):
                joints = item.get("joints", [])
                for j_idx, j in enumerate(joints[:NUM_JOINTS]):
                    vis = j.get("visibility", 1.0)
                    x, y, z = j.get("x"), j.get("y"), j.get("z")
                    if (
                        vis is not None and float(vis) >= 0.25
                        and x is not None and y is not None and z is not None
                    ):
                        xf, yf, zf = float(x), float(y), float(z)
                        if np.isfinite(xf) and np.isfinite(yf) and np.isfinite(zf):
                            points[f_idx, j_idx, 0] = xf
                            points[f_idx, j_idx, 1] = yf
                            points[f_idx, j_idx, 2] = zf
                            num_views[f_idx, j_idx] = 1.0

            if not any(bool(item.get("tpose_applied")) for item in saved_poses if isinstance(item, dict)):
                scale = (
                    float(saved_tpose.get("scale_factor", 1.0))
                    if isinstance(saved_tpose, dict) and saved_tpose.get("scale_factor")
                    else 1.0
                )
                if np.isfinite(scale) and 0.2 <= scale <= 5.0 and abs(scale - 1.0) > 1e-4:
                    points *= scale

            # Ground alignment: align lowest finite heel/ankle to Y=0
            heel_l = JOINT_INDEX.get("LEFT_HEEL", 29)
            heel_r = JOINT_INDEX.get("RIGHT_HEEL", 30)
            valid_heels = points[:, [heel_l, heel_r], 1]
            min_y = float(np.nanmin(valid_heels)) if np.any(np.isfinite(valid_heels)) else 0.0
            points[:, :, 1] -= min_y

            return Pose3D(fps=pose_fps, points=points, num_views=num_views)

        # 2. Extract from primary recorded video file
        primary_video = video_paths[0]
        logger.info(f"Analyzing frames from video {primary_video} for 3D landmark sequence...")

        cap = cv2.VideoCapture(str(primary_video))
        if not cap.isOpened():
            return None

        from .detector import LivePoseDetector
        detector = LivePoseDetector(model_variant="full")

        all_points = []
        all_views = []
        frame_idx = 0
        v_fps = cap.get(cv2.CAP_PROP_FPS) or fps

        try:
            while True:
                ok, frame = cap.read()
                if not ok or frame is None:
                    break

                rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                frame_ms = frame_idx * 1000.0 / v_fps
                lm_2d, lm_3d = detector.detect(rgb, frame_ms)

                pts_frame = np.full((NUM_JOINTS, 3), np.nan, dtype=np.float64)
                views_frame = np.zeros(NUM_JOINTS, dtype=np.float64)

                if lm_3d and len(lm_3d) >= NUM_JOINTS:
                    for i in range(NUM_JOINTS):
                        j = lm_3d[i]
                        vis = j.get("visibility", 1.0)
                        x, y, z = j.get("x"), j.get("y"), j.get("z")
                        if (
                            vis is not None and float(vis) >= 0.3
                            and x is not None and y is not None and z is not None
                        ):
                            xf, yf, zf = float(x), float(y), float(z)
                            if np.isfinite(xf) and np.isfinite(yf) and np.isfinite(zf):
                                pts_frame[i, 0] = xf
                                pts_frame[i, 1] = yf  # Already inverted Y-up in LivePoseDetector
                                pts_frame[i, 2] = zf
                                views_frame[i] = 1.0

                all_points.append(pts_frame)
                all_views.append(views_frame)
                frame_idx += 1
        finally:
            cap.release()
            detector.close()

        if not all_points:
            return None

        points_arr = np.array(all_points, dtype=np.float64)
        views_arr = np.array(all_views, dtype=np.float64)

        if isinstance(saved_tpose, dict) and saved_tpose.get("scale_factor"):
            scale = float(saved_tpose["scale_factor"])
            if np.isfinite(scale) and 0.2 <= scale <= 5.0 and abs(scale - 1.0) > 1e-4:
                points_arr *= scale
        elif performer_height_m and abs(performer_height_m - 1.75) > 1e-3:
            # Scale nominal 1.75m MediaPipe world landmarks to requested performer height
            points_arr *= float(performer_height_m) / 1.75

        # Align ground floor
        heel_l = JOINT_INDEX.get("LEFT_HEEL", 29)
        heel_r = JOINT_INDEX.get("RIGHT_HEEL", 30)
        valid_heels = points_arr[:, [heel_l, heel_r], 1]
        min_y = float(np.nanmin(valid_heels)) if np.any(np.isfinite(valid_heels)) else 0.0
        points_arr[:, :, 1] -= min_y

        return Pose3D(fps=v_fps, points=points_arr, num_views=views_arr)

    def get_status(self) -> Dict[str, Any]:
        """Returns the current recording status."""
        with self._lock:
            dur = 0.0
            if self.is_recording and self.start_time:
                dur = round(time.time() - self.start_time, 2)
            elif self.stop_time and self.start_time:
                dur = round(self.stop_time - self.start_time, 2)

            return {
                "is_recording": self.is_recording,
                "is_processing": self.is_processing,
                "take_id": self.current_take_id,
                "take_dir": str(self.current_take_dir) if self.current_take_dir else None,
                "duration_s": dur,
                "frame_counts": dict(self.frame_counts),
                "cameras": list(self.writers.keys()),
                "last_result": self.last_result,
            }

    def list_recordings(self) -> List[Dict[str, Any]]:
        """Lists all existing recordings in the recordings directory."""
        takes = []
        if not self.base_dir.exists():
            return takes

        for item in sorted(self.base_dir.iterdir(), reverse=True):
            if item.is_dir():
                info_file = item / "take_info.json"
                bvh_file = item / "out3d.bvh"
                json_file = item / "out3d.json"
                videos = [v.name for v in item.iterdir() if v.suffix.lower() in (".mp4", ".avi", ".mov")]

                info = {}
                if info_file.exists():
                    try:
                        with open(info_file, "r", encoding="utf-8") as f:
                            info = json.load(f)
                    except Exception:
                        pass

                takes.append({
                    "take_id": item.name,
                    "path": str(item),
                    "created_at": item.stat().st_mtime,
                    "has_bvh": bvh_file.exists(),
                    "bvh_size": bvh_file.stat().st_size if bvh_file.exists() else 0,
                    "has_json": json_file.exists(),
                    "videos": videos,
                    "info": info,
                })
        return takes
