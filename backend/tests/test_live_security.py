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
    """Camera source allows numeric indexes, 'websocket', and rtsp/rtmp/udp/http streams."""
    assert validate_camera_source(0) == 0
    assert validate_camera_source("0") == 0
    assert validate_camera_source("1") == 1
    assert validate_camera_source("websocket") == "websocket"
    assert validate_camera_source("rtsp://192.168.1.10:554/live") == "rtsp://192.168.1.10:554/live"
    assert validate_camera_source("rtmp://192.168.1.10/live/stream") == "rtmp://192.168.1.10/live/stream"
    assert validate_camera_source("rtmps://192.168.1.10/live/stream") == "rtmps://192.168.1.10/live/stream"
    assert validate_camera_source("udp://@239.0.0.1:1234") == "udp://@239.0.0.1:1234"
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

    def recv_reply(ws):
        for _ in range(25):
            msg = ws.receive_json()
            if msg.get("type") != "stream_update":
                return msg
        raise AssertionError("Timed out waiting for non-stream_update WebSocket reply")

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
        pong = recv_reply(ws)
        assert pong.get("type") == "pong"
        assert "time" in pong

        # 3. List devices
        ws.send_text(json.dumps({"action": "list_devices"}))
        devs = recv_reply(ws)
        assert devs.get("type") == "devices"
        assert "devices" in devs

        # 4. Set filter preset
        ws.send_text(json.dumps({"action": "set_filter", "enabled": True, "preset": "fast"}))
        f_resp = recv_reply(ws)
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

    # 4. /api/live/network-info, /api/live/cameras, /api/live/active
    for path in ("/api/live/network-info", "/api/live/cameras", "/api/live/active"):
        r = client.get(path, headers={"host": "attacker.com"})
        assert r.status_code == 403

    # 5. Valid host (localhost or testserver) succeeds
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


# ==============================================================================
# 7. Phase 1: Detector concurrency, CameraVideoWriter close, and clean shutdown
# ==============================================================================

def test_camera_worker_switch_engine_does_not_close_detector_mid_detect(monkeypatch):
    """
    Verifies CameraWorker.switch_engine never closes an old detector while
    _process_loop is executing detect() on it (#171).
    """
    import threading
    import time
    import numpy as np
    from live_stream.camera_stream import CameraWorker

    closed_during_detect = []

    class SlowInstrumentedDetector:
        def __init__(self, model_type="mediapipe", variant="full", device="cpu"):
            self.model_name = model_type
            self.device = device
            self._in_detect = False
            self._lock = threading.Lock()

        def detect(self, rgb_frame, frame_ms):
            with self._lock:
                self._in_detect = True
            try:
                time.sleep(0.03)
                return [], []
            finally:
                with self._lock:
                    self._in_detect = False

        def close(self):
            with self._lock:
                if self._in_detect:
                    closed_during_detect.append(True)

    monkeypatch.setattr(
        "live_stream.camera_stream.create_live_detector",
        lambda model_type="mediapipe", variant="full", device="auto": SlowInstrumentedDetector(model_type, variant, device),
    )

    worker = CameraWorker(cam_id="race_cam", source="websocket")
    worker.start()
    try:
        frame = np.zeros((120, 160, 3), dtype=np.uint8)
        for i in range(6):
            worker.push_frame(frame, time.time())
            time.sleep(0.01)
            assert worker.switch_engine("mediapipe", "lite", "cpu") is True
    finally:
        worker.stop()

    assert closed_during_detect == []
    assert worker._proc_thread is None or not worker._proc_thread.is_alive()


def test_live_pose_detector_detect_close_thread_safety(monkeypatch):
    """
    Verifies LivePoseDetector serializes detect() and close() and returns (None, None)
    once closed (#186, #171).
    """
    import threading
    import time
    import numpy as np
    from live_stream.detector import LivePoseDetector

    in_call = False
    overlap = []

    class FakeLandmarker:
        def detect_for_video(self, image, timestamp_ms):
            nonlocal in_call
            in_call = True
            time.sleep(0.02)
            in_call = False
            return type("Res", (), {"pose_landmarks": [], "pose_world_landmarks": []})()

        def close(self):
            if in_call:
                overlap.append(True)

    det = LivePoseDetector.__new__(LivePoseDetector)
    det._landmarker = FakeLandmarker()
    det._last_ms = -1
    det._lock = threading.Lock()
    det._closed = False

    frame = np.zeros((64, 64, 3), dtype=np.uint8)
    t = threading.Thread(target=lambda: [det.detect(frame, i * 33.0) for i in range(5)])
    t.start()
    time.sleep(0.01)
    det.close()
    t.join(timeout=2.0)

    assert overlap == []
    assert det.detect(frame, 999.0) == (None, None)


def test_camera_video_writer_drains_all_frames_on_close(tmp_path):
    """
    Verifies CameraVideoWriter drains queued frames and releases its VideoWriter
    cleanly on the worker thread when close() is called (#165).
    """
    import cv2
    import numpy as np
    from live_stream.live_recorder import CameraVideoWriter

    video_path = tmp_path / "drain_test.mp4"
    writer = CameraVideoWriter(video_path, fps=30.0, width=160, height=120)
    frame = np.full((120, 160, 3), 85, dtype=np.uint8)
    for _ in range(40):
        writer.write_frame(frame)
    writer.close()

    assert not writer._thread.is_alive()
    assert writer._writer is None
    assert writer.frames_written == 40
    assert writer.file_path.exists()

    cap = cv2.VideoCapture(str(writer.file_path))
    assert cap.isOpened()
    read_count = 0
    while True:
        ok, _ = cap.read()
        if not ok:
            break
        read_count += 1
    cap.release()
    assert read_count == 40


def test_shutdown_live_stream_stops_cameras_and_finalizes_recording(tmp_path, monkeypatch):
    """
    Verifies shutdown_live_stream() stops active recordings (producing a playable video)
    and shuts down all camera workers (#165, #186).
    """
    import time
    import cv2
    import numpy as np
    from live_stream import live_router

    rec = LiveRecorder(base_output_dir=tmp_path / "shutdown_recs")
    monkeypatch.setattr(live_router, "live_recorder", rec)
    live_router.camera_manager.set_recorder(rec)
    live_router.camera_manager.shutdown_all()

    live_router.camera_manager.add_camera("cam_shutdown", source="websocket", name="Shutdown Cam")
    worker = live_router.camera_manager.get_camera("cam_shutdown")
    assert worker is not None

    rec.start_recording(
        take_id="mid_rec_shutdown",
        active_cameras={"cam_shutdown": {"width": 160, "height": 120, "fps": 30.0, "status": "running"}},
    )
    frame = np.full((120, 160, 3), 100, dtype=np.uint8)
    for i in range(10):
        rec.record_camera_frame("cam_shutdown", frame, time.time())

    live_router.shutdown_live_stream()

    assert rec.is_recording is False
    assert live_router.camera_manager.get_all_snapshots() == {}
    assert worker._proc_thread is None or not worker._proc_thread.is_alive()

    # Resulting video file must be readable by OpenCV
    video_files = list((tmp_path / "shutdown_recs" / "mid_rec_shutdown").glob("cam_shutdown.*"))
    assert len(video_files) == 1
    cap = cv2.VideoCapture(str(video_files[0]))
    assert cap.isOpened()
    ok, _ = cap.read()
    cap.release()
    assert ok is True


def test_websocket_ingest_lifespan_closes_detector_cleanly(monkeypatch):
    """
    Exercises TestClient lifespan shutdown after an ingest WebSocket session,
    verifying shutdown_live_stream() stops all workers and closes detectors before exit (#186).
    """
    import time
    import cv2
    import numpy as np
    from live_stream import live_router

    events = {"created": 0, "detected": 0, "closed": 0, "in_detect": False, "closed_while_detecting": False}

    class InstrumentedDetector:
        def __init__(self, model_type="mediapipe", variant="full", device="cpu"):
            self.model_name = model_type
            self.device = device
            events["created"] += 1

        def detect(self, rgb_frame, frame_ms):
            events["in_detect"] = True
            try:
                time.sleep(0.02)
                events["detected"] += 1
                return [], []
            finally:
                events["in_detect"] = False

        def close(self):
            if events["in_detect"]:
                events["closed_while_detecting"] = True
            events["closed"] += 1

    monkeypatch.setattr(
        "live_stream.camera_stream.create_live_detector",
        lambda model_type="mediapipe", variant="full", device="auto": InstrumentedDetector(model_type, variant, device),
    )

    with TestClient(api.app) as test_client:
        with test_client.websocket_connect(
            "/ws/live/ingest/main/lifespan_cam",
            headers={"origin": "http://localhost:5173"},
        ) as ws:
            frame = np.full((120, 160, 3), 120, dtype=np.uint8)
            ok, buf = cv2.imencode(".jpg", frame)
            assert ok
            ws.send_bytes(buf.tobytes())
            ws.send_text('{"action": "ping"}')
            assert ws.receive_json().get("type") == "pong"
            time.sleep(0.05)

    assert events["created"] >= 1
    assert events["closed"] == events["created"]
    assert events["closed_while_detecting"] is False
    assert live_router.camera_manager.get_all_snapshots() == {}


# ==============================================================================
# 8. Phase 2: Timestamp-paced recording & capture decoupling (#165)
# ==============================================================================

def test_live_recorder_paces_low_fps_and_late_cameras_to_wall_clock(tmp_path):
    """
    Verifies that a camera starting in its first second (fps=0.0, actual ~10 fps)
    and a late-joining camera (joining at t=0.5s) are both paced onto the 30 FPS
    timeline using real timestamps so playback duration matches wall-clock time (#165).
    """
    import json
    import cv2
    import numpy as np

    rec = LiveRecorder(base_output_dir=tmp_path / "paced_recs")
    active_cams = {
        "cam_slow": {
            "name": "Slow Cam",
            "source": 0,
            "width": 160,
            "height": 120,
            "fps": 0.0,         # First-second camera before measured_fps settles
            "target_fps": 30.0,
            "status": "running",
        }
    }
    rec.start_recording(take_id="paced_take_01", active_cameras=active_cams)
    frame = np.full((120, 160, 3), 90, dtype=np.uint8)

    # Feed 11 frames at 10 fps (t = 0.0 .. 1.0s)
    for i in range(11):
        rec.record_camera_frame("cam_slow", frame, rec.start_time + i * 0.1)

    # Late camera joins at t = 0.5s and sends frames up to t = 1.0s
    for i in range(6):
        rec.record_camera_frame("cam_late", frame, rec.start_time + 0.5 + i * 0.1)

    stop_res = rec.stop_recording()
    assert stop_res["ok"] is True
    assert stop_res["frame_counts"]["cam_slow"] == 31
    assert stop_res["frame_counts"]["cam_late"] == 31

    info = json.loads((tmp_path / "paced_recs" / "paced_take_01" / "take_info.json").read_text())
    assert info["cameras"]["cam_slow"]["raw_frame_count"] == 11
    assert info["cameras"]["cam_slow"]["frames_written"] == 31
    assert info["cameras"]["cam_slow"]["actual_fps"] == 10.0

    cap = cv2.VideoCapture(str(tmp_path / "paced_recs" / "paced_take_01" / "cam_slow.mp4"))
    assert cap.isOpened()
    assert cap.get(cv2.CAP_PROP_FPS) == pytest.approx(30.0, abs=0.5)
    cap.release()


def test_camera_worker_records_all_pushed_frames_even_with_slow_detector(tmp_path, monkeypatch):
    """
    Verifies raw frame recording runs at capture/ingest time (push_frame) rather
    than being throttled by detector inference speed (#165).
    """
    import time
    import numpy as np
    from live_stream.camera_stream import CameraWorker

    class SlowDetector:
        def __init__(self, *args, **kwargs):
            self.device = "cpu"
            self.detect_calls = 0

        def detect(self, rgb_frame, frame_ms):
            self.detect_calls += 1
            time.sleep(0.15)  # ~6.6 Hz detector
            return [{"index": 0, "name": "NOSE", "x": 0.5, "y": 0.5, "z": 0.0, "visibility": 1.0}], None

        def close(self):
            pass

    slow_det = SlowDetector()
    monkeypatch.setattr(
        "live_stream.camera_stream.create_live_detector",
        lambda *args, **kwargs: slow_det,
    )

    rec = LiveRecorder(base_output_dir=tmp_path / "decoupled_recs")
    worker = CameraWorker(cam_id="cam_fast_ingest", source="websocket", recorder=rec)
    worker.start()

    try:
        rec.start_recording(
            take_id="decoupled_take",
            active_cameras={"cam_fast_ingest": {"width": 160, "height": 120, "target_fps": 30.0, "status": "running"}},
        )
        frame = np.full((120, 160, 3), 75, dtype=np.uint8)
        # Push 15 frames spaced 33ms apart (30 fps) while detector takes 150ms/frame
        base_t = rec.start_time
        for i in range(15):
            worker.push_frame(frame, client_ts=base_t + i * (1.0 / 30.0))
        time.sleep(0.2)
        stop_res = rec.stop_recording()
    finally:
        worker.stop()

    assert stop_res["ok"] is True
    info_meta = rec.camera_metadata["cam_fast_ingest"]
    # All 15 captured frames were recorded (not dropped to slow_det.detect_calls <= 3)
    assert info_meta["raw_frame_count"] == 15
    assert stop_res["frame_counts"]["cam_fast_ingest"] == 15
    assert slow_det.detect_calls < 15


# ==============================================================================
# 9. Phase 3: Calibration, Take Isolation, NaN Missing Joints & Status (#166, #195)
# ==============================================================================

def test_process_take_ignores_truncated_take_info_json(tmp_path, monkeypatch):
    """
    Verifies a truncated take_info.json does not crash process_take (#195).
    """
    import numpy as np

    rec = LiveRecorder(base_output_dir=tmp_path / "trunc_recs")
    rec.start_recording(
        take_id="trunc_take",
        active_cameras={
            "cam0": {"width": 160, "height": 120, "target_fps": 30.0, "status": "running"},
            "cam1": {"width": 160, "height": 120, "target_fps": 30.0, "status": "running"},
        },
    )
    frame = np.full((120, 160, 3), 50, dtype=np.uint8)
    for i in range(5):
        t = rec.start_time + i / 30.0
        rec.record_camera_frame("cam0", frame, t)
        rec.record_camera_frame("cam1", frame, t)
    rec.stop_recording()

    # Corrupt/truncate take_info.json
    (tmp_path / "trunc_recs" / "trunc_take" / "take_info.json").write_text('{"take_id": "broken')

    import mocap_pipeline.run_pipeline
    monkeypatch.setattr(
        mocap_pipeline.run_pipeline,
        "run",
        lambda **kwargs: (Path(kwargs["out_path"]).touch(), Path(kwargs["out_path"]).with_suffix(".bvh").touch()),
    )

    res = rec.process_take(take_id="trunc_take")
    assert res["ok"] is True


def test_process_take_ignores_stale_cli_calibration_and_surfaces_invalid_cal_path(tmp_path, monkeypatch):
    """
    Verifies process_take does not silently reuse backend/output/calibration.json
    and does not swallow invalid calibration_path validation errors (#166).
    """
    import numpy as np
    from live_stream import live_recorder as lr_mod

    # Create a rogue stale calibration.json under BACKEND_DIR / output / calibration.json
    fake_backend = tmp_path / "fake_backend"
    (fake_backend / "output").mkdir(parents=True)
    (fake_backend / "output" / "calibration.json").write_text('{"stale": true}')
    monkeypatch.setattr(lr_mod, "BACKEND_DIR", fake_backend)

    rec = LiveRecorder(base_output_dir=tmp_path / "cal_recs")
    rec.start_recording(
        take_id="cal_take",
        active_cameras={
            "cam0": {"width": 160, "height": 120, "target_fps": 30.0, "status": "running"},
            "cam1": {"width": 160, "height": 120, "target_fps": 30.0, "status": "running"},
        },
    )
    frame = np.full((120, 160, 3), 60, dtype=np.uint8)
    for i in range(5):
        t = rec.start_time + i / 30.0
        rec.record_camera_frame("cam0", frame, t)
        rec.record_camera_frame("cam1", frame, t)
    rec.stop_recording()

    captured = []

    def mock_run(**kwargs):
        captured.append(kwargs)
        Path(kwargs["out_path"]).touch()
        Path(kwargs["out_path"]).with_suffix(".bvh").touch()

    import mocap_pipeline.run_pipeline
    monkeypatch.setattr(mocap_pipeline.run_pipeline, "run", mock_run)

    res = rec.process_take(take_id="cal_take")
    assert res["ok"] is True
    assert len(captured) == 1
    assert captured[0]["calibration_path"] == str(tmp_path / "cal_recs" / "cal_take" / "calibration.json")
    assert captured[0]["recalibrate"] is True

    # Invalid explicit calibration_path must fail instead of falling back to Case B
    bad_res = rec.process_take(take_id="cal_take", calibration_path="../../outside.json")
    assert bad_res["ok"] is False
    assert "traversal" in bad_res["error"].lower() or "calibration" in bad_res["error"].lower()


def test_take_status_pose_isolation_and_nan_missing_joints(tmp_path, monkeypatch):
    """
    Verifies:
    1. status.json is 'recorded' (not 'done') after stop_recording, then 'done' after process_take.
    2. Live poses are isolated per take in live_poses_3d.json (Take A's motion never leaks into Take B).
    3. Missing/low-visibility joints become NaN in Pose3D (never (0,0,0)), and fps comes from timestamps (#166).
    """
    import json
    import numpy as np
    from tests.synthetic_scene import pose_at

    rec = LiveRecorder(base_output_dir=tmp_path / "iso_recs")
    frame = np.full((120, 160, 3), 80, dtype=np.uint8)

    # Record Take A with live poses shifted +10m in X
    rec.start_recording(
        take_id="take_a",
        active_cameras={"cam0": {"width": 160, "height": 120, "target_fps": 30.0, "status": "running"}},
    )
    for f in range(10):
        t = f / 30.0
        raw_pts = pose_at(t)
        joints_a = [
            {"index": j, "x": float(raw_pts[j, 0]) + 10.0, "y": float(raw_pts[j, 1]), "z": float(raw_pts[j, 2]), "visibility": 1.0}
            for j in range(33)
        ]
        rec.record_camera_frame("cam0", frame, rec.start_time + t)
        rec.record_live_pose_3d(joints_a, rec.start_time + t)
    rec.stop_recording()

    status_before = json.loads((tmp_path / "iso_recs" / "take_a" / "status.json").read_text())
    assert status_before["status"] == "recorded"
    assert status_before["finished_at"] is None
    assert (tmp_path / "iso_recs" / "take_a" / "live_poses_3d.json").exists()

    # Record Take B at 15 fps with distinct X (-5m) and missing joint 0 (NOSE)
    rec.start_recording(
        take_id="take_b",
        active_cameras={"cam0": {"width": 160, "height": 120, "target_fps": 30.0, "status": "running"}},
    )
    for f in range(8):
        t = f / 15.0
        raw_pts = pose_at(t)
        joints_b = []
        for j in range(33):
            if j == 0:
                joints_b.append({"index": 0, "x": None, "y": None, "z": None, "visibility": 0.0})
            else:
                joints_b.append({
                    "index": j,
                    "x": float(raw_pts[j, 0]) - 5.0,
                    "y": float(raw_pts[j, 1]),
                    "z": float(raw_pts[j, 2]),
                    "visibility": 1.0,
                })
        rec.record_camera_frame("cam0", frame, rec.start_time + t)
        rec.record_live_pose_3d(joints_b, rec.start_time + t)
    rec.stop_recording()

    # Verify _extract_pose3d_trajectory for take_b uses take_b's poses, NaN for joint 0, and ~15 fps
    pose_b = rec._extract_pose3d_trajectory([tmp_path / "iso_recs" / "take_b" / "cam0.mp4"], tmp_path / "iso_recs" / "take_b")
    assert pose_b is not None
    assert pose_b.fps == pytest.approx(15.0, abs=0.5)
    assert np.isnan(pose_b.points[:, 0, :]).all()
    assert pose_b.num_views[:, 0].sum() == 0
    assert np.nanmean(pose_b.points[:, 11, 0]) < -2.0  # Take B (-5m), NOT Take A (+10m)

    # Also test process_take updates status.json -> 'done'
    res_b = rec.process_take(take_id="take_b", performer_height_m=1.80)
    assert res_b["ok"] is True
    status_after = json.loads((tmp_path / "iso_recs" / "take_b" / "status.json").read_text())
    assert status_after["status"] == "done"
    assert status_after["height_m"] == 1.80
    assert status_after["finished_at"] is not None


def test_triangulate_missing_joints_none_and_performer_height_endpoint(client):
    """
    Verifies LiveTriangulator emits None (not 0,0,0) for unsolved joints,
    filter/auto_tpose/root_tracker handle None safely, and /api/live/performer_height
    updates both calibrator and root_tracker.target_height (#166).
    """
    from live_stream import live_router
    from live_stream.triangulate_live import LiveTriangulator, CANONICAL_TPOSE_LANDMARKS, build_camera_intrinsics
    from live_stream.detector import LANDMARK_NAMES
    from live_stream.filter import PoseFilter
    from live_stream.auto_tpose import AutoTPoseCalibrator
    from live_stream.root_tracker import RootTracker
    import cv2
    import numpy as np

    tri = LiveTriangulator()
    w, h = 640, 480
    K = build_camera_intrinsics(w, h)
    R0 = np.array([[1.0, 0.0, 0.0], [0.0, -1.0, 0.0], [0.0, 0.0, -1.0]], dtype=np.float64)
    t0 = -R0 @ np.array([[0.0], [1.2], [2.5]])
    R1 = R0.copy()
    t1 = -R1 @ np.array([[1.5], [1.2], [2.5]])

    kps = {"cam0": [], "cam1": []}
    for idx, name in enumerate(LANDMARK_NAMES):
        # Leave RIGHT_PINKY (index 18, no parent joint in PARENT_JOINTS or set vis=0 on parent too) occluded
        vis = 0.0 if name == "NOSE" else 0.95
        pt3d = CANONICAL_TPOSE_LANDMARKS.get(name, np.array([0.0, 1.0, 0.0]))
        p0 = cv2.projectPoints(pt3d.reshape(1, 3), cv2.Rodrigues(R0)[0], t0, K, None)[0].flatten()
        p1 = cv2.projectPoints(pt3d.reshape(1, 3), cv2.Rodrigues(R1)[0], t1, K, None)[0].flatten()
        kps["cam0"].append({"index": idx, "name": name, "px_x": float(p0[0]), "px_y": float(p0[1]), "visibility": vis})
        kps["cam1"].append({"index": idx, "name": name, "px_x": float(p1[0]), "px_y": float(p1[1]), "visibility": vis})

    tri.calibrate_from_tpose(kps, target_height_m=1.80, camera_resolutions={"cam0": (w, h), "cam1": (w, h)})
    pose = tri.triangulate(kps)
    assert pose is not None
    nose = next(j for j in pose if j["name"] == "NOSE")
    assert nose["x"] is None and nose["y"] is None and nose["z"] is None and nose["visibility"] == 0.0

    # Downstream live components must handle None coordinates safely
    filtered = PoseFilter().filter_pose(pose, 1.0)
    assert next(j for j in filtered if j["name"] == "NOSE")["x"] is None
    cal = AutoTPoseCalibrator()
    cal.update(filtered, 1.0)
    translated = RootTracker().apply_root_translation(filtered, kps["cam0"], w, h, is_triangulated=False)
    assert next(j for j in translated if j["name"] == "NOSE")["x"] is None

    # /api/live/performer_height updates root_tracker.target_height & auto_tpose_calibrator.target_height
    r = client.post("/api/live/performer_height", json={"performer_height_m": 1.88})
    assert r.status_code == 200
    assert r.json()["performer_height_m"] == 1.88
    assert live_router.auto_tpose_calibrator.target_height == 1.88
    assert live_router.root_tracker.target_height == 1.88


# ==============================================================================
# 10. Phase 4: Duplicate Phone Guard, Stale Pose Filtering & Broadcast Resilience
# ==============================================================================

def test_phone_ingest_rejects_duplicate_active_cam_id_and_clears_landmarks(client):
    """
    Verifies a second phone connecting with the same cam_id while the first is active
    is rejected (code 1008), and disconnecting clears cached landmarks and marks offline (#168).
    """
    import time
    import cv2
    import numpy as np
    from live_stream import live_router

    with client.websocket_connect(
        "/ws/live/ingest/main/dup_phone_cam",
        headers={"origin": "http://localhost:5173"},
    ) as ws1:
        frame = np.full((120, 160, 3), 100, dtype=np.uint8)
        ok, buf = cv2.imencode(".jpg", frame)
        assert ok
        ws1.send_bytes(buf.tobytes())
        ws1.send_text('{"action": "ping"}')
        assert ws1.receive_json().get("type") == "pong"

        # Second device attempting to connect with the same cam_id must be rejected
        with pytest.raises(WebSocketDisconnect) as exc_info:
            with client.websocket_connect(
                "/ws/live/ingest/main/dup_phone_cam",
                headers={"origin": "http://localhost:5173"},
            ):
                pass
        assert exc_info.value.code == 1008

        worker = live_router.camera_manager.get_camera("dup_phone_cam")
        assert worker is not None
        worker.latest_landmarks_2d = [{"index": 0, "name": "NOSE", "x": 0.5, "y": 0.5, "visibility": 1.0}]
        worker.latest_world_landmarks_3d = [{"index": 0, "name": "NOSE", "x": 0.0, "y": 1.0, "z": 0.0, "visibility": 1.0}]

    for _ in range(30):
        if worker.status == "offline":
            break
        time.sleep(0.02)
    assert worker.status == "offline"
    assert worker.latest_landmarks_2d is None
    assert worker.latest_world_landmarks_3d is None

    # After first device disconnects, a new device can reuse or reconnect cleanly
    with client.websocket_connect(
        "/ws/live/ingest/main/dup_phone_cam",
        headers={"origin": "http://localhost:5173"},
    ) as ws2:
        ws2.send_text('{"action": "ping"}')
        assert ws2.receive_json().get("type") == "pong"



def test_a_phone_that_disconnects_keeps_its_points_cleared_even_if_its_last_frame_finishes_late(client, monkeypatch):
    """
    A frame the phone sent just before disconnecting can still be in detection when the phone leaves.
    Its result must not bring back the points the disconnect cleared (#168; seen as random failures of
    test_phone_ingest_rejects_duplicate_active_cam_id_and_clears_landmarks on slow CI runners). Detection
    of that frame is held back here until after the disconnect, so the race happens every time.
    """
    import threading
    import time
    import cv2
    import numpy as np
    from live_stream import live_router

    detection_may_finish = threading.Event()
    detection_started = threading.Event()

    def late_detect(self, rgb_frame, frame_ms):
        detection_started.set()
        detection_may_finish.wait(timeout=5)
        return [{"index": 0, "name": "NOSE", "x": 0.5, "y": 0.5, "visibility": 1.0}], []

    monkeypatch.setattr(MockDetector, "detect", late_detect)

    with client.websocket_connect(
        "/ws/live/ingest/main/late_frame_cam",
        headers={"origin": "http://localhost:5173"},
    ) as ws:
        ok, buf = cv2.imencode(".jpg", np.full((120, 160, 3), 100, dtype=np.uint8))
        assert ok
        ws.send_bytes(buf.tobytes())
        assert detection_started.wait(timeout=5)
        worker = live_router.camera_manager.get_camera("late_frame_cam")
        assert worker is not None

    for _ in range(100):
        if worker.status == "offline":
            break
        time.sleep(0.01)
    assert worker.status == "offline"

    detection_may_finish.set()      # the frame from before the disconnect finishes now
    time.sleep(0.3)
    assert worker.latest_landmarks_2d is None
    assert worker.latest_world_landmarks_3d is None
    assert worker.status == "offline"


def test_broadcast_loop_filters_offline_and_stale_poses_and_survives_exceptions(monkeypatch):
    """
    Verifies _compute_broadcast_pose_state ignores offline/stale cameras (#168)
    and broadcast_loop continues running if an iteration raises (#171).
    """
    import asyncio
    import time
    from live_stream import live_router

    now = time.time()
    dummy_world = [{"index": 0, "name": "NOSE", "x": 0.1, "y": 1.2, "z": 0.0, "visibility": 0.9}]

    snapshots = {
        "offline_cam": {
            "cam_id": "offline_cam",
            "name": "Offline",
            "status": "offline",
            "timestamp": now,
            "world_landmarks_3d": dummy_world,
            "landmarks_2d": [{"index": 0, "name": "NOSE", "px_x": 100.0, "px_y": 100.0, "visibility": 0.9}],
        },
        "stale_cam": {
            "cam_id": "stale_cam",
            "name": "Stale",
            "status": "running",
            "timestamp": now - 5.0,  # > 1.5s old
            "world_landmarks_3d": dummy_world,
            "landmarks_2d": [{"index": 0, "name": "NOSE", "px_x": 100.0, "px_y": 100.0, "visibility": 0.9}],
        },
    }

    pose_3d, source_type, _ = live_router._compute_broadcast_pose_state(snapshots, now)
    assert pose_3d is None
    assert source_type == "none"

    # Now verify broadcast_loop survives an exception on iteration 1 and sends payload on iteration 2
    sent_payloads = []
    calls = {"n": 0}

    class FakeWS:
        async def send_json(self, payload):
            sent_payloads.append(payload)

    def flaky_compute(snaps, t):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("transient triangulation failure")
        return None, "none", {"state": "idle"}

    monkeypatch.setattr(live_router, "active_websockets", [FakeWS()])
    monkeypatch.setattr(live_router.camera_manager, "get_all_snapshots", lambda: {})
    monkeypatch.setattr(live_router, "_compute_broadcast_pose_state", flaky_compute)

    async def run_two_ticks():
        task = asyncio.create_task(live_router.broadcast_loop())
        for _ in range(40):
            if len(sent_payloads) >= 1:
                break
            await asyncio.sleep(0.02)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    asyncio.run(run_two_ticks())
    assert calls["n"] >= 2
    assert len(sent_payloads) >= 1
    assert sent_payloads[0]["type"] == "stream_update"


def test_network_info_endpoint_returns_lan_ips(client):
    """Verifies GET /api/live/network-info exposes lan_ips and is_https (#168)."""
    r = client.get("/api/live/network-info")
    assert r.status_code == 200
    data = r.json()
    assert isinstance(data["lan_ips"], list)
    assert isinstance(data["is_https"], bool)


def test_recording_persists_performer_and_engine_failure_returns_500(tmp_path, client, monkeypatch):
    """Verifies StartRecordingRequest.performer hits take_info.json and switch failure raises 500 (#170)."""
    import json
    from live_stream import live_router
    from live_stream.live_recorder import LiveRecorder

    # 1. Verify failed switch_all_engines returns HTTP 500 and preserves previous model engine
    orig_type = live_router.current_model_type
    orig_variant = live_router.current_model_variant
    orig_device = live_router.current_device
    monkeypatch.setattr(
        live_router.camera_manager,
        "switch_all_engines",
        lambda m, v, d: {"cam_0": False},
    )
    try:
        err_res = client.post(
            "/api/live/model/engine",
            json={"model_type": "rtmpose", "model_variant": "balanced", "device": "cuda"},
            headers={"Origin": "http://localhost:5173"},
        )
        assert err_res.status_code == 500
        assert "cam_0" in err_res.json().get("detail", "")
        assert live_router.current_model_type == orig_type
    finally:
        live_router.current_model_type = orig_type
        live_router.current_model_variant = orig_variant
        live_router.current_device = orig_device

    # 2. Verify start_recording persists performer name into take_info.json
    rec = LiveRecorder(base_output_dir=tmp_path / "takes")
    res = rec.start_recording(
        take_id="take_performer",
        active_cameras={"cam_0": {"cam_id": "cam_0", "status": "running", "width": 64, "height": 48, "fps": 20.0}},
        performer_height_m=1.72,
        performer="guest",
    )
    assert res["ok"] is True
    rec.stop_recording()
    take_info = json.loads((tmp_path / "takes" / "take_performer" / "take_info.json").read_text(encoding="utf-8"))
    assert take_info["performer"] == "guest"


def test_camera_worker_push_frame_preserves_detector_init_error(monkeypatch):
    """
    If detector initialization fails in _process_loop, push_frame must not
    overwrite status='error' with 'running' and clear error_message.
    """
    import time
    import numpy as np
    from live_stream.camera_stream import CameraWorker

    def broken_detector(*args, **kwargs):
        raise RuntimeError("broken detector")

    monkeypatch.setattr("live_stream.camera_stream.create_live_detector", broken_detector)

    worker = CameraWorker(cam_id="err_cam", source="websocket")
    worker.start()
    try:
        for _ in range(40):
            if worker.status == "error":
                break
            time.sleep(0.02)
        assert worker.status == "error"
        assert "broken detector" in (worker.error_message or "")

        frame = np.zeros((120, 160, 3), dtype=np.uint8)
        worker.push_frame(frame, time.time())
        assert worker.status == "error"
        assert "broken detector" in (worker.error_message or "")
    finally:
        worker.stop()


def test_engine_switch_with_zero_cameras_checks_rtmpose_dependencies(client, monkeypatch):
    """
    Switching to rtmpose when no cameras are active should validate dependencies
    and return HTTP 500 rather than leaving current_model_type broken for future cameras.
    """
    from live_stream import live_router

    orig_type = live_router.current_model_type
    orig_variant = live_router.current_model_variant
    orig_device = live_router.current_device
    monkeypatch.setattr(live_router.camera_manager, "switch_all_engines", lambda m, v, d: {})
    monkeypatch.setattr(
        live_router,
        "_check_engine_available",
        lambda m: "RTMPose dependencies are not installed" if m == "rtmpose" else None,
    )
    try:
        res = client.post(
            "/api/live/model/engine",
            json={"model_type": "rtmpose", "model_variant": "balanced", "device": "auto"},
            headers={"Origin": "http://localhost:5173"},
        )
        assert res.status_code == 500
        assert "RTMPose dependencies" in res.json().get("detail", "")
        assert live_router.current_model_type == orig_type
    finally:
        live_router.current_model_type = orig_type
        live_router.current_model_variant = orig_variant
        live_router.current_device = orig_device


def test_network_info_includes_phone_https_port_and_filters_link_local(client, monkeypatch):
    """Verifies /network-info reports MOCAP_PHONE_HTTPS_PORT and filters 169.254.x.x addresses."""
    from live_stream import live_router

    monkeypatch.setenv("MOCAP_PHONE_HTTPS_PORT", "5443")
    res = client.get("/api/live/network-info")
    assert res.status_code == 200
    assert res.json().get("phone_https_port") == 5443

    monkeypatch.delenv("MOCAP_PHONE_HTTPS_PORT", raising=False)
    res_unset = client.get("/api/live/network-info")
    assert res_unset.status_code == 200
    assert res_unset.json().get("phone_https_port") is None

    for ip in live_router._discover_lan_ips():
        assert not ip.startswith(("127.", "169.254."))


def test_websocket_desktop_handles_malformed_json_gracefully(client):
    """Malformed JSON or non-object messages on /ws/live return an error rather than crashing."""
    def next_error(ws):
        for _ in range(25):
            msg = ws.receive_json()
            if msg.get("type") == "error":
                return msg
        raise AssertionError("Expected error reply for malformed JSON")

    with client.websocket_connect("/ws/live", headers={"origin": "http://localhost:5173"}) as ws:
        assert ws.receive_json().get("type") == "init"
        ws.send_text("{not-valid-json")
        err = next_error(ws)
        assert "Invalid JSON" in err.get("message", "")

        ws.send_text("[1, 2, 3]")
        err2 = next_error(ws)
        assert "JSON object" in err2.get("message", "")


def test_websocket_ingest_rejects_oversized_frame(client, monkeypatch):
    """Frames exceeding MAX_INGEST_FRAME_BYTES are rejected with WebSocket close code 1009."""
    from live_stream import live_router

    monkeypatch.setattr(live_router, "MAX_INGEST_FRAME_BYTES", 64)
    assert live_router._decode_jpeg_bytes(b"\x00" * 65) is None

    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect(
            "/ws/live/ingest/main/oversized_cam",
            headers={"origin": "http://localhost:5173"},
        ) as ws:
            ws.send_bytes(b"A" * 128)
            ws.receive_text()
    assert exc_info.value.code == 1009









