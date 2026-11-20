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


def test_calibration_load_rejects_path_traversal(client):
    """POST /api/live/calibration/load rejects paths attempting to read arbitrary files."""
    # Attempt to load outside file
    res = client.post(
        "/api/live/calibration/load",
        json={"path": "../../../../etc/passwd"},
        headers={"Origin": "http://localhost:5173"},
    )
    assert res.status_code == 400

    # Non-json file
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
