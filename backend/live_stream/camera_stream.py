"""
Multi-camera stream manager and high-performance decoupled capture workers.
Supports USB/built-in webcams and network streams (RTSP / RTMP / UDP / HTTP URLs).
Decoupled capture + inference threading prevents lag and maximizes FPS.
"""
from __future__ import annotations

import base64
import logging
import os
import platform
import threading
import time
from typing import Dict, List, Optional, Union, Any
import cv2
import numpy as np

from .detector import create_live_detector, get_best_onnx_device
from .security import validate_camera_source, validate_safe_id

logger = logging.getLogger("live_stream.camera")


def parse_source(source_val: Union[int, str]) -> Union[int, str]:
    """Validates and converts camera source, disallowing local file paths."""
    return validate_camera_source(source_val)


HARDWARE_LOCK = threading.Lock()


class CameraWorker:
    """
    Decoupled capture and inference worker for one camera stream.
    Thread 1 (_cap_thread): Constantly reads newest camera frames.
    Thread 2 (_proc_thread): Runs pose detection and preview encoding without stalling camera I/O.
    """
    def __init__(
        self,
        cam_id: str,
        source: Union[int, str],
        name: str = "",
        model_type: str = "mediapipe",
        model_variant: str = "full",
        device: str = "auto",
        target_fps: float = 30.0,
        preview_width: int = 640,
        jpeg_quality: int = 65,
        recorder: Optional[Any] = None,
    ):
        self.cam_id = validate_safe_id(str(cam_id), field_name="cam_id")
        self.source = parse_source(source)
        self.name = name or (f"Camera {self.source}" if isinstance(self.source, int) else f"Stream {cam_id}")
        self.model_type = model_type  # "mediapipe" or "rtmpose"
        self.model_variant = model_variant  # e.g. "full", "lite", "heavy" or "balanced"
        self.device = device  # "auto", "dml", "cuda", "cpu"
        self.target_fps = target_fps
        self.preview_width = preview_width
        self.jpeg_quality = jpeg_quality
        self.recorder = recorder
        self.is_virtual = (
            str(self.source).lower() in ("websocket", "virtual", "phone")
            or str(self.source).lower().startswith(("ws://", "wss://", "virtual://", "phone"))
        )

        self._running = False
        self._cap_thread: Optional[threading.Thread] = None
        self._proc_thread: Optional[threading.Thread] = None

        self._lock = threading.Lock()
        self._frame_lock = threading.Lock()
        self._detector_lock = threading.Lock()

        self._cap: Optional[cv2.VideoCapture] = None
        self._detector: Optional[Any] = None

        # Decoupled newest frame slot
        self._newest_frame: Optional[np.ndarray] = None
        self._newest_frame_time: float = 0.0
        self._newest_frame_id: int = 0
        self._last_processed_id: int = -1
        # Goes up each time the phone or browser feeding this camera disconnects (mark_disconnected), so a
        # frame from before the disconnect that is still in detection can't publish its result afterwards
        self._feed_generation: int = 0

        # State and latest result
        self.status: str = "initializing"
        self.error_message: Optional[str] = None
        self.measured_fps: float = 0.0
        self.latency_ms: float = 0.0
        self.latest_frame_jpeg: Optional[str] = None
        self.latest_landmarks_2d: Optional[List[Dict[str, Any]]] = None
        self.latest_world_landmarks_3d: Optional[List[Dict[str, Any]]] = None
        self.frame_width: int = 0
        self.frame_height: int = 0
        self.last_update_time: float = 0.0
        self.active_engine: str = f"{model_type} ({model_variant})"

    def start(self):
        if self._running:
            return
        self._running = True
        self.status = "starting"
        self._cap_thread = threading.Thread(target=self._capture_loop, name=f"Cap-{self.cam_id}", daemon=True)
        self._proc_thread = threading.Thread(target=self._process_loop, name=f"Proc-{self.cam_id}", daemon=True)
        self._cap_thread.start()
        self._proc_thread.start()

    def stop(self):
        self._running = False
        with HARDWARE_LOCK:
            if self._cap is not None:
                try:
                    self._cap.release()
                except Exception:
                    pass
                self._cap = None
        if self._cap_thread and self._cap_thread.is_alive():
            self._cap_thread.join(timeout=2.0)
        if self._proc_thread and self._proc_thread.is_alive():
            self._proc_thread.join(timeout=10.0)
        with self._detector_lock:
            # If the processing thread is still inside detect(), it closes the detector itself
            # when its loop ends. Closing it here too would close MediaPipe from two threads at once.
            proc_running = self._proc_thread is not None and self._proc_thread.is_alive()
            if self._detector and not proc_running:
                try:
                    self._detector.close()
                except Exception:
                    pass
                self._detector = None
        self.status = "stopped"

    def mark_disconnected(self, message: str) -> None:
        """
        The phone or browser feeding this camera has gone: drop the frame waiting for detection, clear the
        camera's points and mark it offline. A frame already in detection finishes, but its result is
        thrown away (see _feed_generation), so the cleared points stay cleared (#168).
        """
        with self._frame_lock:
            self._newest_frame = None
            self._feed_generation += 1
        with self._lock:
            self.latest_landmarks_2d = None
            self.latest_world_landmarks_3d = None
        self.status = "offline"
        self.error_message = message

    def push_frame(self, frame: np.ndarray, client_ts: float = 0.0):
        """Allows pushing external frames (e.g. from a mobile phone WebSocket stream)."""
        if not self._running:
            return
        now = time.time()
        ts = client_ts or now
        h, w = frame.shape[:2]
        self.frame_width = w
        self.frame_height = h
        with self._frame_lock:
            self._newest_frame = frame
            self._newest_frame_time = ts
            self._newest_frame_id += 1
        if self.status not in ("running", "error"):
            self.status = "running"
            self.error_message = None
        if self.recorder and getattr(self.recorder, "is_recording", False):
            try:
                self.recorder.record_camera_frame(self.cam_id, frame, ts)
            except Exception:
                pass

    def _open_capture(self) -> bool:
        if self.is_virtual:
            self.frame_width = 1280
            self.frame_height = 720
            self.status = "running"
            return True

        try:
            with HARDWARE_LOCK:
                cap = None
                configured_mjpg = False
                if isinstance(self.source, int) and platform.system() == "Windows":
                    fourcc = cv2.VideoWriter.fourcc("M", "J", "P", "G")
                    params = [
                        cv2.CAP_PROP_FOURCC, fourcc,
                        cv2.CAP_PROP_FRAME_WIDTH, 1280,
                        cv2.CAP_PROP_FRAME_HEIGHT, 720,
                        cv2.CAP_PROP_FPS, int(self.target_fps or 30),
                    ]
                    try:
                        cap = cv2.VideoCapture(self.source, cv2.CAP_DSHOW, params)
                        if cap and cap.isOpened():
                            ok, _ = cap.read()
                            if ok:
                                configured_mjpg = True
                            else:
                                cap.release()
                                cap = None
                    except Exception:
                        cap = None

                    if not cap or not cap.isOpened():
                        cap = cv2.VideoCapture(self.source, cv2.CAP_DSHOW)
                    if not cap or not cap.isOpened():
                        cap = cv2.VideoCapture(self.source)
                elif isinstance(self.source, int) and platform.system() == "Linux":
                    try:
                        cap = cv2.VideoCapture(self.source, cv2.CAP_V4L2)
                    except Exception:
                        cap = None
                    if not cap or not cap.isOpened():
                        cap = cv2.VideoCapture(self.source)
                    if cap and cap.isOpened():
                        try:
                            cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter.fourcc("M", "J", "P", "G"))
                        except Exception:
                            pass
                else:
                    cap = cv2.VideoCapture(self.source)

                if not cap or not cap.isOpened():
                    self.status = "error"
                    self.error_message = f"Could not open camera source: {self.source}"
                    if cap:
                        cap.release()
                    return False

                cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)

                if not configured_mjpg:
                    cap.set(cv2.CAP_PROP_FRAME_WIDTH, 1280)
                    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 720)

                self._cap = cap
                self.frame_width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 640)
                self.frame_height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 480)
            return True
        except Exception as e:
            self.status = "error"
            self.error_message = str(e)
            return False

    def _capture_loop(self):
        """Dedicated high-speed thread continuously reading camera frames."""
        if not self._open_capture():
            return

        if self.is_virtual:
            while self._running:
                time.sleep(0.05)
            return

        frame_counter = 0
        consecutive_errors = 0

        while self._running:
            with HARDWARE_LOCK:
                cap = self._cap
            if not cap or not cap.isOpened():
                break

            ok, frame = cap.read()
            if not ok or frame is None:
                # If local video file, loop back to start
                if isinstance(self.source, str) and not self.source.startswith(("rtsp://", "http://", "https://")):
                    with HARDWARE_LOCK:
                        if self._cap and self._cap.isOpened():
                            self._cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                            ok, frame = self._cap.read()

                if not ok or frame is None:
                    consecutive_errors += 1
                    if consecutive_errors >= 90:
                        self.status = "error"
                        self.error_message = "Camera stopped sending frames"
                    time.sleep(0.01)
                    continue

            consecutive_errors = 0
            now = time.time()
            frame_counter += 1

            if self.recorder and getattr(self.recorder, "is_recording", False):
                try:
                    self.recorder.record_camera_frame(self.cam_id, frame, now)
                except Exception:
                    pass

            with self._frame_lock:
                self._newest_frame = frame
                self._newest_frame_time = now
                self._newest_frame_id = frame_counter

            # Don't spin faster than hardware capabilities
            time.sleep(0.002)

        with HARDWARE_LOCK:
            if self._cap:
                try:
                    self._cap.release()
                except Exception:
                    pass
                self._cap = None

    def switch_engine(
        self,
        model_type: str,
        model_variant: Optional[str] = None,
        device: Optional[str] = None,
    ) -> bool:
        """
        Hot-swaps pose detector on the fly without stopping video capture.
        """
        m_type = (model_type or self.model_type).lower().strip()
        m_variant = model_variant or ("balanced" if m_type in ("rtmpose", "rtm") else "full")
        dev = device or ("auto" if m_type in ("rtmpose", "rtm") else "cpu")

        try:
            new_detector = create_live_detector(
                model_type=m_type,
                variant=m_variant,
                device=dev,
            )
            detected_dev = getattr(new_detector, "device", "cpu")

            with self._detector_lock:
                if not self._running:
                    try:
                        new_detector.close()
                    except Exception:
                        pass
                    return False
                old_det = self._detector
                self._detector = new_detector
            if old_det:
                try:
                    old_det.close()
                except Exception:
                    pass

            self.model_type = m_type
            self.model_variant = m_variant
            self.device = dev
            self.active_engine = f"{m_type} ({m_variant}, {detected_dev})"
            self.error_message = None

            # Self-healing: if threads stopped or crashed, revive them
            if self._running:
                if self._cap_thread is None or not self._cap_thread.is_alive():
                    self._cap_thread = threading.Thread(target=self._capture_loop, name=f"Cap-{self.cam_id}", daemon=True)
                    self._cap_thread.start()
                if self._proc_thread is None or not self._proc_thread.is_alive():
                    self._proc_thread = threading.Thread(target=self._process_loop, name=f"Proc-{self.cam_id}", daemon=True)
                    self._proc_thread.start()

            if self.status != "stopped":
                self.status = "running"
            return True
        except Exception as e:
            self.error_message = f"Failed to switch to {m_type}: {e}"
            return False

    def _process_loop(self):
        """Inference & processing loop decoupled from camera capture."""
        if not self._running:
            return
        try:
            new_det = create_live_detector(
                model_type=self.model_type,
                variant=self.model_variant,
                device=self.device,
            )
            with self._detector_lock:
                if not self._running:
                    try:
                        new_det.close()
                    except Exception:
                        pass
                    return
                self._detector = new_det
                detected_device = getattr(self._detector, "device", "cpu")
                self.active_engine = f"{self.model_type} ({self.model_variant}, {detected_device})"
            self.status = "running"
        except Exception as e:
            self.status = "error"
            self.error_message = f"Failed to initialize detector {self.model_type}: {e}"
            logger.warning(f"[{self.cam_id}] {self.error_message}")

        frame_count = 0
        fps_start = time.time()
        encode_params = [int(cv2.IMWRITE_JPEG_QUALITY), self.jpeg_quality]

        while self._running:
            # If detector failed to load initially, wait for switch_engine to supply one
            if self._detector is None:
                time.sleep(0.05)
                continue

            frame = None
            f_time = 0.0
            f_id = 0
            f_generation = 0

            with self._frame_lock:
                if self._newest_frame is not None and self._newest_frame_id != self._last_processed_id:
                    frame = self._newest_frame.copy()
                    f_time = self._newest_frame_time
                    f_id = self._newest_frame_id
                    f_generation = self._feed_generation

            if frame is None:
                time.sleep(0.005)
                continue

            self._last_processed_id = f_id
            h, w = frame.shape[:2]
            self.frame_width = w
            self.frame_height = h

            rgb_frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            frame_ms = f_time * 1000.0

            # Run pose detection
            det_t0 = time.time()
            lm_2d, lm_3d = None, None
            try:
                with self._detector_lock:
                    det = self._detector
                    if det and self._running:
                        lm_2d, lm_3d = det.detect(rgb_frame, frame_ms)
            except Exception as e:
                logger.warning(f"[{self.cam_id}] Pose detection error: {e}")
            det_latency = (time.time() - det_t0) * 1000.0

            # Log detected landmarks if recording is active (raw video frames are recorded at capture/ingest time)
            if self.recorder and getattr(self.recorder, "is_recording", False) and (lm_2d or lm_3d):
                try:
                    self.recorder.record_camera_landmarks(self.cam_id, f_time, lm_2d, lm_3d)
                except Exception:
                    pass

            # Resize preview image for transmission
            if w > self.preview_width:
                scale = self.preview_width / float(w)
                preview_h = int(h * scale)
                small_frame = cv2.resize(frame, (self.preview_width, preview_h), interpolation=cv2.INTER_LINEAR)
            else:
                small_frame = frame

            # Encode preview image as JPEG
            success, buffer = cv2.imencode(".jpg", small_frame, encode_params)
            jpeg_b64 = None
            if success:
                jpeg_b64 = base64.b64encode(buffer).decode("ascii")

            # FPS calculation
            frame_count += 1
            now = time.time()
            elapsed = now - fps_start
            if elapsed >= 1.0:
                self.measured_fps = round(frame_count / elapsed, 1)
                frame_count = 0
                fps_start = now

            with self._lock:
                # the feed disconnected while this frame was in detection: its result belongs to nobody now
                if f_generation != self._feed_generation:
                    continue
                self.latest_frame_jpeg = jpeg_b64
                self.latest_landmarks_2d = lm_2d
                self.latest_world_landmarks_3d = lm_3d
                self.latency_ms = round(det_latency, 1)
                self.last_update_time = now

            # Sleep slightly if processing faster than target rate
            min_interval = 1.0 / max(10.0, self.target_fps)
            proc_time = time.time() - f_time
            if proc_time < min_interval:
                time.sleep(min_interval - proc_time)

        with self._detector_lock:
            if self._detector:
                try:
                    self._detector.close()
                except Exception:
                    pass
                self._detector = None

    def get_snapshot(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "cam_id": self.cam_id,
                "name": self.name,
                "source": self.source,
                "status": self.status,
                "error": self.error_message,
                "fps": self.measured_fps,
                "target_fps": self.target_fps,
                "latency_ms": self.latency_ms,
                "engine": self.active_engine,
                "width": self.frame_width,
                "height": self.frame_height,
                "landmarks_2d": self.latest_landmarks_2d,
                "world_landmarks_3d": self.latest_world_landmarks_3d,
                "jpeg_base64": self.latest_frame_jpeg,
                "image": self.latest_frame_jpeg,
                "timestamp": self.last_update_time,
            }


class CameraManager:
    """
    Manages collection of active camera capture workers.
    """
    def __init__(self, recorder: Optional[Any] = None):
        self._cameras: Dict[str, CameraWorker] = {}
        self._lock = threading.Lock()
        self.recorder = recorder
        self._cached_devices: Optional[List[Dict[str, Any]]] = None
        self._cached_devices_time: float = 0.0

    def set_recorder(self, recorder: Optional[Any]):
        self.recorder = recorder
        with self._lock:
            for c in self._cameras.values():
                c.recorder = recorder

    def list_available_devices(self, max_indices: int = 6) -> List[Dict[str, Any]]:
        now = time.time()
        with self._lock:
            if self._cached_devices is not None and (now - self._cached_devices_time < 5.0):
                updated = []
                for d in self._cached_devices:
                    in_use = any(isinstance(c.source, int) and c.source == d["index"] for c in self._cameras.values())
                    updated.append({**d, "in_use": in_use})
                return updated

        devices = []
        consecutive_failures = 0
        indices_to_probe = list(range(max_indices))

        with HARDWARE_LOCK:
            for idx in indices_to_probe:
                active = any(isinstance(c.source, int) and c.source == idx for c in self._cameras.values())
                if active:
                    devices.append({
                        "index": idx,
                        "name": f"Camera {idx} (In Use)",
                        "available": True,
                        "in_use": True,
                    })
                    consecutive_failures = 0
                    continue

                try:
                    if platform.system() == "Windows":
                        cap = cv2.VideoCapture(idx, cv2.CAP_DSHOW)
                        if not cap.isOpened():
                            cap = cv2.VideoCapture(idx)
                    else:
                        cap = cv2.VideoCapture(idx)

                    if cap.isOpened():
                        ok, frame = cap.read()
                        if ok and frame is not None:
                            w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or frame.shape[1])
                            h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or frame.shape[0])
                            cap.release()
                            devices.append({
                                "index": idx,
                                "name": f"Camera {idx} ({w}x{h})",
                                "available": True,
                                "in_use": False,
                            })
                            consecutive_failures = 0
                            continue
                        cap.release()

                    if platform.system() == "Windows":
                        consecutive_failures += 1
                        if consecutive_failures >= 2:
                            break
                except Exception:
                    if platform.system() == "Windows":
                        consecutive_failures += 1
                        if consecutive_failures >= 2:
                            break

        with self._lock:
            self._cached_devices = devices
            self._cached_devices_time = now
        return devices

    def add_camera(
        self,
        cam_id: str,
        source: Union[int, str],
        name: str = "",
        model_type: str = "mediapipe",
        model_variant: str = "full",
        device: str = "auto",
    ) -> bool:
        cam_id = validate_safe_id(str(cam_id), field_name="cam_id")
        parsed_src = parse_source(source)
        old_worker = None
        with self._lock:
            existing = self._cameras.get(cam_id)
            if existing and existing.status in ("initializing", "starting", "running", "switching") and existing.source == parsed_src:
                if (existing.model_type != model_type or
                    existing.model_variant != model_variant or
                    existing.device != device):
                    existing.switch_engine(model_type, model_variant, device)
                return True
            if existing:
                old_worker = self._cameras.pop(cam_id, None)

        if old_worker:
            old_worker.stop()

        worker = CameraWorker(
            cam_id=cam_id,
            source=parsed_src,
            name=name,
            model_type=model_type,
            model_variant=model_variant,
            device=device,
            recorder=self.recorder,
        )
        with self._lock:
            self._cameras[cam_id] = worker
        worker.start()
        return True

    def switch_all_engines(
        self,
        model_type: str,
        model_variant: Optional[str] = None,
        device: Optional[str] = None,
    ) -> Dict[str, bool]:
        """Hot-swaps model engine on all running camera workers."""
        with self._lock:
            cams = list(self._cameras.values())
        results = {}
        for c in cams:
            results[c.cam_id] = c.switch_engine(model_type, model_variant, device)
        return results

    def remove_camera(self, cam_id: str) -> bool:
        cam_id = str(cam_id)
        with self._lock:
            worker = self._cameras.pop(cam_id, None)
        if worker:
            worker.stop()
            return True
        return False

    def get_camera(self, cam_id: str) -> Optional[CameraWorker]:
        with self._lock:
            return self._cameras.get(str(cam_id))

    def push_frame(self, cam_id: str, frame: np.ndarray, client_ts: float = 0.0) -> bool:
        with self._lock:
            worker = self._cameras.get(str(cam_id))
        if worker:
            worker.push_frame(frame, client_ts)
            return True
        return False

    def get_all_snapshots(self) -> Dict[str, Dict[str, Any]]:
        with self._lock:
            cams = list(self._cameras.values())
        return {c.cam_id: c.get_snapshot() for c in cams}

    def shutdown_all(self):
        with self._lock:
            workers = list(self._cameras.values())
            self._cameras.clear()
        for w in workers:
            w.stop()
