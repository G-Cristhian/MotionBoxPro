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
import time
from typing import Dict, List, Optional, Any, Union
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
    pass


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


@router.get("/cameras")
async def list_cameras():
    devices = await asyncio.to_thread(camera_manager.list_available_devices)
    active = camera_manager.get_all_snapshots()
    return {"devices": devices, "active": active}


@router.get("/active")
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
    await broadcast_message({"type": "camera_removed", "cam_id": safe_cam_id})
    return {"ok": ok, "cam_id": safe_cam_id}


@router.post("/model/engine", dependencies=[Depends(verify_csrf_and_origin)])
async def set_model_engine_endpoint(req: ModelEngineRequest):
    global current_model_type, current_model_variant, current_device
    current_model_type = req.model_type
    current_model_variant = req.model_variant or ("balanced" if req.model_type in ("rtmpose", "rtm") else "full")
    current_device = req.device or ("auto" if req.model_type in ("rtmpose", "rtm") else "cpu")

    await broadcast_message({
        "type": "engine_loading",
        "model_type": current_model_type,
        "model_variant": current_model_variant,
        "device": current_device,
    })

    await asyncio.to_thread(
        camera_manager.switch_all_engines,
        current_model_type,
        current_model_variant,
        current_device,
    )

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


@router.post("/tpose/force", dependencies=[Depends(verify_csrf_and_origin)])
async def force_tpose_endpoint(req: TPoseForceRequest = Body(default_factory=TPoseForceRequest)):
    res = auto_tpose_calibrator.force_calibrate()
    if res:
        cam_kps = {cid: s["landmarks_2d"] for cid, s in camera_manager.get_all_snapshots().items() if s.get("landmarks_2d")}
        if len(cam_kps) >= 2:
            triangulator.calibrate_from_tpose(cam_kps, target_height_m=auto_tpose_calibrator.target_height)
        triangulator.recenter()
        root_tracker.reset_anchor()
        root_tracker.default_height = res.get("target_height_m", 1.75)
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

    try:
        res = live_recorder.start_recording(take_id=take_id, active_cameras=active_cams)
    except FileExistsError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    await broadcast_message({"type": "recording_started", **res})
    return res


@router.post("/recording/stop", dependencies=[Depends(verify_csrf_and_origin)])
async def stop_recording_endpoint(req: StopRecordingRequest = Body(default_factory=StopRecordingRequest)):
    res = live_recorder.stop_recording()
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
            msg = json.loads(data)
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
                    await websocket.send_json({"type": "camera_removed", "cam_id": cam_id})

            elif action == "set_model_engine":
                current_model_type = msg.get("model_type", "mediapipe")
                current_model_variant = msg.get("variant", "balanced" if current_model_type in ("rtmpose", "rtm") else "full")
                current_device = msg.get("device", "auto" if current_model_type in ("rtmpose", "rtm") else "cpu")
                await asyncio.to_thread(
                    camera_manager.switch_all_engines,
                    current_model_type,
                    current_model_variant,
                    current_device,
                )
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

            elif action == "ping":
                await websocket.send_json({"type": "pong", "time": time.time()})

    except WebSocketDisconnect:
        logger.info("Live desktop WebSocket client disconnected")
    except Exception as e:
        logger.warning(f"Live desktop WebSocket error: {e}")
    finally:
        if websocket in active_websockets:
            active_websockets.remove(websocket)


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
    except ValueError as e:
        logger.warning(f"Rejected ingest WebSocket with invalid cam_id: {cam_id}")
        await websocket.close(code=1008, reason="Invalid cam_id")
        return

    await websocket.accept()
    cam_name = name or (f"Browser ({safe_cam_id})" if safe_cam_id.startswith("browser_") else f"Phone ({safe_cam_id})")
    logger.info(f"Frame ingest client connected for session '{session_id}', cam_id '{safe_cam_id}', name '{cam_name}'")

    # Automatically add or re-activate virtual camera worker
    camera_manager.add_camera(
        cam_id=safe_cam_id,
        source="websocket",
        name=cam_name,
        model_type=current_model_type,
        model_variant=current_model_variant,
        device=current_device,
    )

    try:
        while True:
            # Receives either binary frame bytes (JPEG) or text control messages
            message = await websocket.receive()
            if "bytes" in message and message["bytes"]:
                raw_bytes = message["bytes"]
                arr = np.frombuffer(raw_bytes, dtype=np.uint8)
                frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                if frame is not None:
                    camera_manager.push_frame(cam_id, frame, client_ts=time.time())
            elif "text" in message and message["text"]:
                try:
                    meta = json.loads(message["text"])
                    if meta.get("action") == "set_name" and meta.get("name"):
                        worker = camera_manager.get_camera(cam_id)
                        if worker:
                            worker.name = str(meta["name"])
                    elif meta.get("action") == "ping":
                        await websocket.send_json({"type": "pong", "time": time.time()})
                except Exception:
                    pass
    except WebSocketDisconnect:
        logger.info(f"Mobile camera '{cam_id}' disconnected")
    except Exception as e:
        logger.warning(f"Error on mobile camera ingest for '{cam_id}': {e}")
    finally:
        worker = camera_manager.get_camera(cam_id)
        if worker:
            worker.status = "offline"
            worker.error_message = "Phone camera disconnected"


# ==============================================================================
# Frame Broadcast Loop
# ==============================================================================

async def broadcast_loop():
    """
    Broadcasts camera snapshots, 2D landmarks, 3D triangulated joints, and telemetry.
    """
    target_interval = 1.0 / 30.0

    while True:
        t0 = time.time()
        if active_websockets:
            snapshots = camera_manager.get_all_snapshots()
            now = time.time()

            pose_3d = None
            source_type = "none"

            if len(snapshots) >= 2:
                cam_kps = {cid: s["landmarks_2d"] for cid, s in snapshots.items() if s.get("landmarks_2d")}
                triangulated_pts = triangulator.triangulate(cam_kps)
                if triangulated_pts:
                    pose_3d = triangulated_pts
                    source_type = "triangulated"

            if pose_3d is None:
                for cid, s in snapshots.items():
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
                cam_kps = {cid: s["landmarks_2d"] for cid, s in snapshots.items() if s.get("landmarks_2d")}
                if len(cam_kps) >= 2:
                    triangulator.calibrate_from_tpose(cam_kps, target_height_m=auto_tpose_calibrator.target_height)
                triangulator.recenter()
                root_tracker.reset_anchor()
                if tpose_status.get("calibration"):
                    root_tracker.default_height = tpose_status["calibration"].get("target_height_m", 1.75)

            # 3. Apply Global Root Translation
            primary_snap = next((s for s in snapshots.values() if s.get("landmarks_2d")), None)
            if pose_3d and primary_snap:
                pose_3d = root_tracker.apply_root_translation(
                    joints_3d=pose_3d,
                    landmarks_2d=primary_snap.get("landmarks_2d"),
                    img_width=primary_snap.get("width", 640),
                    img_height=primary_snap.get("height", 480),
                    is_triangulated=(source_type == "triangulated"),
                )

            # Record live 3D pose trajectory if recording
            if pose_3d and live_recorder.is_recording:
                live_recorder.record_live_pose_3d(pose_3d, now, source_type)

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
    camera_manager.shutdown_all()
