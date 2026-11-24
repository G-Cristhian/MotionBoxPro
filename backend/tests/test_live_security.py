"""
Unit tests for security fixes on Live Streaming feature:
1. WebSocket origin checks on /ws/live and /ws/live/ingest
2. Session ID and camera ID validation on frame ingestion
3. Cross-site form post CSRF protections on state-modifying POST endpoints
4. Path traversal prevention on take_id, cam_id, and calibration paths
5. Camera source validation prohibiting arbitrary local files
"""
from pathlib import Path
import pytest
from starlette.websockets import WebSocketDisconnect

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient

import api
from live_stream.security import (
    is_allowed_origin,
    is_allowed_host,
    extract_hostname,
    create_session,
    is_valid_session,
    validate_safe_id,
    validate_camera_source,
    validate_calibration_path,
    register_session,
    unregister_session,
)
from live_stream.live_recorder import LiveRecorder


@pytest.fixture
def client():
    with TestClient(api.app) as c:
        yield c


class MockDetector:
    """Mock detector to prevent MediaPipe / RTMPose background runtime initialization in unit tests."""
    def __init__(self, model_type="mediapipe", variant="full", device="cpu"):
        self.model_name = model_type
        self.model_variant = variant
        self.device = device or "cpu"

    def detect(self, rgb_frame, frame_ms):
        return [], []

    def close(self):
        pass


@pytest.fixture(autouse=True)
def mock_live_detector(monkeypatch):
    monkeypatch.setattr(
        "live_stream.camera_stream.create_live_detector",
        lambda model_type="mediapipe", variant="full", device="auto": MockDetector(model_type, variant, device),
    )


# ==============================================================================
# 1. WebSocket Origin and Session Security
# ==============================================================================

def test_websocket_live_rejects_unauthorized_origin(client):
    """Browsers connecting from evil.com must be rejected with 1008 policy violation."""
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/ws/live", headers={"origin": "http://evil.com"}):
            pass
    assert exc_info.value.code == 1008


def test_websocket_live_rejects_null_origin(client):
    """Sandboxed iframes with origin null must be rejected."""
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/ws/live", headers={"origin": "null"}):
            pass
    assert exc_info.value.code == 1008


def test_websocket_live_accepts_allowed_origin(client):
    """Allowed frontend origin is permitted."""
    with client.websocket_connect("/ws/live", headers={"origin": "http://localhost:5173"}) as ws:
        data = ws.receive_json()
        assert data.get("type") == "init"


def test_websocket_live_accepts_non_browser_no_origin(client):
    """Desktop / native client without origin header is accepted."""
    with client.websocket_connect("/ws/live") as ws:
        data = ws.receive_json()
        assert data.get("type") == "init"


def test_websocket_ingest_rejects_unauthorized_origin(client):
    """Ingest endpoint rejects unauthorized origin."""
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/ws/live/ingest/main/cam0", headers={"origin": "http://malicious.org"}):
            pass
    assert exc_info.value.code == 1008


def test_websocket_ingest_rejects_invalid_session_id(client):
    """Ingest endpoint checks session_id against active sessions and rejects unknown ones."""
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect(
            "/ws/live/ingest/unknown_session_123/cam0",
            headers={"origin": "http://localhost:5173"},
        ):
            pass
    assert exc_info.value.code == 1008


def test_websocket_ingest_rejects_traversal_cam_id(client):
    """Ingest endpoint rejects path traversal in cam_id."""
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect(
            "/ws/live/ingest/main/.._bad_cam",
            headers={"origin": "http://localhost:5173"},
        ):
            pass
    assert exc_info.value.code == 1008


def test_websocket_ingest_accepts_valid_session(client):
    """Ingest endpoint accepts registered session and safe cam_id."""
    with client.websocket_connect(
        "/ws/live/ingest/main/phone_cam01",
        headers={"origin": "http://localhost:5173"},
    ) as ws:
        ws.send_text('{"action": "ping"}')
        resp = ws.receive_json()
        assert resp.get("type") == "pong"


# ==============================================================================
# 2. CSRF & Form Post Protections
# ==============================================================================

@pytest.mark.parametrize("endpoint", [
    "/api/live/recording/start",
    "/api/live/recording/stop",
    "/api/live/tpose/reset",
    "/api/live/tpose/force",
    "/api/live/recenter",
])
def test_post_endpoints_reject_form_posts(client, endpoint):
    """Plain cross-site HTML form posts (url-encoded or plain text) must be rejected."""
    # 1. URL encoded form post
    res_form = client.post(
        endpoint,
        data={"some_field": "val"},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert res_form.status_code == 415

    # 2. Plain text post
    res_text = client.post(
        endpoint,
        content="some plain text",
        headers={"Content-Type": "text/plain"},
    )
    assert res_text.status_code == 415


@pytest.mark.parametrize("endpoint", [
    "/api/live/recording/start",
    "/api/live/recording/stop",
    "/api/live/tpose/reset",
    "/api/live/tpose/force",
    "/api/live/recenter",
])
def test_post_endpoints_reject_unauthorized_origin(client, endpoint):
    """Cross-site fetch with Origin header from attacker site is rejected with 403."""
    res = client.post(
        endpoint,
        json={},
        headers={"Origin": "https://attacker.com"},
    )
    assert res.status_code == 403


def test_post_endpoints_accept_json_allowed_origin(client):
    """Legitimate JSON requests from allowed origins succeed."""
    res_reset = client.post(
        "/api/live/tpose/reset",
        json={},
        headers={"Origin": "http://localhost:5173"},
    )
    assert res_reset.status_code == 200
    assert res_reset.json() == {"ok": True}

    res_recenter = client.post(
        "/api/live/recenter",
        json={},
        headers={"Origin": "http://localhost:5173"},
    )
    assert res_recenter.status_code == 200
    assert res_recenter.json() == {"ok": True}


# ==============================================================================
# 3. Path Traversal & Name Validation
# ==============================================================================

def test_live_recorder_rejects_take_id_traversal(tmp_path):
    """LiveRecorder rejects take_id containing path traversal sequences."""
    recorder = LiveRecorder(base_output_dir=tmp_path / "output")
    with pytest.raises(ValueError, match="Invalid take_id"):
        recorder.start_recording(take_id="../../outside")

    res = recorder.process_take(take_id="../../outside")
    assert res["ok"] is False
    assert "Invalid take_id" in res["error"]


def test_live_recorder_rejects_cam_id_traversal(tmp_path):
    """LiveRecorder rejects cam_id containing path traversal sequences."""
    recorder = LiveRecorder(base_output_dir=tmp_path / "output")
    with pytest.raises(ValueError, match="Invalid cam_id"):
        recorder.start_recording(
            take_id="valid_take",
            active_cameras={"../cam_bad": {"source": 0}},
        )

    recorder.start_recording(take_id="valid_take", active_cameras={})
    import numpy as np
    mock_frame = np.zeros((100, 100, 3), dtype=np.uint8)
    with pytest.raises(ValueError, match="Invalid cam_id"):
        recorder.record_camera_frame("../cam_bad", mock_frame, 0.0)


def test_calibration_load_rejects_path_traversal(client, tmp_path):
    """
    POST /api/live/calibration/load rejects paths attempting to read arbitrary files.
    Uses a valid rig file placed outside base_dir to guarantee the test fails if
    validate_calibration_path is removed or bypassed.
    """
    from mocap_pipeline.io import save_rig
    from tests.conftest import make_rig
    from live_stream import live_router

    # Create a valid calibration file outside the live_recorder.base_dir
    output_dir = tmp_path / "app_output"
    output_dir.mkdir()
    live_router.live_recorder.base_dir = output_dir

    outside_file = tmp_path / "valid_outside_rig.json"
    rig = make_rig()
    save_rig(rig, str(outside_file))
    assert outside_file.exists()

    # 1. Direct unit test of validate_calibration_path
    with pytest.raises(ValueError, match="Calibration path traversal detected"):
        validate_calibration_path(str(outside_file), output_dir)

    with pytest.raises(ValueError, match="not found or not a JSON file"):
        validate_calibration_path("non_existent.json", output_dir)

    # 2. Endpoint check with valid external JSON (fails with 200 if security check removed)
    res = client.post(
        "/api/live/calibration/load",
        json={"path": str(outside_file)},
        headers={"Origin": "http://localhost:5173"},
    )
    assert res.status_code == 400
    assert "traversal detected" in res.json().get("detail", "").lower() or "outside output directory" in res.json().get("detail", "").lower()

    # 3. Non-json file
    res2 = client.post(
        "/api/live/calibration/load",
        json={"path": "/etc/passwd"},
        headers={"Origin": "http://localhost:5173"},
    )
    assert res2.status_code == 400


# ==============================================================================
# 4. Camera Source Security (No local files)
# ==============================================================================

def test_camera_source_rejects_local_file_paths(client):
    """Camera source cannot be an arbitrary local file path."""
    with pytest.raises(ValueError, match="Local file paths are not permitted"):
        validate_camera_source("/etc/shadow")

    with pytest.raises(ValueError, match="Local file paths are not permitted"):
        validate_camera_source("C:\\Windows\\System32\\cmd.exe")

    with pytest.raises(ValueError, match="Local file paths are not permitted"):
        validate_camera_source("test_video.mp4")

    # REST endpoint rejection
    res = client.post(
        "/api/live/cameras/add",
        json={"cam_id": "test_cam", "source": "/etc/shadow"},
        headers={"Origin": "http://localhost:5173"},
    )
    assert res.status_code == 400
    assert "Local file paths are not permitted" in res.json().get("detail", "")


def test_camera_source_allows_valid_types():
    """Camera source allows numeric indexes, 'websocket', and rtsp/http streams."""
    assert validate_camera_source(0) == 0
    assert validate_camera_source("0") == 0
    assert validate_camera_source("1") == 1
    assert validate_camera_source("websocket") == "websocket"
    assert validate_camera_source("rtsp://192.168.1.10:554/live") == "rtsp://192.168.1.10:554/live"
    assert validate_camera_source("http://192.168.1.10:8080/video") == "http://192.168.1.10:8080/video"
    assert validate_camera_source("https://example.com/stream.m3u8") == "https://example.com/stream.m3u8"


# ==============================================================================
# 5. Live Router WebSockets & Phone Ingest Path (live_router.py:416, :536)
# ==============================================================================

def test_websocket_live_desktop_actions(client):
    """
    Tests live_router.py:416 handle_desktop_ws message protocol:
    init, list_devices, set_filter, and ping.
    """
    import json
    with client.websocket_connect("/ws/live", headers={"origin": "http://localhost:5173"}) as ws:
        # 1. Init payload
        init_data = ws.receive_json()
        assert init_data.get("type") == "init"
        assert "connections" in init_data
        assert "landmark_names" in init_data
        assert "devices" in init_data
        assert "model_type" in init_data
        assert "tpose" in init_data

        # 2. Ping
        ws.send_text(json.dumps({"action": "ping"}))
        pong = ws.receive_json()
        assert pong.get("type") == "pong"
        assert "time" in pong

        # 3. List devices
        ws.send_text(json.dumps({"action": "list_devices"}))
        devs = ws.receive_json()
        assert devs.get("type") == "devices"
        assert "devices" in devs

        # 4. Set filter preset
        ws.send_text(json.dumps({"action": "set_filter", "enabled": True, "preset": "fast"}))
        f_resp = ws.receive_json()
        assert f_resp.get("type") == "filter_updated"
        assert f_resp.get("enabled") is True
        assert f_resp.get("preset") == "fast"


def test_websocket_phone_ingest_and_phone_path(client):
    """
    Tests live_router.py:536 handle_phone_ingest_ws and phone virtual camera path:
    auto-adds virtual worker, receives JPEG frames, handles metadata, and sets offline on disconnect.
    """
    import json
    import cv2
    import numpy as np
    from live_stream import live_router

    cam_id = "phone_ingest_test"
    with client.websocket_connect(f"/ws/live/ingest/main/{cam_id}", headers={"origin": "http://localhost:5173"}) as ws:
        worker = live_router.camera_manager.get_camera(cam_id)
        assert worker is not None
        assert worker.is_virtual is True

        # Send control metadata to rename phone
        ws.send_text(json.dumps({"action": "set_name", "name": "Studio iPhone 15"}))

        # Send binary JPEG frame over the phone path
        dummy_frame = np.full((240, 320, 3), 110, dtype=np.uint8)
        ok, encoded = cv2.imencode(".jpg", dummy_frame)
        assert ok is True
        ws.send_bytes(encoded.tobytes())

        # Sync with ping to ensure message processing
        ws.send_text(json.dumps({"action": "ping"}))
        pong = ws.receive_json()
        assert pong.get("type") == "pong"

        # Verify virtual worker updated from ingested frame
        assert worker.name == "Studio iPhone 15"
        assert worker.frame_width == 320
        assert worker.frame_height == 240
        assert worker.status == "running"

        snap = worker.get_snapshot()
        assert snap["error"] is None
        assert snap["name"] == "Studio iPhone 15"

    # On disconnect, worker transitions to offline
    import time
    for _ in range(30):
        if worker.status == "offline":
            break
        time.sleep(0.02)
    assert worker.status == "offline"


# ==============================================================================
# 6. Website live_recorder.py (start, stop, process take, and endpoints)
# ==============================================================================

def test_live_recorder_start_stop_process_lifecycle(tmp_path):
    """
    Tests website copy of live_recorder.py:
    start_recording, frame and 3D pose trajectory ingestion, stop_recording,
    process_take BVH/JSON export, and listing.
    """
    import numpy as np
    from tests.synthetic_scene import pose_at
    from live_stream.live_recorder import CameraVideoWriter

    # Video writer test
    video_path = tmp_path / "test_writer.mp4"
    writer = CameraVideoWriter(video_path, fps=30.0, width=320, height=240)
    for _ in range(10):
        writer.write_frame(np.full((240, 320, 3), 90, dtype=np.uint8))
    writer.close()
    assert video_path.exists()
    assert writer.frames_written == 10

    # Live recorder lifecycle
    recorder = LiveRecorder(base_output_dir=tmp_path / "recordings")
    active_cams = {
        "cam0": {"name": "Camera 0", "source": 0, "width": 320, "height": 240, "fps": 30.0},
        "cam1": {"name": "Camera 1", "source": 1, "width": 320, "height": 240, "fps": 30.0},
    }

    start_res = recorder.start_recording(take_id="rec_take_01", active_cameras=active_cams)
    assert start_res["ok"] is True
    assert recorder.is_recording is True

    take_dir = Path(start_res["take_dir"])
    assert take_dir.exists()

    for f in range(20):
        t = f / 30.0
        frame0 = np.full((240, 320, 3), 40 + f, dtype=np.uint8)
        frame1 = np.full((240, 320, 3), 70 + f, dtype=np.uint8)
        raw_pts = pose_at(t)
        joints_3d = [
            {"index": j, "x": float(raw_pts[j, 0]), "y": float(raw_pts[j, 1]), "z": float(raw_pts[j, 2]), "visibility": 1.0}
            for j in range(33)
        ]
        recorder.record_camera_frame("cam0", frame0, recorder.start_time + t, world_landmarks_3d=joints_3d)
        recorder.record_camera_frame("cam1", frame1, recorder.start_time + t, world_landmarks_3d=joints_3d)
        recorder.record_live_pose_3d(joints_3d, recorder.start_time + t)

    stop_res = recorder.stop_recording()
    assert stop_res["ok"] is True
    assert recorder.is_recording is False
    assert (take_dir / "cam0.mp4").exists()
    assert (take_dir / "cam1.mp4").exists()
    assert (take_dir / "take_info.json").exists()

    proc_res = recorder.process_take(take_id="rec_take_01", performer_height_m=1.75, smoother="savgol")
    assert proc_res["ok"] is True
    assert proc_res["bvh_exists"] is True
    assert Path(proc_res["bvh_path"]).exists()
    assert Path(proc_res["json_path"]).exists()

    takes = recorder.list_recordings()
    assert len(takes) >= 1
    assert any(t["take_id"] == "rec_take_01" and t["has_bvh"] for t in takes)


def test_recording_rest_endpoints(client, tmp_path, monkeypatch):
    """Tests /api/live/recording REST endpoints for status and listing."""
    from live_stream import live_router

    test_rec = LiveRecorder(base_output_dir=tmp_path / "server_recs")
    monkeypatch.setattr(live_router, "live_recorder", test_rec)
    live_router.camera_manager.set_recorder(test_rec)

    # Health status includes recording info
    res = client.get("/api/live/health")
    assert res.status_code == 200
    assert "recording" in res.json()
    assert res.json()["recording"]["is_recording"] is False

    # Status endpoint
    status_res = client.get("/api/live/recording/status")
    assert status_res.status_code == 200
    assert status_res.json()["is_recording"] is False

    # Recordings list endpoint
    list_res = client.get("/api/live/recordings")
    assert list_res.status_code == 200
    assert "takes" in list_res.json()


# ==============================================================================
# 7. Additional Security Hardening Tests (Review Findings on PR #150)
# ==============================================================================

def test_safe_id_rejects_trailing_newline():
    """SAFE_ID_RE must reject strings ending in newlines (preventing regex $ match-before-newline bypass)."""
    with pytest.raises(ValueError, match="Invalid identifier"):
        validate_safe_id("take_01\n")

    with pytest.raises(ValueError, match="Invalid cam_id"):
        validate_safe_id("cam0\n", field_name="cam_id")

    assert is_valid_session("main\n") is False
    assert register_session("session_123\n") is False


def test_websocket_wildcard_cors_origins(monkeypatch, client):
    """MOCAP_CORS_ORIGINS=* allows any non-null origin on WebSockets."""
    monkeypatch.setenv("MOCAP_CORS_ORIGINS", "*")
    assert is_allowed_origin("http://192.168.1.105:5173") is True
    assert is_allowed_origin("http://random-domain.internal:3000") is True
    # 'null' origin from sandboxed iframe is still rejected
    assert is_allowed_origin("null") is False

    with client.websocket_connect(
        "/ws/live", headers={"origin": "http://192.168.1.105:5173"}
    ) as ws:
        data = ws.receive_json()
        assert data.get("type") == "init"


def test_get_routes_reject_forbidden_host(client):
    """GET routes under /api/live reject requests with forbidden Host headers (DNS rebinding protection)."""
    # 1. /api/live/recording/status
    res = client.get("/api/live/recording/status", headers={"host": "attacker.com"})
    assert res.status_code == 403
    assert res.json()["detail"] == "Forbidden host"

    # 2. /api/live/recordings
    res = client.get("/api/live/recordings", headers={"host": "evil.org"})
    assert res.status_code == 403

    # 3. /api/live/stream/cam0
    res = client.get("/api/live/stream/cam0", headers={"host": "rebinding.attacker.xyz"})
    assert res.status_code == 403

    # 4. Valid host (localhost or testserver) succeeds
    res_valid = client.get("/api/live/recording/status", headers={"host": "localhost:8000"})
    assert res_valid.status_code == 200


def test_websocket_rejects_forbidden_host(client):
    """WebSockets reject handshake if Host header is unauthorized."""
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/ws/live", headers={"host": "evil.com"}):
            pass
    assert exc_info.value.code == 1008

    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/ws/live/ingest/main/cam0", headers={"host": "evil.com"}):
            pass
    assert exc_info.value.code == 1008


def test_live_recorder_refuses_existing_take_overwrite(tmp_path):
    """LiveRecorder refuses to overwrite an existing take directory."""
    rec_dir = tmp_path / "recordings"
    recorder = LiveRecorder(base_output_dir=rec_dir)

    res1 = recorder.start_recording(take_id="take_dup_01", active_cameras={})
    assert res1["ok"] is True
    recorder.stop_recording()

    # Second start with same take_id must raise FileExistsError
    with pytest.raises(FileExistsError, match="already exists"):
        recorder.start_recording(take_id="take_dup_01", active_cameras={})


def test_start_recording_endpoint_refuses_existing_take(client, tmp_path, monkeypatch):
    """POST /api/live/recording/start returns 409 Conflict if take_id already exists."""
    from live_stream import live_router

    test_rec = LiveRecorder(base_output_dir=tmp_path / "server_recs")
    monkeypatch.setattr(live_router, "live_recorder", test_rec)
    live_router.camera_manager.set_recorder(test_rec)

    monkeypatch.setattr(
        live_router.camera_manager,
        "get_all_snapshots",
        lambda: {"cam0": {"width": 640, "height": 480, "fps": 30.0}},
    )

    # Start first time
    res1 = client.post("/api/live/recording/start", json={"take_id": "take_exist_test"})
    assert res1.status_code == 200
    assert res1.json()["ok"] is True

    # Stop recording
    client.post("/api/live/recording/stop", json={})

    # Start second time with same take_id
    res2 = client.post("/api/live/recording/start", json={"take_id": "take_exist_test"})
    assert res2.status_code == 409
    assert "already exists" in res2.json()["detail"]


def test_session_token_and_stream_token(client, monkeypatch):
    """
    Tests dynamic session token creation and MOCAP_STREAM_TOKEN enforcement:
    1. /api/live/session/new issues a random session token.
    2. Phone ingest accepts the registered dynamic session token.
    3. When MOCAP_STREAM_TOKEN is set, connections without the token are rejected.
    """
    # 1. Create dynamic session token
    res = client.post("/api/live/session/new", json={})
    assert res.status_code == 200
    token = res.json()["session_id"]
    assert len(token) >= 16
    assert is_valid_session(token) is True

    # Ingest works with dynamic session token
    with client.websocket_connect(
        f"/ws/live/ingest/{token}/phone_test",
        headers={"origin": "http://localhost:5173"},
    ) as ws:
        ws.send_text('{"action": "ping"}')
        resp = ws.receive_json()
        assert resp.get("type") == "pong"

    # 2. Configure MOCAP_STREAM_TOKEN
    monkeypatch.setenv("MOCAP_STREAM_TOKEN", "secret123")

    # Ingest without token is rejected
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect(
            "/ws/live/ingest/main/phone_test",
            headers={"origin": "http://localhost:5173"},
        ):
            pass
    assert exc_info.value.code == 1008

    # Ingest with token query param succeeds
    with client.websocket_connect(
        "/ws/live/ingest/main/phone_test?token=secret123",
        headers={"origin": "http://localhost:5173"},
    ) as ws:
        ws.send_text('{"action": "ping"}')
        resp = ws.receive_json()
        assert resp.get("type") == "pong"


def test_process_take_sync_offsets_mapping_dict_and_list(tmp_path, monkeypatch):
    """
    Verifies that process_take correctly maps camera frame offsets / clap times
    by camera ID and registered metadata order, rather than arbitrary filename sorting.
    """
    import numpy as np
    recorder = LiveRecorder(base_output_dir=tmp_path / "sync_test_recs")
    active_cams = {
        "cam_z": {"name": "Camera Z", "source": 0, "width": 320, "height": 240, "fps": 30.0},
        "cam_a": {"name": "Camera A", "source": 1, "width": 320, "height": 240, "fps": 30.0},
    }

    start_res = recorder.start_recording(take_id="sync_take_01", active_cameras=active_cams)
    assert start_res["ok"] is True

    # Record 5 dummy frames for both cameras
    for f in range(5):
        t = f / 30.0
        frame = np.full((240, 320, 3), 50, dtype=np.uint8)
        recorder.record_camera_frame("cam_z", frame, recorder.start_time + t)
        recorder.record_camera_frame("cam_a", frame, recorder.start_time + t)

    stop_res = recorder.stop_recording()
    assert stop_res["ok"] is True

    captured_calls = []

    def mock_run_pipeline(*args, **kwargs):
        captured_calls.append(kwargs)
        Path(kwargs["out_path"]).touch()
        Path(kwargs["out_path"]).with_suffix(".bvh").touch()

    import mocap_pipeline.run_pipeline
    monkeypatch.setattr(mocap_pipeline.run_pipeline, "run", mock_run_pipeline)

    # 1. Test dict mapping: cam_z -> 0.5, cam_a -> 0.1
    recorder.process_take(
        take_id="sync_take_01",
        clap_times={"cam_z": 0.5, "cam_a": 0.1},
    )
    assert len(captured_calls) == 1
    call1 = captured_calls[0]
    v_stems1 = [Path(p).stem for p in call1["video_paths"]]
    claps1 = call1["clap_times"]
    assert len(v_stems1) == 2
    for stem, c in zip(v_stems1, claps1):
        if stem == "cam_z":
            assert c == 0.5
        elif stem == "cam_a":
            assert c == 0.1

    # 2. Test list mapping: [0.5, 0.1] corresponding to registered order ["cam_z", "cam_a"]
    captured_calls.clear()
    recorder.process_take(
        take_id="sync_take_01",
        clap_times=[0.5, 0.1],
    )
    assert len(captured_calls) == 1
    call2 = captured_calls[0]
    v_stems2 = [Path(p).stem for p in call2["video_paths"]]
    claps2 = call2["clap_times"]
    assert len(v_stems2) == 2
    for stem, c in zip(v_stems2, claps2):
        if stem == "cam_z":
            assert c == 0.5
        elif stem == "cam_a":
            assert c == 0.1


def test_disconnected_and_offline_cameras_excluded_from_take(tmp_path, client, monkeypatch):
    """
    Verifies that disconnected and offline cameras do not join subsequent takes.
    """
    from live_stream import live_router

    recorder = LiveRecorder(base_output_dir=tmp_path / "offline_cams_rec")
    active_cams = {
        "cam_online": {"name": "Online Cam", "source": 0, "status": "running", "width": 320, "height": 240},
        "cam_offline": {"name": "Offline Cam", "source": 1, "status": "offline", "width": 320, "height": 240},
        "cam_error": {"name": "Error Cam", "source": 2, "status": "error", "width": 320, "height": 240},
    }

    # start_recording excludes offline and error cameras
    res = recorder.start_recording(take_id="take_online_only", active_cameras=active_cams)
    assert res["cameras"] == ["cam_online"]
    assert "cam_offline" not in recorder.writers
    assert "cam_error" not in recorder.writers

    recorder.stop_recording()

    # REST endpoint /api/live/recording/start also excludes offline cameras
    monkeypatch.setattr(live_router, "live_recorder", recorder)
    live_router.camera_manager.shutdown_all()
    # Add an offline camera worker
    live_router.camera_manager.add_camera("test_off", source="websocket", name="Off Cam")
    w = live_router.camera_manager.get_camera("test_off")
    assert w is not None
    w.status = "offline"

    # Start recording endpoint should fail if only offline camera exists
    r = client.post("/api/live/recording/start", json={})
    assert r.status_code == 400
    assert "No active cameras" in r.json()["detail"]


def test_zero_frame_camera_pruned_and_clap_mismatch_handled(tmp_path, monkeypatch):
    """
    Verifies that:
    1. If a camera wrote 0 frames, it is pruned from completed take metadata.
    2. If there are more clap times than videos (e.g. from disconnected cameras),
       process_take gracefully handles the mismatch without crashing.
    """
    import numpy as np
    recorder = LiveRecorder(base_output_dir=tmp_path / "zero_frame_test")
    active_cams = {
        "cam_active1": {"name": "Active 1", "source": 0, "width": 320, "height": 240, "fps": 30.0},
        "cam_active2": {"name": "Active 2", "source": 1, "width": 320, "height": 240, "fps": 30.0},
        "cam_ghost": {"name": "Ghost Cam", "source": 2, "width": 320, "height": 240, "fps": 30.0},
    }

    start_res = recorder.start_recording(take_id="prune_take_01", active_cameras=active_cams)
    assert start_res["ok"] is True

    # Record frames for active cameras only, 0 frames for cam_ghost
    for f in range(5):
        t = f / 30.0
        frame = np.full((240, 320, 3), 60, dtype=np.uint8)
        recorder.record_camera_frame("cam_active1", frame, recorder.start_time + t)
        recorder.record_camera_frame("cam_active2", frame, recorder.start_time + t)

    stop_res = recorder.stop_recording()
    assert stop_res["ok"] is True
    # cam_ghost must be pruned
    assert "cam_ghost" not in stop_res["cameras"]
    assert set(stop_res["cameras"]) == {"cam_active1", "cam_active2"}

    # Simulate client sending clap_times with 3 items (including ghost camera)
    captured_calls = []

    def mock_run_pipeline(*args, **kwargs):
        captured_calls.append(kwargs)
        Path(kwargs["out_path"]).touch()
        Path(kwargs["out_path"]).with_suffix(".bvh").touch()

    import mocap_pipeline.run_pipeline
    monkeypatch.setattr(mocap_pipeline.run_pipeline, "run", mock_run_pipeline)

    # 3 clap times for 2 videos
    recorder.process_take(
        take_id="prune_take_01",
        clap_times=[0.1, 0.2, 0.3],
    )
    assert len(captured_calls) == 1
    call = captured_calls[0]
    # Length of clap_times passed to mocap_pipeline must match number of videos (2)
    assert len(call["clap_times"]) == len(call["video_paths"]) == 2



