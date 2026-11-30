"""
FastAPI router and WebSocket endpoints for Live Multi-Camera Mocap Streaming.
Handles camera management, mobile phone video ingestion, real-time pose tracking,
auto T-pose calibration, and seamless handoff to mocap_pipeline.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import socket
import threading
import time
from typing import Dict, List, Optional, Any, Tuple, Union
from pathlib import Path

import cv2
import numpy as np
from fastapi import APIRouter, WebSocket, WebSocketDisconnect, HTTPException, Depends, Body, Request
from fastapi.responses import StreamingResponse, JSONResponse, FileResponse
from pydantic import BaseModel

from .camera_stream import CameraManager
from .detector import POSE_CONNECTIONS, LANDMARK_NAMES, get_best_onnx_device
from .filter import PoseFilter
from .triangulate_live import LiveTriangulator
from .live_recorder import LiveRecorder
from .auto_tpose import AutoTPoseCalibrator
from .root_tracker import RootTracker
from .security import (
    is_allowed_origin,
    is_allowed_host,
    verify_host,
    is_valid_session,
    create_session,
    validate_safe_id,
    validate_camera_source,
    validate_calibration_path,
    verify_csrf_and_origin,
)

logger = logging.getLogger("live_stream")

# Global runtime state
live_recorder = LiveRecorder()
camera_manager = CameraManager(recorder=live_recorder)
pose_filter = PoseFilter(min_cutoff=1.8, beta=0.15)
triangulator = LiveTriangulator()
auto_tpose_calibrator = AutoTPoseCalibrator(hold_duration_s=1.2, target_height_m=1.75)
root_tracker = RootTracker(default_performer_height_m=1.75)

active_websockets: List[WebSocket] = []
_ingest_lock = threading.Lock()
_active_ingest_ws: Dict[str, WebSocket] = {}
current_model_type = "mediapipe"
current_model_variant = "full"
current_device = "auto"
filter_enabled = True
_broadcast_task: Optional[asyncio.Task] = None

router = APIRouter(prefix="/api/live", tags=["live_stream"], dependencies=[Depends(verify_host)])


# ==============================================================================
# Pydantic Schemas
# ==============================================================================

class AddCameraRequest(BaseModel):
    cam_id: str
    source: Any  # int (e.g. 0), str (e.g. "0", "rtsp://...", "websocket")
    name: Optional[str] = ""
    model_type: Optional[str] = None
    model_variant: Optional[str] = None
    device: Optional[str] = None


class RemoveCameraRequest(BaseModel):
    cam_id: str


class CalibrationRequest(BaseModel):
    path: str


class FilterSettingsRequest(BaseModel):
    enabled: bool
    min_cutoff: Optional[float] = 1.8
    beta: Optional[float] = 0.15
    preset: Optional[str] = None


class ModelEngineRequest(BaseModel):
    model_type: str
    model_variant: Optional[str] = "full"
    device: Optional[str] = "auto"


class RootMotionRequest(BaseModel):
    mode: str  # "global" or "root_locked"


class StartRecordingRequest(BaseModel):
    take_id: Optional[str] = None
    performer_height_m: Optional[float] = None
    performer: Optional[str] = None


class StopRecordingRequest(BaseModel):
    auto_process: bool = False
    performer_height_m: Optional[float] = 1.75
    smoother: Optional[str] = "savgol"
    clap_times: Optional[Union[List[float], Dict[str, float]]] = None


class ProcessTakeRequest(BaseModel):
    take_id: Optional[str] = None
    performer_height_m: Optional[float] = 1.75
    smoother: Optional[str] = "savgol"
    calibration_path: Optional[str] = None
    clap_times: Optional[Union[List[float], Dict[str, float]]] = None


class TPoseResetRequest(BaseModel):
    pass


class TPoseForceRequest(BaseModel):
    target_height_m: Optional[float] = None


class PerformerHeightRequest(BaseModel):
    performer_height_m: float


class RecenterRequest(BaseModel):
    pass


async def broadcast_message(msg: dict):
    dead = []
    for ws in list(active_websockets):
        try:
            await ws.send_json(msg)
        except Exception:
            dead.append(ws)
    for ws in dead:
        if ws in active_websockets:
            active_websockets.remove(ws)


# ==============================================================================
# REST Endpoints
# ==============================================================================

@router.get("/health")
def health():
    return {
        "status": "ok",
        "model_type": current_model_type,
        "model_variant": current_model_variant,
        "device": current_device,
        "active_cameras": len(camera_manager.get_all_snapshots()),
        "calibrated": triangulator.is_calibrated,
        "tpose_calibrated": auto_tpose_calibrator.calibration_data is not None,
        "recording": live_recorder.get_status(),
    }


@router.get("/cameras", dependencies=[Depends(verify_host)])
async def list_cameras():
    devices = await asyncio.to_thread(camera_manager.list_available_devices)
    active = camera_manager.get_all_snapshots()
    return {"devices": devices, "active": active}


def _discover_lan_ips() -> List[str]:
    ips: List[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            primary = s.getsockname()[0]
            if primary and not primary.startswith(("127.", "169.254.")):
                ips.append(primary)
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith(("127.", "169.254.")) and ip not in ips:
                ips.append(ip)
    except Exception:
        pass
    return ips


@router.get("/network-info", dependencies=[Depends(verify_host)])
def network_info(request: Request):
    forwarded_proto = request.headers.get("x-forwarded-proto", "")
    is_https = (request.url.scheme == "https") or (forwarded_proto.split(",")[0].strip().lower() == "https")
    phone_https_raw = os.getenv("MOCAP_PHONE_HTTPS_PORT", "").strip()
    phone_https_port = int(phone_https_raw) if phone_https_raw.isdigit() else None
    return {
        "lan_ips": _discover_lan_ips(),
        "is_https": is_https,
        "phone_https_port": phone_https_port,
    }


@router.get("/active", dependencies=[Depends(verify_host)])
def get_active():
    return {"cameras": camera_manager.get_all_snapshots()}


@router.post("/cameras/add", dependencies=[Depends(verify_csrf_and_origin)])
async def add_camera_endpoint(req: AddCameraRequest):
    try:
        safe_cam_id = validate_safe_id(req.cam_id, field_name="cam_id")
        safe_source = validate_camera_source(req.source)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    m_type = req.model_type or current_model_type
    m_variant = req.model_variant or current_model_variant
    dev = req.device or current_device
    ok = await asyncio.to_thread(
        camera_manager.add_camera,
        cam_id=safe_cam_id,
        source=safe_source,
        name=req.name or "",
        model_type=m_type,
        model_variant=m_variant,
        device=dev,
    )
    await broadcast_message({"type": "camera_added", "cam_id": safe_cam_id, "source": str(safe_source)})
    return {"ok": ok, "cam_id": safe_cam_id}


@router.post("/cameras/remove", dependencies=[Depends(verify_csrf_and_origin)])
async def remove_camera_endpoint(req: RemoveCameraRequest):
    try:
        safe_cam_id = validate_safe_id(req.cam_id, field_name="cam_id")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    ok = await asyncio.to_thread(camera_manager.remove_camera, safe_cam_id)
    triangulator.remove_camera(safe_cam_id)
    await broadcast_message({"type": "camera_removed", "cam_id": safe_cam_id})
    return {"ok": ok, "cam_id": safe_cam_id}


def _check_engine_available(model_type: str) -> Optional[str]:
    m_type = (model_type or "").lower().strip()
    if m_type in ("rtmpose", "rtm"):
        try:
            import onnxruntime  # noqa: F401
            import rtmlib  # noqa: F401
        except ImportError as e:
            return f"RTMPose dependencies are not installed ({e}). Install rtmlib and onnxruntime or use MediaPipe."
    return None


@router.post("/model/engine", dependencies=[Depends(verify_csrf_and_origin)])
async def set_model_engine_endpoint(req: ModelEngineRequest):
    global current_model_type, current_model_variant, current_device
    prev_type, prev_variant, prev_device = current_model_type, current_model_variant, current_device
    next_type = req.model_type
    next_variant = req.model_variant or ("balanced" if next_type in ("rtmpose", "rtm") else "full")
    next_device = req.device or ("auto" if next_type in ("rtmpose", "rtm") else "cpu")

    current_model_type = next_type
    current_model_variant = next_variant
    current_device = next_device

    await broadcast_message({
        "type": "engine_loading",
        "model_type": current_model_type,
        "model_variant": current_model_variant,
        "device": current_device,
    })

    results = await asyncio.to_thread(
        camera_manager.switch_all_engines,
        current_model_type,
        current_model_variant,
        current_device,
    )
    if not results:
        dep_err = _check_engine_available(next_type)
        if dep_err:
            current_model_type, current_model_variant, current_device = prev_type, prev_variant, prev_device
            await broadcast_message({
                "type": "engine_error",
                "model_type": current_model_type,
                "model_variant": current_model_variant,
                "device": current_device,
                "failed_cameras": [],
                "error": dep_err,
            })
            raise HTTPException(status_code=500, detail=dep_err)
    failed_cams = [cid for cid, ok in (results or {}).items() if not ok]
    if failed_cams:
        if len(failed_cams) == len(results):
            current_model_type, current_model_variant, current_device = prev_type, prev_variant, prev_device
        err_msg = f"Failed to switch model engine to '{next_type}' on camera(s): {', '.join(failed_cams)}"
        await broadcast_message({
            "type": "engine_error",
            "model_type": current_model_type,
            "model_variant": current_model_variant,
            "device": current_device,
            "failed_cameras": failed_cams,
            "error": err_msg,
        })
        raise HTTPException(status_code=500, detail=err_msg)

    await broadcast_message({
        "type": "model_engine_updated",
        "model_type": current_model_type,
        "model_variant": current_model_variant,
        "variant": current_model_variant,
        "device": current_device,
    })
    return {"ok": True, "model_type": current_model_type, "variant": current_model_variant, "device": current_device}


@router.post("/calibration/load", dependencies=[Depends(verify_csrf_and_origin)])
def load_calibration_endpoint(req: CalibrationRequest):
    try:
        safe_path = validate_calibration_path(req.path, live_recorder.base_dir)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    ok = triangulator.load_calibration(str(safe_path))
    if not ok:
        raise HTTPException(status_code=400, detail="Failed to load calibration file")
    return {"ok": True, "calibrated": True}


@router.post("/tpose/reset", dependencies=[Depends(verify_csrf_and_origin)])
async def reset_tpose_endpoint(req: TPoseResetRequest = Body(default_factory=TPoseResetRequest)):
    auto_tpose_calibrator.reset()
    root_tracker.reset_anchor()
    await broadcast_message({"type": "tpose_reset"})
    return {"ok": True}


def _set_performer_height(height_m: float) -> float:
    clamped = max(1.0, min(2.5, float(height_m)))
    auto_tpose_calibrator.target_height = clamped
    root_tracker.target_height = clamped
    if isinstance(auto_tpose_calibrator.calibration_data, dict):
        measured = auto_tpose_calibrator.calibration_data.get("measured_height_m") or clamped
        auto_tpose_calibrator.calibration_data["target_height_m"] = clamped
        if measured > 0:
            auto_tpose_calibrator.calibration_data["scale_factor"] = round(clamped / float(measured), 4)
    return clamped


def _apply_tpose_floor_and_scale(
    joints_3d: List[Dict[str, Any]],
    calibration_data: Optional[Dict[str, Any]],
) -> Tuple[List[Dict[str, Any]], bool]:
    if not joints_3d or not isinstance(calibration_data, dict):
        return joints_3d, False
    scale = float(calibration_data.get("scale_factor") or 1.0)
    floor_y = float(calibration_data.get("floor_y") or 0.0)
    if not (np.isfinite(scale) and 0.2 <= scale <= 5.0 and np.isfinite(floor_y)):
        return joints_3d, False
    out = []
    for j in joints_3d:
        x, y, z = j.get("x"), j.get("y"), j.get("z")
        vis = j.get("visibility", 1.0)
        if x is None or y is None or z is None or (vis is not None and vis <= 0.0):
            out.append(dict(j))
            continue
        out.append({
            **j,
            "x": round(float(x) * scale, 4),
            "y": round((float(y) - floor_y) * scale, 4),
            "z": round(float(z) * scale, 4),
        })
    return out, True


@router.post("/performer_height", dependencies=[Depends(verify_csrf_and_origin)])
async def set_performer_height_endpoint(req: PerformerHeightRequest):
    clamped = _set_performer_height(req.performer_height_m)
    await broadcast_message({"type": "performer_height_updated", "performer_height_m": clamped})
    return {"ok": True, "performer_height_m": clamped}


@router.post("/tpose/force", dependencies=[Depends(verify_csrf_and_origin)])
async def force_tpose_endpoint(req: TPoseForceRequest = Body(default_factory=TPoseForceRequest)):
    if req.target_height_m is not None:
        _set_performer_height(req.target_height_m)
    res = auto_tpose_calibrator.force_calibrate()
    if res:
        cam_kps = {cid: s["landmarks_2d"] for cid, s in camera_manager.get_all_snapshots().items() if s.get("landmarks_2d")}
        if len(cam_kps) >= 2:
            triangulator.calibrate_from_tpose(cam_kps, target_height_m=auto_tpose_calibrator.target_height)
        triangulator.recenter()
        root_tracker.reset_anchor()
        root_tracker.target_height = res.get("target_height_m", auto_tpose_calibrator.target_height)
        await broadcast_message({"type": "tpose_calibrated", "calibration": res, "recenter": True})
        return {"ok": True, "calibration": res}
    return {"ok": False, "error": "No frames buffered"}


@router.post("/recenter", dependencies=[Depends(verify_csrf_and_origin)])
async def recenter_origin_endpoint(req: RecenterRequest = Body(default_factory=RecenterRequest)):
    triangulator.recenter()
    root_tracker.reset_anchor()
    await broadcast_message({"type": "origin_recentered"})
    return {"ok": True}


@router.post("/root_motion", dependencies=[Depends(verify_csrf_and_origin)])
async def set_root_motion_endpoint(req: RootMotionRequest):
    root_tracker.mode = req.mode
    root_tracker.reset_anchor()
    await broadcast_message({"type": "root_motion_updated", "mode": req.mode})
    return {"ok": True, "mode": req.mode}


@router.get("/stream/{cam_id}", dependencies=[Depends(verify_host)])
def mjpeg_stream(cam_id: str):
    try:
        safe_cam_id = validate_safe_id(cam_id, field_name="cam_id")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    worker = camera_manager.get_camera(safe_cam_id)
    if not worker:
        raise HTTPException(status_code=404, detail=f"Camera {safe_cam_id} not found")

    def frame_generator():
        while worker.status in ("running", "starting", "initializing"):
            snap = worker.get_snapshot()
            jpeg_b64 = snap.get("jpeg_base64")
            if jpeg_b64:
                frame_bytes = base64.b64decode(jpeg_b64)
                yield (b"--frame\r\n"
                       b"Content-Type: image/jpeg\r\n\r\n" + frame_bytes + b"\r\n")
            time.sleep(1.0 / max(10.0, worker.target_fps))

    return StreamingResponse(frame_generator(), media_type="multipart/x-mixed-replace; boundary=frame")


# ==============================================================================
# Recording Endpoints
# ==============================================================================

@router.post("/recording/start", dependencies=[Depends(verify_csrf_and_origin)])
async def start_recording_endpoint(req: StartRecordingRequest = Body(default_factory=StartRecordingRequest)):
    take_id = req.take_id
    if take_id:
        try:
            validate_safe_id(take_id, field_name="take_id")
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
    all_snaps = camera_manager.get_all_snapshots()
    active_cams = {
        cid: s for cid, s in all_snaps.items()
        if s.get("status") not in ("offline", "error", "stopped")
    }
    if not active_cams:
        raise HTTPException(status_code=400, detail="No active cameras available to record")

    if req.performer_height_m is not None:
        height_m = _set_performer_height(req.performer_height_m)
    else:
        height_m = auto_tpose_calibrator.target_height

    try:
        res = await asyncio.to_thread(
            live_recorder.start_recording,
            take_id=take_id,
            active_cameras=active_cams,
            performer_height_m=height_m,
            tpose_calibration=auto_tpose_calibrator.calibration_data,
            performer=req.performer,
        )
    except FileExistsError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    await broadcast_message({"type": "recording_started", **res})
    return res


@router.post("/recording/stop", dependencies=[Depends(verify_csrf_and_origin)])
async def stop_recording_endpoint(req: StopRecordingRequest = Body(default_factory=StopRecordingRequest)):
    res = await asyncio.to_thread(live_recorder.stop_recording)
    if not res.get("ok"):
        raise HTTPException(status_code=400, detail=res.get("error", "Failed to stop recording"))

    await broadcast_message({"type": "recording_stopped", **res})

    auto_process = req.auto_process
    if auto_process and res.get("take_id"):
        height = req.performer_height_m or 1.75
        smoother = req.smoother or "savgol"
        clap_times = req.clap_times
        cal_path = triangulator.calibration_path

        await broadcast_message({"type": "processing_started", "take_id": res["take_id"]})
        try:
            proc_res = await asyncio.to_thread(
                live_recorder.process_take,
                take_id=res["take_id"],
                calibration_path=cal_path,
                performer_height_m=height,
                smoother=smoother,
                clap_times=clap_times,
            )
        except ValueError as e:
            proc_res = {"ok": False, "error": str(e), "take_id": res["take_id"]}
        res["processing"] = proc_res
        if proc_res.get("ok"):
            await broadcast_message({"type": "processing_completed", **proc_res})
        else:
            await broadcast_message({"type": "processing_error", **proc_res})

    return res


@router.post("/recording/process", dependencies=[Depends(verify_csrf_and_origin)])
async def process_take_endpoint(req: ProcessTakeRequest):
    if req.take_id:
        try:
            validate_safe_id(req.take_id, field_name="take_id")
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
    cal_path = req.calibration_path or triangulator.calibration_path
    if cal_path:
        try:
            cal_path = str(validate_calibration_path(cal_path, live_recorder.base_dir))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
    await broadcast_message({"type": "processing_started", "take_id": req.take_id})
    try:
        proc_res = await asyncio.to_thread(
            live_recorder.process_take,
            take_id=req.take_id,
            calibration_path=cal_path,
            performer_height_m=req.performer_height_m or 1.75,
            smoother=req.smoother or "savgol",
            clap_times=req.clap_times,
        )
    except ValueError as e:
        proc_res = {"ok": False, "error": str(e), "take_id": req.take_id}
    if proc_res.get("ok"):
        await broadcast_message({"type": "processing_completed", **proc_res})
    else:
        await broadcast_message({"type": "processing_error", **proc_res})
        raise HTTPException(status_code=500, detail=proc_res.get("error", "Processing failed"))
    return proc_res


@router.get("/recording/status", dependencies=[Depends(verify_host)])
def recording_status_endpoint():
    return live_recorder.get_status()


@router.get("/recordings", dependencies=[Depends(verify_host)])
def list_recordings_endpoint():
    return {"takes": live_recorder.list_recordings()}


@router.post("/session/new", dependencies=[Depends(verify_csrf_and_origin)])
def new_session_endpoint():
    """Generates a secure dynamic session token for phone camera ingestion."""
    sid = create_session()
    return {"ok": True, "session_id": sid}


# ==============================================================================
# WebSocket Endpoints
# ==============================================================================

async def handle_desktop_ws(websocket: WebSocket):
    global current_model_type, current_model_variant, current_device, filter_enabled
    origin = websocket.headers.get("origin")
    if not is_allowed_origin(origin):
        logger.warning(f"Rejected desktop WebSocket connection from unauthorized origin: {origin}")
        await websocket.close(code=1008, reason="Forbidden origin")
        return
    host = websocket.headers.get("host")
    if not is_allowed_host(host):
        logger.warning(f"Rejected desktop WebSocket connection from unauthorized host: {host}")
        await websocket.close(code=1008, reason="Forbidden host")
        return

    await websocket.accept()
    logger.info("Live desktop WebSocket client connected")

    cached_devs = camera_manager._cached_devices or []
    best_dev = get_best_onnx_device()

    await websocket.send_json({
        "type": "init",
        "connections": POSE_CONNECTIONS,
        "landmark_names": LANDMARK_NAMES,
        "devices": cached_devs,
        "model_type": current_model_type,
        "model_variant": current_model_variant,
        "device": current_device,
        "best_gpu_device": best_dev,
        "calibrated": triangulator.is_calibrated,
        "root_motion_mode": root_tracker.mode,
        "tpose": auto_tpose_calibrator.get_status(),
    })

    active_websockets.append(websocket)

    try:
        while True:
            data = await websocket.receive_text()
            try:
                msg = json.loads(data)
            except (json.JSONDecodeError, TypeError):
                await websocket.send_json({"type": "error", "message": "Invalid JSON payload"})
                continue
            if not isinstance(msg, dict):
                await websocket.send_json({"type": "error", "message": "Expected JSON object payload"})
                continue
            action = msg.get("action")

            if action == "list_devices":
                devs = await asyncio.to_thread(camera_manager.list_available_devices)
                await websocket.send_json({"type": "devices", "devices": devs})

            elif action == "add_camera":
                raw_cam_id = msg.get("cam_id", f"cam_{int(time.time())}")
                raw_source = msg.get("source", 0)
                name = msg.get("name", "")
                try:
                    cam_id = validate_safe_id(str(raw_cam_id), field_name="cam_id")
                    source = validate_camera_source(raw_source)
                except ValueError as e:
                    await websocket.send_json({"type": "error", "message": str(e)})
                    continue

                await asyncio.to_thread(
                    camera_manager.add_camera,
                    cam_id=cam_id,
                    source=source,
                    name=name,
                    model_type=current_model_type,
                    model_variant=current_model_variant,
                    device=current_device,
                )
                await websocket.send_json({"type": "camera_added", "cam_id": cam_id})

            elif action == "remove_camera":
                raw_cam_id = msg.get("cam_id")
                if raw_cam_id:
                    try:
                        cam_id = validate_safe_id(str(raw_cam_id), field_name="cam_id")
                    except ValueError as e:
                        await websocket.send_json({"type": "error", "message": str(e)})
                        continue
                    await asyncio.to_thread(camera_manager.remove_camera, cam_id)
                    triangulator.remove_camera(cam_id)
                    await websocket.send_json({"type": "camera_removed", "cam_id": cam_id})

            elif action == "set_model_engine":
                prev_type, prev_variant, prev_device = current_model_type, current_model_variant, current_device
                current_model_type = msg.get("model_type", "mediapipe")
                current_model_variant = msg.get("variant", "balanced" if current_model_type in ("rtmpose", "rtm") else "full")
                current_device = msg.get("device", "auto" if current_model_type in ("rtmpose", "rtm") else "cpu")
                results = await asyncio.to_thread(
                    camera_manager.switch_all_engines,
                    current_model_type,
                    current_model_variant,
                    current_device,
                )
                failed_cams = [cid for cid, ok in (results or {}).items() if not ok]
                if failed_cams:
                    if len(failed_cams) == len(results):
                        current_model_type, current_model_variant, current_device = prev_type, prev_variant, prev_device
                    await websocket.send_json({
                        "type": "error",
                        "message": f"Failed to switch model engine on camera(s): {', '.join(failed_cams)}",
                    })
                else:
                    await broadcast_message({
                        "type": "model_engine_updated",
                        "model_type": current_model_type,
                        "model_variant": current_model_variant,
                        "variant": current_model_variant,
                        "device": current_device,
                    })

            elif action == "set_filter":
                filter_enabled = bool(msg.get("enabled", True))
                preset = msg.get("preset")
                mc = msg.get("min_cutoff")
                beta = msg.get("beta")
                if preset:
                    pose_filter.set_preset(preset)
                elif mc is not None or beta is not None:
                    pose_filter.update_parameters(mc, beta)
                await websocket.send_json({
                    "type": "filter_updated",
                    "enabled": filter_enabled,
                    "preset": pose_filter.mode,
                    "min_cutoff": pose_filter.min_cutoff,
                    "beta": pose_filter.beta,
                })

            elif action == "set_performer_height":
                raw_h = msg.get("performer_height_m")
                if raw_h is not None:
                    try:
                        clamped = _set_performer_height(float(raw_h))
                        await websocket.send_json({"type": "performer_height_updated", "performer_height_m": clamped})
                    except (TypeError, ValueError):
                        pass

            elif action == "ping":
                await websocket.send_json({"type": "pong", "time": time.time()})

    except WebSocketDisconnect:
        logger.info("Live desktop WebSocket client disconnected")
    except Exception as e:
        logger.warning(f"Live desktop WebSocket error: {e}")
    finally:
        if websocket in active_websockets:
            active_websockets.remove(websocket)


MAX_INGEST_FRAME_BYTES = 8 * 1024 * 1024  # 8 MB cap per JPEG frame to prevent memory exhaustion


def _decode_jpeg_bytes(raw_bytes: bytes) -> Optional[np.ndarray]:
    if not raw_bytes or len(raw_bytes) > MAX_INGEST_FRAME_BYTES:
        return None
    arr = np.frombuffer(raw_bytes, dtype=np.uint8)
    return cv2.imdecode(arr, cv2.IMREAD_COLOR)


async def handle_phone_ingest_ws(websocket: WebSocket, session_id: str, cam_id: str, name: Optional[str] = None):
    """
    High-performance binary frame ingestion endpoint for wireless mobile phones
    and multi-camera browser streams.
    Receives JPEG image frames over WebSocket, decodes them, and pushes them
    into the CameraManager's virtual camera worker.
    """
    origin = websocket.headers.get("origin")
    if not is_allowed_origin(origin):
        logger.warning(f"Rejected ingest WebSocket connection from unauthorized origin: {origin}")
        await websocket.close(code=1008, reason="Forbidden origin")
        return

    host = websocket.headers.get("host")
    if not is_allowed_host(host):
        logger.warning(f"Rejected ingest WebSocket connection from unauthorized host: {host}")
        await websocket.close(code=1008, reason="Forbidden host")
        return

    token = websocket.query_params.get("token")
    if not is_valid_session(session_id, token=token):
        logger.warning(f"Rejected ingest WebSocket with invalid session_id: {session_id}")
        await websocket.close(code=1008, reason="Invalid or inactive session_id")
        return

    try:
        safe_cam_id = validate_safe_id(cam_id, field_name="cam_id")
    except ValueError:
        logger.warning(f"Rejected ingest WebSocket with invalid cam_id: {cam_id}")
        await websocket.close(code=1008, reason="Invalid cam_id")
        return

    with _ingest_lock:
        if safe_cam_id in _active_ingest_ws:
            logger.warning(f"Rejected duplicate ingest WebSocket for active cam_id '{safe_cam_id}'")
            await websocket.close(code=1008, reason="Camera ID already in use")
            return
        _active_ingest_ws[safe_cam_id] = websocket

    registered_in_mgr = False
    my_worker = None
    try:
        await websocket.accept()
        cam_name = name or (f"Browser ({safe_cam_id})" if safe_cam_id.startswith("browser_") else f"Phone ({safe_cam_id})")
        logger.info(f"Frame ingest client connected for session '{session_id}', cam_id '{safe_cam_id}', name '{cam_name}'")

        # Automatically add or re-activate virtual camera worker
        await asyncio.to_thread(
            camera_manager.add_camera,
            cam_id=safe_cam_id,
            source="websocket",
            name=cam_name,
            model_type=current_model_type,
            model_variant=current_model_variant,
            device=current_device,
        )
        my_worker = camera_manager.get_camera(safe_cam_id)
        registered_in_mgr = True

        while True:
            # Receives either binary frame bytes (JPEG) or text control messages
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                logger.info(f"Mobile camera '{safe_cam_id}' disconnected cleanly")
                break
            if "bytes" in message and message["bytes"]:
                raw_bytes = message["bytes"]
                if len(raw_bytes) > MAX_INGEST_FRAME_BYTES:
                    logger.warning(f"Rejected oversized ingest frame ({len(raw_bytes)} bytes) for '{safe_cam_id}'")
                    await websocket.close(code=1009, reason="Frame exceeds maximum allowed size")
                    break
                frame = await asyncio.to_thread(_decode_jpeg_bytes, raw_bytes)
                if frame is not None:
                    camera_manager.push_frame(safe_cam_id, frame, client_ts=time.time())
            elif "text" in message and message["text"]:
                try:
                    meta = json.loads(message["text"])
                    if meta.get("action") == "set_name" and meta.get("name"):
                        worker = camera_manager.get_camera(safe_cam_id)
                        if worker:
                            worker.name = str(meta["name"])
                    elif meta.get("action") == "ping":
                        await websocket.send_json({"type": "pong", "time": time.time()})
                except Exception:
                    pass
    except WebSocketDisconnect:
        logger.info(f"Mobile camera '{safe_cam_id}' disconnected")
    except Exception as e:
        logger.warning(f"Error on mobile camera ingest for '{safe_cam_id}': {e}")
    finally:
        with _ingest_lock:
            is_current = _active_ingest_ws.get(safe_cam_id) is websocket
            if is_current:
                _active_ingest_ws.pop(safe_cam_id, None)
        if registered_in_mgr and is_current and my_worker is not None:
            if camera_manager.get_camera(safe_cam_id) is my_worker:
                my_worker.mark_disconnected("Phone camera disconnected")


# ==============================================================================
# Frame Broadcast Loop
# ==============================================================================

def _compute_broadcast_pose_state(snapshots: Dict[str, Dict[str, Any]], now: float) -> Tuple[Optional[List[Dict[str, Any]]], str, Dict[str, Any]]:
    """
    Runs triangulation, 1-Euro filtering, T-pose auto-calibration, root tracking,
    and recording logging off the asyncio event loop.
    Only active ('running') cameras with fresh frames feed 3D pose reconstruction.
    """
    active_pose_snaps = {
        cid: s for cid, s in snapshots.items()
        if s.get("status") == "running" and (now - float(s.get("timestamp") or 0.0)) < 1.5
    }

    pose_3d = None
    source_type = "none"

    if len(active_pose_snaps) >= 2:
        cam_kps = {cid: s["landmarks_2d"] for cid, s in active_pose_snaps.items() if s.get("landmarks_2d")}
        cam_res = {
            cid: (int(s.get("width") or 1280), int(s.get("height") or 720))
            for cid, s in active_pose_snaps.items()
            if cid in cam_kps
        }
        triangulated_pts = triangulator.triangulate(cam_kps, camera_resolutions=cam_res)
        if triangulated_pts:
            pose_3d = triangulated_pts
            source_type = "triangulated"

    if pose_3d is None:
        for cid, s in active_pose_snaps.items():
            w3d = s.get("world_landmarks_3d")
            if w3d:
                pose_3d = w3d
                eng = s.get("engine", current_model_type)
                source_type = f"{eng} ({s.get('name', cid)})"
                break

    # 1. Apply 1-Euro jitter filter
    if pose_3d and filter_enabled:
        pose_3d = pose_filter.filter_pose(pose_3d, now)

    # 2. Update T-Pose Auto-Calibrator
    tpose_status = auto_tpose_calibrator.update(pose_3d, now) if pose_3d else auto_tpose_calibrator.get_status()
    if tpose_status.get("just_calibrated"):
        cam_kps = {cid: s["landmarks_2d"] for cid, s in active_pose_snaps.items() if s.get("landmarks_2d")}
        if len(cam_kps) >= 2:
            triangulator.calibrate_from_tpose(cam_kps, target_height_m=auto_tpose_calibrator.target_height)
        triangulator.recenter()
        root_tracker.reset_anchor()
        if tpose_status.get("calibration"):
            root_tracker.target_height = tpose_status["calibration"].get("target_height_m", auto_tpose_calibrator.target_height)

    # 3. Apply Global Root Translation
    primary_snap = next((s for s in active_pose_snaps.values() if s.get("landmarks_2d")), None)
    if pose_3d and primary_snap:
        pose_3d = root_tracker.apply_root_translation(
            joints_3d=pose_3d,
            landmarks_2d=primary_snap.get("landmarks_2d"),
            img_width=primary_snap.get("width", 640),
            img_height=primary_snap.get("height", 480),
            is_triangulated=(source_type == "triangulated"),
        )

    # 4. Apply T-Pose floor & metric scale to uncalibrated single-camera live 3D poses
    tpose_applied = False
    if pose_3d and source_type != "triangulated" and auto_tpose_calibrator.calibration_data:
        pose_3d, tpose_applied = _apply_tpose_floor_and_scale(pose_3d, auto_tpose_calibrator.calibration_data)

    # Record live 3D pose trajectory if recording
    if pose_3d and live_recorder.is_recording:
        live_recorder.record_live_pose_3d(pose_3d, now, source_type, tpose_applied=tpose_applied)

    return pose_3d, source_type, tpose_status


async def broadcast_loop():
    """
    Broadcasts camera snapshots, 2D landmarks, 3D triangulated joints, and telemetry.
    """
    target_interval = 1.0 / 30.0

    while True:
        t0 = time.time()
        try:
            if active_websockets:
                snapshots = camera_manager.get_all_snapshots()
                now = time.time()

                pose_3d, source_type, tpose_status = await asyncio.to_thread(
                    _compute_broadcast_pose_state, snapshots, now
                )

                payload = {
                    "type": "stream_update",
                    "timestamp": now,
                    "recording": live_recorder.get_status(),
                    "model_engine": current_model_type,
                    "model_variant": current_model_variant,
                    "device": current_device,
                    "root_motion_mode": root_tracker.mode,
                    "filter_enabled": filter_enabled,
                    "filter_preset": pose_filter.mode,
                    "tpose": tpose_status,
                    "cameras": {
                        cid: {
                            "cam_id": s["cam_id"],
                            "name": s["name"],
                            "source": str(s["source"]),
                            "status": s["status"],
                            "error": s["error"],
                            "fps": s["fps"],
                            "latency_ms": s["latency_ms"],
                            "engine": s.get("engine", current_model_type),
                            "width": s["width"],
                            "height": s["height"],
                            "landmarks_2d": s["landmarks_2d"],
                            "image": s["jpeg_base64"],
                        }
                        for cid, s in snapshots.items()
                    },
                    "pose_3d": {
                        "source": source_type,
                        "joints": pose_3d,
                    } if pose_3d else None,
                    "calibrated": triangulator.is_calibrated,
                }

                dead_sockets = []
                for ws in list(active_websockets):
                    try:
                        await ws.send_json(payload)
                    except Exception:
                        dead_sockets.append(ws)

                for ws in dead_sockets:
                    if ws in active_websockets:
                        active_websockets.remove(ws)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning(f"Error in broadcast_loop iteration: {e}", exc_info=True)

        elapsed = time.time() - t0
        sleep_time = max(0.005, target_interval - elapsed)
        await asyncio.sleep(sleep_time)


# ==============================================================================
# Router Lifecycle Init & Shutdown
# ==============================================================================

def start_live_broadcast():
    global _broadcast_task
    if _broadcast_task is None or _broadcast_task.done():
        _broadcast_task = asyncio.create_task(broadcast_loop())
    return _broadcast_task


def shutdown_live_stream():
    global _broadcast_task
    if _broadcast_task and not _broadcast_task.done():
        _broadcast_task.cancel()
    if live_recorder.is_recording:
        try:
            live_recorder.stop_recording()
        except Exception as e:
            logger.warning(f"Error stopping active recording during shutdown: {e}")
    try:
        camera_manager.shutdown_all()
    except Exception as e:
        logger.warning(f"Error shutting down cameras during shutdown: {e}")
    with _ingest_lock:
        _active_ingest_ws.clear()
    active_websockets.clear()
    camera_manager.shutdown_all()
