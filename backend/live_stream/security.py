"""
Security utilities for Live Streaming endpoints.
Provides origin verification for WebSockets and REST, session validation,
camera source validation (disallowing local files), path traversal protection,
and CSRF protection against cross-site form submissions.
"""
from __future__ import annotations

import logging
import os
import re
import secrets
import threading
from pathlib import Path
from typing import Any, Optional, Union
from urllib.parse import urlparse

from fastapi import HTTPException, Request

logger = logging.getLogger("live_stream.security")

DEFAULT_CORS_ORIGINS = "http://localhost:5173,http://127.0.0.1:5173"

# Safe identifier pattern: alphanumeric characters, underscores, and hyphens only
SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")

# Active session management
_session_lock = threading.Lock()
ACTIVE_SESSIONS: set[str] = {"main"}


def is_allowed_origin(origin: Optional[str]) -> bool:
    """
    Validates whether an Origin header is permitted.
    Non-browser clients (Electron, native curl/scripts) don't send Origin header,
    so origin is None.
    Browsers always send Origin for cross-origin requests and WebSockets.
    Supports '*' in MOCAP_CORS_ORIGINS to allow any non-null origin (useful when
    the UI is served over LAN via VITE_API_URL).
    """
    if origin is None:
        return True

    origin_str = origin.strip()
    if not origin_str or origin_str.lower() == "null":
        return False

    raw_origins = os.getenv("MOCAP_CORS_ORIGINS", DEFAULT_CORS_ORIGINS)
    allowed_list = [o.strip() for o in raw_origins.split(",") if o.strip()]
    if "*" in allowed_list or origin_str in allowed_list:
        return True

    try:
        parsed = urlparse(origin_str)
        host = parsed.hostname
        # Allow localhost, 127.0.0.1, and IPv6 loopback on any port
        if host in ("localhost", "127.0.0.1", "::1"):
            return True
    except Exception:
        return False

    return False


def extract_hostname(host_header: Optional[str]) -> str:
    """Extracts the hostname portion from a Host header (stripping port and brackets)."""
    if not host_header:
        return ""
    host = host_header.strip()
    if host.startswith("["):
        end = host.find("]")
        if end != -1:
            return host[1:end].lower()
    return host.split(":")[0].strip().lower()


def is_allowed_host(host_header: Optional[str]) -> bool:
    """
    Validates whether the Host header matches localhost or configured origins,
    preventing DNS rebinding attacks on live streaming/recording endpoints.
    """
    if not host_header:
        return False

    hostname = extract_hostname(host_header)
    if not hostname:
        return False

    # Standard loopback and testclient hosts
    if hostname in ("localhost", "127.0.0.1", "::1", "testserver"):
        return True

    raw_origins = os.getenv("MOCAP_CORS_ORIGINS", DEFAULT_CORS_ORIGINS)
    allowed_list = [o.strip() for o in raw_origins.split(",") if o.strip()]

    # Wildcard allows all hosts
    if "*" in allowed_list:
        return True

    for origin in allowed_list:
        try:
            parsed = urlparse(origin if "://" in origin else f"http://{origin}")
            if parsed.hostname and hostname == parsed.hostname.lower():
                return True
        except Exception:
            continue

    return False


def verify_host(request: Request) -> None:
    """
    FastAPI dependency that validates the Host header against permitted hosts.
    Protects against DNS rebinding attacks on live routes.
    """
    host = request.headers.get("host")
    if not is_allowed_host(host):
        logger.warning(f"Rejected request with forbidden host: {host}")
        raise HTTPException(status_code=403, detail="Forbidden host")


def register_session(session_id: str) -> bool:
    """Registers an active session ID."""
    if not session_id or not SAFE_ID_RE.fullmatch(session_id):
        return False
    with _session_lock:
        ACTIVE_SESSIONS.add(session_id)
    return True


def unregister_session(session_id: str) -> None:
    """Removes an active session ID."""
    with _session_lock:
        ACTIVE_SESSIONS.discard(session_id)


def create_session(session_id: Optional[str] = None) -> str:
    """
    Creates and registers a dynamic session token.
    Provides secure, unguessable tokens for wireless camera phone ingestion.
    """
    sid = session_id or secrets.token_hex(16)
    validate_safe_id(sid, field_name="session_id")
    with _session_lock:
        ACTIVE_SESSIONS.add(sid)
    return sid


def is_valid_session(session_id: str, token: Optional[str] = None) -> bool:
    """
    Validates that a session_id is well-formed and actively registered.
    If MOCAP_STREAM_TOKEN is configured in the environment, callers must provide
    a matching token (via parameter or as the session_id) to authenticate,
    preventing arbitrary devices on the network from driving the ingest flow.
    """
    if not session_id or not SAFE_ID_RE.fullmatch(session_id):
        return False

    stream_token = os.getenv("MOCAP_STREAM_TOKEN", "").strip()
    if stream_token:
        candidate = token or session_id
        if not secrets.compare_digest(candidate, stream_token):
            return False

    with _session_lock:
        return session_id in ACTIVE_SESSIONS


def validate_safe_id(val: str, field_name: str = "identifier") -> str:
    """Validates that a string contains only safe identifier characters (no path traversal)."""
    if not isinstance(val, str) or not SAFE_ID_RE.fullmatch(val):
        raise ValueError(
            f"Invalid {field_name}: '{val}'. Must be 1-64 alphanumeric characters, dashes, or underscores."
        )
    return val


def validate_camera_source(source_val: Any) -> Union[int, str]:
    """
    Validates camera sources to prevent arbitrary file access or injection.
    Allowed sources:
      - Non-negative integer (e.g. 0, 1 for local webcams)
      - Numeric string (e.g. "0", "1")
      - The keyword "websocket" (for browser/phone ingest)
      - Explicit network stream URLs starting with rtsp://, rtmp://, rtmps://, udp://, http://, or https://
    Arbitrary local file paths are strictly disallowed.
    """
    if isinstance(source_val, int):
        if source_val < 0:
            raise ValueError(f"Camera index must be non-negative: {source_val}")
        return source_val

    if isinstance(source_val, str):
        cleaned = source_val.strip()
        if cleaned.isdigit():
            return int(cleaned)
        if cleaned == "websocket":
            return "websocket"
        cleaned_lower = cleaned.lower()
        if cleaned_lower.startswith(("rtsp://", "rtmp://", "rtmps://", "udp://", "http://", "https://")):
            return cleaned
        raise ValueError(
            f"Invalid camera source: '{source_val}'. Local file paths are not permitted as camera sources."
        )

    raise ValueError(f"Unsupported camera source type: {type(source_val).__name__}")


def validate_calibration_path(path_str: str, base_dir: Path) -> Path:
    """
    Ensures that a calibration file path is strictly within the allowed base directory
    and has a .json extension, preventing path traversal attacks.
    """
    raw_path = Path(path_str)
    if raw_path.is_absolute():
        resolved = raw_path.resolve()
    else:
        resolved = (base_dir / raw_path).resolve()

    resolved_base = base_dir.resolve()
    if not resolved.is_relative_to(resolved_base):
        raise ValueError(f"Calibration path traversal detected: '{path_str}' is outside output directory.")

    if not resolved.is_file() or resolved.suffix.lower() != ".json":
        raise ValueError(f"Calibration file not found or not a JSON file: '{path_str}'")

    return resolved


def verify_csrf_and_origin(request: Request) -> None:
    """
    FastAPI dependency that protects state-modifying POST/PUT/DELETE routes against CSRF:
    1. Validates the Host header against permitted hosts.
    2. Validates the Origin header (present on all cross-origin browser requests).
    3. Validates Referer as a fallback if Origin is absent.
    4. Blocks simple-request Content-Types (form posts: application/x-www-form-urlencoded,
       multipart/form-data, text/plain) and requires application/json.
    """
    verify_host(request)

    origin = request.headers.get("origin")
    if origin is not None:
        if not is_allowed_origin(origin):
            logger.warning(f"Rejected request from forbidden origin: {origin}")
            raise HTTPException(status_code=403, detail="Forbidden origin")
    elif request.headers.get("referer"):
        referer = request.headers.get("referer")
        try:
            parsed = urlparse(referer)
            ref_origin = f"{parsed.scheme}://{parsed.netloc}"
            if not is_allowed_origin(ref_origin):
                logger.warning(f"Rejected request from forbidden referer: {referer}")
                raise HTTPException(status_code=403, detail="Forbidden referer")
        except Exception:
            raise HTTPException(status_code=403, detail="Invalid referer")

    content_type = request.headers.get("content-type", "").lower()
    # Reject simple request form submissions
    if any(content_type.startswith(p) for p in ("application/x-www-form-urlencoded", "multipart/form-data", "text/plain")):
        raise HTTPException(
            status_code=415,
            detail="Form posts not allowed. Content-Type must be application/json",
        )

    # Require application/json for API requests
    if not content_type.startswith("application/json"):
        raise HTTPException(
            status_code=415,
            detail="Content-Type must be application/json",
        )
