"""
Command line entry point: runs every stage in order.

    cd backend
    python -m mocap_pipeline.run_pipeline cam0.MOV cam1.MOV cam2.mp4 --height-m 1.75 --out take01.json

Every stage writes its result next to --out (io.stage_paths). Re-running with
--resume loads those files instead of recomputing, so a failed or tweaked run
starts from the last good stage instead of running the pose model again.
--detector picks the pose model for stage 1 (stage1_keypoints/backends.py).
--rtmpose-mode, --rtmpose-device and --rtmpose-detect-every tune RTMPose.
--smoother picks the stage 2c smoother (stage2_reconstruct/smooth.py).
--stop-after writes one stage's file and exits, to hand data to a teammate.
--jobs sets how many videos stage 1 detects at once, each in its own process
(default: one per video, up to the core count and config.DETECT_MAX_AUTO_JOBS);
a video that fails is named with the others once every video has been tried.

This file is the one place that knows the order of the stages. The web
backends (api.py, motionboxpro) call run() rather than repeat this logic.
"""

from __future__ import annotations
import argparse
import errno
import json
import multiprocessing
import os
import socket
import ssl
import sys
import threading
import time
import urllib.error
import numpy as np

from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path
from . import config, io, metrics, quality
from .stage1_keypoints import detect
from .stage1_keypoints.backends import (BACKENDS, DEFAULT_BACKEND, RTMPOSE_DEVICES, RTMPOSE_MODES,
                                        check_rtmpose_device, joints_provided, prefetch_rtmpose_models,
                                        rtmpose_cache_dir, rtmpose_damaged_model_advice)
from .stage2_reconstruct import calibrate, scale_floor, smooth, sync, triangulate
from .stage3_rig import bvh_writer, rotations, skeleton
from .joints import RIG_END_SITES, RIG_JOINTS, RIG_PARENTS
from .stage2_reconstruct.iphone_camera import (
    is_iphone_video,
    iphone_intrinsics,
    IPhoneMetadataError,
    MODEL_KEY,
)

BACKEND_DIR = Path(__file__).resolve().parent.parent
# where results go unless --out / --calibration say otherwise (created when needed)
OUTPUT_DIR = BACKEND_DIR / "output"
DEFAULT_OUT = OUTPUT_DIR / "out3d.json"
DEFAULT_CALIBRATION = OUTPUT_DIR / "calibration.json"

# --stop-after choices, in pipeline order
STAGES = ("keypoints", "sync", "calibrate", "triangulate")


def default_model_path() -> str:
    """MODEL_FILEPATH from .env if set, otherwise config.POSE_MODEL_PATH (relative to backend/)."""
    try:
        from dotenv import load_dotenv

        load_dotenv()
    except ImportError:
        pass

    env = os.path.expanduser(os.getenv("MODEL_FILEPATH", ""))

    return env or str(BACKEND_DIR / config.POSE_MODEL_PATH)


def camera_types(video_paths, choices):
    """iPhone or webcam per video: auto-detected from the video metadata unless stated."""

    return [
        ("iphone" if is_iphone_video(v) else "webcam") if c == "auto" else c
        for v, c in zip(video_paths, choices)
    ]


def camera_intrinsics(keypoints, video_paths, types, fovs):
    """K per camera: iPhones from their metadata, other cameras from their field of view."""
    intrinsics = []
    for kp, video, kind, fov in zip(keypoints, video_paths, types, fovs):
        size = (kp.width, kp.height)
        if kind == "iphone":
            try:
                K, metadata = iphone_intrinsics(video, size)
                print(
                    f"{video}: {metadata.get(MODEL_KEY, 'iPhone')}, focal length {K[0, 0]:.0f} px from metadata"
                )
                intrinsics.append(K)
                continue
            except IPhoneMetadataError as e:
                print(f"{e}\nFalling back to --fov {fov} for this camera")

        intrinsics.append(calibrate.initial_intrinsics(kp.width, kp.height, fov))

    return intrinsics


def calibrate_cameras(keypoints, video_paths, types, fovs):
    """
    Our calibration from the performer. Stops the run (SystemExit) when no
    calibration can be made (the performer moved too little, or a camera saw
    too little): then the calibration walk has to be filmed again (filming.md,
    section 11). A calibration with a large error is returned, not refused;
    calibration_warning() flags it.
    """
    try:
        rig = calibrate.calibrate_rig(
            keypoints, camera_intrinsics(keypoints, video_paths, types, fovs)
        )
    except calibrate.CalibrationError as e:
        # one line, the reason and the advice together (the desktop tester shows the last block of stderr lines)
        raise SystemExit(
            f"Calibration from the performer failed ({e}). Film the calibration walk "
            "again: longer, covering the whole space, with every camera seeing the performer "
            "(docs/procedures/filming.md, section 11)."
        )

    print(
        "Calibration from the performer: "
        + ", ".join(f"{cid} {e:.2f} px" for cid, e in rig.reprojection_error_px.items())
    )
    return rig


def calibration_warning(rig, max_error_px) -> str | None:
    """
    The warning line for a rig whose mean reprojection error is above
    max_error_px, or None. Such a rig is kept, not refused: a rough animation is
    more use than none (D-128), but every joint may be off, so the run says so.
    """
    errors = list(rig.reprojection_error_px.values())
    if not errors:
        return None
    error = float(np.mean(errors))
    if error <= max_error_px:
        return None
    return (
        f"Warning: calibration error {error:.2f} px is above --max-error {max_error_px}, so the "
        "3D joints and the animation may be wrong. Likely causes: a phone moved, the lens "
        "switched, or the field of view is wrong (docs/procedures/filming.md, section 11)."
    )


def camera_ids_for(video_paths: list[str]) -> list[str]:
    """
    Stable camera id per video: the file stem, prefixed with camN_ when two
    videos share a stem (two phones can both save IMG_0001.MOV). Decided before
    detection so --resume can find a camera's keypoints file without running it.
    """
    stems = [Path(v).stem for v in video_paths]
    if len(set(stems)) < len(stems):
        return [f"cam{c}_{s}" for c, s in enumerate(stems)]
    return stems


def _model_record(detector: str, model_path) -> dict | None:
    """
    The MediaPipe model file's name and size, stored with the keypoints so a
    different --model is noticed on --resume. None for RTMPose (its models are
    named by --rtmpose-mode) or when the file is not there.
    """
    if detector != "mediapipe":
        return None
    try:
        return {"name": Path(model_path).name, "size": int(os.path.getsize(model_path))}
    except (OSError, TypeError):
        return None


def _is_default_model(model_now: dict, model_default: dict | None) -> bool:
    """
    True if model_now is the default MediaPipe model. When the default file is
    not there to compare with, the name decides, so a copy of the default model
    kept elsewhere still counts as it.
    """
    if model_default is None:
        return model_now.get("name") == Path(default_model_path()).name
    return model_now == model_default


def _note_partial_read(marker: Path, camera_id: str) -> None:
    """Adds a camera whose saved joints held only part of its video to the marker file (_partial_reads)."""
    cameras = _partial_reads(marker)
    if camera_id not in cameras:
        marker.write_text(json.dumps(sorted(cameras + [camera_id])))


def _partial_reads(marker: Path) -> list[str]:
    """The cameras re-detected because an earlier read stopped partway, since the calibration was last solved."""
    try:
        cameras = json.loads(marker.read_text())
    except (OSError, ValueError):
        return []
    return [str(c) for c in cameras] if isinstance(cameras, list) else []


def _stop_if_videos_changed(video_paths, ids, videos_now: dict, step: str) -> None:
    """
    Stops the run if a video's fingerprint differs from videos_now, taken before
    `step` read the videos, so nothing worked out from a video replaced part way
    through is saved.
    """
    changed = []
    for video, cid in zip(video_paths, ids):
        try:
            now = io.video_fingerprint(video)
        except OSError:
            now = None
        if now != videos_now[cid]:
            changed.append(Path(video).name)
    if changed:
        raise SystemExit(
            f"{', '.join(changed)} changed during {step}, so the result would not match the "
            f"joints. Run again (with --resume only the changed video is detected again)."
        )


def _describe_inputs(names) -> str:
    """'the calibration, cam1's joints' for the input names stored with the 3D joints."""
    words = {"calibration": "the calibration", "sync": "the clap times or timeline"}
    return ", ".join(
        words.get(n) or (f"{n[len('keypoints.'):]}'s joints" if n.startswith("keypoints.") else n)
        for n in names
    )


def _stop(stage: str, stop_after: str | None) -> bool:
    if stop_after == stage:
        print(f"Stopped after {stage} (--stop-after)")
        return True
    return False


def detector_options(detector: str, rtmpose_mode: str = config.RTMPOSE_MODE,
                     rtmpose_device: str = "cpu",
                     rtmpose_detect_every: int = config.RTMPOSE_DETECT_EVERY) -> dict:
    """The settings handed to the stage 1 backend (backends.create_backend). Empty for MediaPipe."""
    if detector != "rtmpose":
        return {}
    return {"mode": rtmpose_mode, "device": rtmpose_device, "detect_every": rtmpose_detect_every}


# detector options at these values leave the joints as they were before the options existed
_DEFAULT_DETECTOR_SETTINGS = {"mode": config.RTMPOSE_MODE, "detect_every": config.RTMPOSE_DETECT_EVERY}


def detector_settings(options: dict) -> dict:
    """
    The options that decide what the saved joints look like, for --resume:
    only those that differ from the defaults, so joints saved before an
    option existed still count as made with its default.
    """
    return {k: v for k, v in options.items()
            if k in _DEFAULT_DETECTOR_SETTINGS and v != _DEFAULT_DETECTOR_SETTINGS[k]}


def _options_kwarg(options: dict | None) -> dict:
    # passed only when set, so detect_video stand-ins in the tests need no options parameter
    return {"options": options} if options else {}


def detect_jobs(n_videos: int, jobs: int = config.DETECT_JOBS) -> int:
    """
    How many videos to detect at once: `jobs` if given, else one per video up
    to the processor's core count and config.DETECT_MAX_AUTO_JOBS.
    """
    if jobs < 0:
        raise ValueError(
            f"jobs must be 0 (automatic) or a positive number, got {jobs}"
        )
    if jobs == 0:
        jobs = min(os.cpu_count() or 1, config.DETECT_MAX_AUTO_JOBS)
    return max(1, min(jobs, n_videos))


class _QueueWriter:
    """
    Stands in for stdout inside a detection process: every printed line goes
    back to the main process through a queue, so progress lines and warnings
    land in the same log (and the same terminal) as everything else.
    """

    def __init__(self, queue, camera_id: str):
        self.queue, self.camera_id, self.partial = queue, camera_id, ""

    def write(self, text: str) -> int:
        self.partial += text
        *lines, self.partial = self.partial.split("\n")
        for line in lines:
            self.queue.put((self.camera_id, line))
        return len(text)

    def flush(self) -> None:
        pass

    def close(self) -> None:
        if self.partial:
            self.queue.put((self.camera_id, self.partial))
            self.partial = ""


def _detect_worker(video, model_path, detector, kp_path, fingerprint, camera_id, queue, options=None):
    """
    Detect one video in its own process and save its joints file. What it
    prints travels back through `queue`. Returns (camera_id, seconds taken);
    an error propagates to the main process, which reports it with the file.
    """
    writer = _QueueWriter(queue, camera_id)
    sys.stdout = writer
    try:
        t0 = time.perf_counter()
        kp = detect.detect_video(video, model_path, detector=detector, **_options_kwarg(options))
        kp.camera_id = camera_id
        io.save_keypoints(kp, str(kp_path), fingerprint)
        return camera_id, time.perf_counter() - t0
    finally:
        writer.close()
        sys.stdout = sys.__stdout__


def _detect_videos(todo, model_path, detector, jobs, worker=_detect_worker, options=None):
    """
    Stage 1 for every (video, camera_id, kp_path, fingerprint) in `todo`,
    `jobs` videos at a time in separate processes, or one after another in
    this process when jobs is 1. Every video is attempted even if another
    fails. options are the detector's settings (detector_options). Returns
    ({camera_id: seconds}, {camera_id: error text}); the joints of the
    successful videos are in their files.
    """
    seconds, failures = {}, {}

    def finished(video, cid, took):
        seconds[cid] = took
        print(f"Detected joints in {video} ({took:.0f} s)", flush=True)

    def failed(video, cid, e):
        failures[cid] = f"{type(e).__name__}: {e}"
        print(f"Detection failed for {video}: {failures[cid]}", flush=True)

    if jobs <= 1 or len(todo) <= 1:
        for video, cid, kp_path, fingerprint in todo:
            try:
                t0 = time.perf_counter()
                kp = detect.detect_video(video, model_path, detector=detector, **_options_kwarg(options))
                kp.camera_id = cid
                io.save_keypoints(kp, str(kp_path), fingerprint)
                finished(video, cid, time.perf_counter() - t0)
            except Exception as e:
                failed(video, cid, e)
        return seconds, failures

    # spawn, not fork: forking a process that has already loaded OpenCV or a
    # pose model can hang (macOS in particular)
    manager = multiprocessing.Manager()
    queue = manager.Queue()

    def relay():
        while True:
            item = queue.get()
            if item is None:
                return
            print(item[1], flush=True)

    thread = threading.Thread(target=relay, daemon=True)
    thread.start()
    try:
        with ProcessPoolExecutor(
            max_workers=jobs, mp_context=multiprocessing.get_context("spawn")
        ) as pool:
            futures = {
                pool.submit(
                    worker, video, model_path, detector, str(kp_path), fingerprint, cid, queue,
                    **_options_kwarg(options)
                ): (video, cid)
                for video, cid, kp_path, fingerprint in todo
            }
            for future in as_completed(futures):
                video, cid = futures[future]
                try:
                    _, took = future.result()
                    finished(video, cid, took)
                except Exception as e:
                    failed(video, cid, e)
    finally:
        queue.put(None)
        thread.join(timeout=5)
        manager.shutdown()
    return seconds, failures


def run(
    video_paths: list[str],
    out_path: str,
    performer_height_m: float | None = None,
    model_path: str | None = None,
    camera: list[str] | None = None,
    fov: list[float] | None = None,
    clap_times: list[float] | None = None,
    calibration_path: str = str(DEFAULT_CALIBRATION),
    recalibrate: bool = False,
    max_error_px: float = config.CALIB_MAX_ERROR_PX,
    smoothing: bool = True,
    bvh: bool = True,
    resume: bool = False,
    stop_after: str | None = None,
    detector: str = DEFAULT_BACKEND,
    smoother: str = config.SMOOTHER,
    clap_threshold: float = 1.0,
    jobs: int = config.DETECT_JOBS,
    rtmpose_mode: str = config.RTMPOSE_MODE,
    rtmpose_device: str = "cpu",
    rtmpose_detect_every: int = config.RTMPOSE_DETECT_EVERY,
    sync_signal: str = "clap",
    roll: str | None = None,
) -> None:
    """
    Runs every stage in order. With resume=True a stage whose file (io.stage_paths)
    exists and is still valid is loaded instead of recomputed. stop_after names
    the last stage to run (one of STAGES); its file is written and run() returns.
    clap_threshold multiplies the clap loudness thresholds in config (0.5
    accepts a clap half as strong, for a noisy room); the clap search is
    skipped when clap_times are given. sync_signal is what marks t = 0 in
    every video: "clap" or "chirp" (stage2_reconstruct/chirp.py); with the
    chirp, the clap times and clap_threshold apply to the chirp. detector is the stage 1 pose model (a
    name in backends.BACKENDS); saved joints are only reused if the same
    detector made them. rtmpose_mode is rtmlib's model size for RTMPose
    (backends.RTMPOSE_MODES; ignored for MediaPipe), rtmpose_device where it
    runs ("cpu" or "cuda"; checked before any video is read, and the device
    does not count as a different setting for --resume), rtmpose_detect_every
    how often its person detector runs (1 = every frame; see
    backends.RTMPoseBackend). smoother is the
    stage 2c filter (a name in smooth.SMOOTHERS); it always runs, so two runs
    with --resume compare smoothers on the same triangulation. jobs is how
    many videos stage 1 detects at once, each in its own process (0 picks a
    number, see detect_jobs); a video that fails is reported with the others
    once every video has been tried, and the successful ones keep their files.
    roll is how stage 3 chooses the twist of arms and legs ("smooth" or
    "per-frame", rotations.ROLL_METHODS; config.ROLL when None); the metrics
    record which.

    Every run writes <out>.metrics.json and <out>.log next to the output
    (metrics.py), also when it fails or stops early.
    """
    n = len(video_paths)

    if n < config.MIN_CAMERAS:
        raise ValueError(
            f"Give at least {config.MIN_CAMERAS} videos, one per camera (got {n})."
        )
    if stop_after is not None and stop_after not in STAGES:
        raise ValueError(f"stop_after must be one of {STAGES}, got {stop_after!r}")
    if detector not in BACKENDS:
        raise ValueError(f"detector must be one of {tuple(BACKENDS)}, got {detector!r}")
    if rtmpose_mode not in RTMPOSE_MODES:
        raise ValueError(f"rtmpose_mode must be one of {RTMPOSE_MODES}, got {rtmpose_mode!r}")
    # checked here, not only in stage 3, so a typo fails before detection's minutes of work
    roll = config.ROLL if roll is None else roll
    if roll not in rotations.ROLL_METHODS:
        raise ValueError(f"roll must be one of {rotations.ROLL_METHODS}, got {roll!r}")
    if rtmpose_device not in RTMPOSE_DEVICES:
        raise ValueError(f"rtmpose_device must be one of {RTMPOSE_DEVICES}, got {rtmpose_device!r}")
    if not isinstance(rtmpose_detect_every, int) or rtmpose_detect_every < 1:
        raise ValueError(f"rtmpose_detect_every must be 1 or more, got {rtmpose_detect_every!r}")
    if detector == "rtmpose":
        check_rtmpose_device(rtmpose_device)
    options = detector_options(detector, rtmpose_mode, rtmpose_device, rtmpose_detect_every)
    if smoother not in smooth.SMOOTHERS:
        raise ValueError(
            f"smoother must be one of {smooth.SMOOTHERS}, got {smoother!r}"
        )
    if not clap_threshold > 0:
        raise ValueError(f"clap_threshold must be positive, got {clap_threshold}")
    if sync_signal not in sync.SYNC_SIGNALS:
        raise ValueError(f"sync_signal must be one of {sync.SYNC_SIGNALS}, got {sync_signal!r}")
    detect_jobs(n, jobs)  # validates jobs

    metrics.start(
        out_path,
        videos=[str(v) for v in video_paths],
        detector=detector,
        detector_options=options or None,
        smoother=smoother,
        roll=roll,
        performer_height_m=performer_height_m,
        resume=resume,
        stop_after=stop_after,
    )
    try:
        with metrics.time("total"):
            stopped = _run_stages(
                video_paths,
                out_path,
                performer_height_m,
                model_path,
                camera,
                fov,
                clap_times,
                calibration_path,
                recalibrate,
                max_error_px,
                smoothing,
                bvh,
                resume,
                stop_after,
                detector,
                smoother,
                clap_threshold,
                jobs,
                options,
                sync_signal,
                roll,
            )
    except BaseException as e:
        metrics.finish("failed", f"{type(e).__name__}: {e}")
        raise
    path = metrics.finish("done" if stopped is None else f"stopped after {stopped}")
    if path is not None and stopped is None:
        print(f"Saved metrics to {path}")


# ONNX Runtime's words for a model file it cannot parse or find, and for a file holding the
# other network (rtmlib 0.0.16 can leave one when downloads collide); rtmlib's for a cut-off zip
_BROKEN_MODEL_SIGNS = ("INVALID_PROTOBUF", "NO_SUCHFILE", "Protobuf parsing failed", "Load model from",
                       "Got invalid dimensions for input", "BadZipFile", "File is not a zip file")


def _looks_like_broken_model(error: str) -> bool:
    """True if a detection or download error reads like a damaged or wrong cached model file."""
    return any(sign in error for sign in _BROKEN_MODEL_SIGNS)


# A detection error that comes from the computer, not the setup or the videos, by what ran out. Disk first:
# a full disk can also make a later step fail for memory, and the disk is then the thing to free.
_DISK_SIGNS = ("[Errno 28]", "No space left on device", "[Errno 122]", "Disk quota exceeded",
               "[WinError 112]", "There is not enough space on the disk")
# Windows says "The paging file is too small for this operation to complete" ([WinError 1455]) when memory and
# its page file are used up, often while a worker loads the pose model; onnxruntime says "Failed to allocate"
_MEMORY_SIGNS = ("MemoryError", "Unable to allocate", "Cannot allocate memory", "[WinError 1455]",
                 "paging file is too small", "Failed to allocate")
# A worker that died without a word (the pool is then broken for every video it held): most often the
# system stopped it for memory, but a native crash (a processor without AVX, a broken onnxruntime) looks
# the same, and that is the setup
_WORKER_SIGNS = ("BrokenProcessPool", "terminated abruptly")


def _resource_kind(error: str) -> str | None:
    """"disk", "memory" or "worker" when a detection error reads like the computer's own trouble, else None."""
    for kind, signs in (("disk", _DISK_SIGNS), ("memory", _MEMORY_SIGNS), ("worker", _WORKER_SIGNS)):
        if any(sign in error for sign in signs):
            return kind
    return None


def _resource_advice(kinds: set[str]) -> str:
    """
    The advice when every failed video failed for the computer's own reasons (kinds from _resource_kind):
    it names what ran out, so the person frees the right thing, and hedges where the cause is a guess.
    """
    if kinds == {"disk"}:
        return ("The computer ran out of disk space while detecting, so neither the setup nor the videos are "
                "the cause: free some disk space and run again.")
    if kinds <= {"memory", "worker"} and "memory" in kinds:
        # a worker that died beside a MemoryError was stopped for memory too
        return ("The computer ran out of memory while detecting, so neither the setup nor the videos are the "
                "cause: free some memory, or detect fewer videos at once (--jobs 1), and run again.")
    if kinds == {"worker"}:
        # worded without "out of memory": the website reads that as certain (rendering.py, explain_error).
        # Not "if it stops again with --jobs 1": with one job, detection runs in this process, so a system
        # kill for memory there ends the pipeline before it can give any advice
        return ("A detection worker stopped without saying why. Most often the computer did not have enough "
                "memory for it: free some memory, or detect fewer videos at once (--jobs 1), and run again. If "
                "it keeps happening with plenty of memory free, the cause is most likely the setup (the pose model, "
                "its Python packages, or a processor they do not support), or more rarely a damaged video.")
    return ("The computer ran out of memory or disk space while detecting, so neither the setup nor the videos "
            "are the cause: free some memory and disk space, or detect fewer videos at once (--jobs 1), and "
            "run again.")


def _prefetch_advice(e: Exception, mode: str) -> str:
    """
    The last line of the message when RTMPose's models cannot be fetched, chosen by
    the cause: it is the line the desktop tester shows, so it carries the fix.
    """
    if isinstance(e, ImportError):
        return (f"rtmlib or a package it needs could not be imported ({e}): install the backend's "
                f"requirements (pip install -r requirements.txt in backend/) and run again.")
    if _looks_like_broken_model(f"{type(e).__name__}: {e}"):
        # a cut-off download is kept and never fetched again (rtmlib checks no size or hash)
        return "A model download was cut off and kept: " + rtmpose_damaged_model_advice(mode)
    if isinstance(e, urllib.error.HTTPError):       # before URLError, its parent: the server did answer
        return (f"The model server answered {e.code}: the file may have moved or the server may be busy; "
                f"try again later, and if it keeps failing, update rtmlib.")
    if isinstance(e, urllib.error.URLError) and isinstance(e.reason, ssl.SSLError):
        return ("The model server's certificate could not be checked (a network that inspects HTTPS, or "
                "Python without its certificates): set SSL_CERT_FILE or install the certificates, then run again.")
    if isinstance(e, (urllib.error.URLError, ConnectionError, TimeoutError, socket.gaierror)):
        return (f"rtmlib downloads them on first use into {rtmpose_cache_dir()}; "
                f"check the internet connection and run again.")
    if isinstance(e, OSError) and e.errno in (errno.EACCES, errno.EPERM, errno.EROFS, errno.ENOSPC):
        return (f"The models could not be saved in {rtmpose_cache_dir()}: the folder is not writable or the "
                f"disk is full. Free space or fix the folder's permissions, then run again.")
    return ("Check the internet connection and run again. If it fails the same way again, "
            "a damaged download may be the cause: " + rtmpose_damaged_model_advice(mode))


def _run_stages(
    video_paths,
    out_path,
    performer_height_m,
    model_path,
    camera,
    fov,
    clap_times,
    calibration_path,
    recalibrate,
    max_error_px,
    smoothing,
    bvh,
    resume,
    stop_after,
    detector,
    smoother,
    clap_threshold,
    jobs,
    options=None,
    sync_signal="clap",
    roll=None,
) -> str | None:
    """The stages in order; returns the stage name if stop_after ended the run early."""
    n = len(video_paths)
    model_path = model_path or default_model_path()
    camera = camera or ["auto"] * n
    fov = fov or [config.DEFAULT_HFOV_DEG] * n

    ids = camera_ids_for(video_paths)
    paths = io.stage_paths(out_path, ids)
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)

    types = camera_types(video_paths, camera)
    print("Cameras: " + ", ".join(f"cam{c} {kind}" for c, kind in enumerate(types)))

    # Stage 1: 2D joints per camera. Saved raw (before sync resamples them).
    # The videos still to detect run several at a time (--jobs), each in its
    # own process; every one is attempted, and the failures are reported together.
    keypoints: list = [None] * n
    todo = []
    redetected_short = []     # cameras whose saved joints held only part of the video
    # kept beside the output until the calibration is solved again, so the warning that the calibration may come
    # from a partial run reaches every later run, also one that stops before calibration (scan of 2026-11-28, 2)
    partial_marker = Path(out_path).with_suffix(".partial-read.json")
    options = options or {}
    settings = detector_settings(options)
    model_now = _model_record(detector, model_path)
    model_default = _model_record(detector, default_model_path())
    # the checksum of each camera's keypoints file as this run read it, for the 3D joints' record
    kp_checksums: dict = {}
    # the video fingerprint each camera's joints belong to, checked again once detection is over
    kp_videos: dict = {}
    for i, (video, cid) in enumerate(zip(video_paths, ids)):
        kp_path = paths["keypoints"][cid]
        saved = None
        if resume and kp_path.exists():
            try:
                saved, fingerprint, saved_checksum = io.load_keypoints(
                    str(kp_path), with_fingerprint=True, with_checksum=True)
            except io.StageFileDamaged as e:
                print(f"{e}, detecting again")
        if saved is not None:
            # files saved before --detector existed were all made by MediaPipe
            saved_detector = fingerprint.get("detector", "mediapipe")
            if not io.fingerprint_matches(fingerprint, video):
                print(
                    f"{kp_path.name} was made from a different version of {video}, detecting again"
                )
            elif saved_detector != detector:
                print(
                    f"{kp_path.name} was made with {saved_detector}, detecting again with {detector}"
                )
            elif fingerprint.get("detector_settings", {}) != settings:
                print(
                    f"{kp_path.name} was made with other {detector} settings "
                    f"({fingerprint.get('detector_settings') or 'defaults'}), detecting again"
                )
            elif fingerprint.get("model") and model_now and fingerprint["model"] != model_now:
                print(
                    f"{kp_path.name} was made with another MediaPipe model "
                    f"({fingerprint['model'].get('name')}), detecting again"
                )
            # files saved before the model was recorded were almost all made with the default model
            elif saved_detector == "mediapipe" and not fingerprint.get("model") and model_now \
                    and not _is_default_model(model_now, model_default):
                print(
                    f"{kp_path.name} does not record its model, and {model_now['name']} is not "
                    f"the default one, detecting again"
                )
            else:
                # a file saved before detection checked for a read that stopped
                # partway can hold only part of the video: check it against the
                # video's length, and do not trust it when the video cannot be opened
                held_s = saved.timestamps[-1] + 1.0 / saved.fps if len(saved.timestamps) else 0.0
                try:
                    length_s = detect.video_duration(video)
                except detect.UnreadableVideoError as e:
                    print(f"{video} could not be opened to check {kp_path.name} against it ({e}), "
                          f"detecting again")
                else:
                    # a file with no frames is never reused; one with frames is checked when the length is known
                    if not len(saved.timestamps) or (length_s and detect.read_is_short(
                            video, saved.timestamps[-1], length_s, saved.fps, len(saved.timestamps))):
                        print(
                            f"{kp_path.name} holds only {held_s:.1f} s of the "
                            f"{f'{length_s:.1f} s' if length_s else 'whole'} in {video} (an earlier read stopped "
                            f"partway), detecting again; "
                            f"if {Path(calibration_path).name} was made from that run, add --recalibrate (with --height-m)"
                        )
                        redetected_short.append(cid)
                        _note_partial_read(partial_marker, cid)
                    else:
                        unchecked = ("" if length_s else
                                     " (not checked for a cut-off read: the video states no length)")
                        print(f"Using saved joints for {video} ({kp_path.name}){unchecked}")
                        saved.camera_id = cid
                        keypoints[i] = saved
                        kp_checksums[cid] = saved_checksum
                        # in the form video_fingerprint gives (a hand-edited file may hold the numbers as text)
                        kp_videos[cid] = {"size": int(fingerprint["size"]), "mtime_ns": int(fingerprint["mtime_ns"])}
                        continue
        kp_videos[cid] = io.video_fingerprint(video)
        todo.append(
            (video, cid, kp_path, {**kp_videos[cid], "detector": detector,
                                   **({"detector_settings": settings} if settings else {}),
                                   **({"model": model_now} if model_now else {})})
        )

    if redetected_short:
        metrics.record("stage1.redetected_short", redetected_short)
    if todo:
        at_once = detect_jobs(len(todo), jobs)
        for video, cid, _, _ in todo:
            print(f"Detecting joints in {video} ({detector}"
                  + "".join(f", {k} {v}" for k, v in options.items()) + ")")
        if at_once > 1:
            print(f"Detecting {len(todo)} videos at once, {at_once} processes")
        if detector == "rtmpose":
            # once, here: detection processes that each find the models missing race to save them
            mode = options.get("mode", config.RTMPOSE_MODE)
            try:
                prefetch_rtmpose_models(mode)
            except Exception as e:
                raise SystemExit(
                    f"Could not download RTMPose's {mode} models: {type(e).__name__}: {e}\n"
                    + _prefetch_advice(e, mode))
        with metrics.time("detect_total"):
            seconds, failures = _detect_videos(todo, model_path, detector, at_once, options=options)
        for cid, took in seconds.items():
            metrics.record(f"timing.detect.{cid}_s", round(took, 3))
        if failures:
            metrics.record("stage1.failed", failures)
            names = {cid: Path(video).name for video, cid, _, _ in todo}
            lines = [
                f"Detection failed for {names[cid]}: {error}"
                for cid, error in failures.items()
            ]
            # every camera counts, including those whose saved joints were reused
            saved = n - len(failures)
            kept = f"The other {saved} video(s)' joints are saved next to the output. " if saved else ""
            if all(e.startswith(f"{detect.IncompleteVideoError.__name__}:") for e in failures.values()):
                advice = (
                    kept + "Every failed video stopped partway through being read: if it was uploaded, "
                    "upload it again; if it is on a drive or network share, check that it stays connected "
                    "(or copy the videos to this computer), then rerun with --resume."
                )
            elif detector == "rtmpose" and all(_looks_like_broken_model(e) for e in failures.values()):
                # also for one video (a --resume run): rtmlib trusts any model file already in its
                # cache, so a damaged one keeps failing every run until it is deleted
                advice = ("RTMPose's model file could not be loaded or is the wrong model, so a file in "
                          "its model cache is damaged: "
                          + rtmpose_damaged_model_advice(options.get("mode", config.RTMPOSE_MODE)))
                if saved:
                    advice += f" The other {saved} video(s)' joints are saved; rerun with --resume."
            elif all(_resource_kind(e) for e in failures.values()):
                # every video failing alike would otherwise be blamed on the setup below; memory or disk running
                # out fails every video the same way too, and the setup is fine
                advice = _resource_advice({_resource_kind(e) for e in failures.values()})
                if saved:
                    advice += f" The other {saved} video(s)' joints are saved; rerun with --resume."
            elif saved:
                advice = (
                    f"The other {saved} video(s)' joints are saved next to the output: "
                    f"fix or leave out the failed ones and rerun with --resume."
                )
            elif len(failures) > 1 and len(set(failures.values())) == 1:
                # one error for every video points at the setup, not the files
                advice = (
                    "Every video failed the same way, so the cause is the setup "
                    "(the pose model file or its Python packages), not the videos."
                )
            else:
                advice = "Check the files (are they videos the computer can play?)."
            lines.append(
                f"Detection failed for {len(failures)} of {n} video(s): "
                f"{', '.join(names[c] for c in failures)}. " + advice
            )
            raise SystemExit("\n".join(lines))
        for i, (video, cid) in enumerate(zip(video_paths, ids)):
            if keypoints[i] is None:
                keypoints[i], kp_checksums[cid] = io.load_keypoints(str(paths["keypoints"][cid]), with_checksum=True)
                keypoints[i].camera_id = cid

    for cid, kp in zip(ids, keypoints):
        metrics.record(f"stage1.{cid}", metrics.keypoints_summary(kp))

    if _stop("keypoints", stop_after):
        return "keypoints"

    # Stage 2a: one shared clock. A saved sync file supplies the clap times
    # (skipping the audio search) while the videos, the sync signal and the
    # clap threshold are the ones it was made with; resampling is cheap and
    # always runs, and the file is rewritten every time, so its timeline always
    # matches the joints it came from (same contents give the same checksum,
    # so the 3D joints stay reusable).
    sync_path = paths["sync"]
    mark = "chirp" if sync_signal == "chirp" else "clap"
    videos_now = {cid: io.video_fingerprint(v) for v, cid in zip(video_paths, ids)}
    moved = [cid for cid in ids if {k: kp_videos[cid].get(k) for k in ("size", "mtime_ns")} != videos_now[cid]]
    if moved:
        raise SystemExit(
            f"{', '.join(Path(video_paths[ids.index(cid)]).name for cid in moved)} changed while this run was "
            f"using it, so its joints and its {mark} time would not match. Run again "
            f"(with --resume only the changed video is detected again)."
        )
    sync_settings = {"signal": sync_signal, "threshold": float(clap_threshold)}
    clap_source = "audio" if clap_times is None else "given"
    typed_by_hand = list(ids) if clap_times is not None else []
    search_only = None          # camera ids whose mark is searched for alone; the rest keep saved times
    replaced = []               # cameras whose hand-typed time gives way to the audio search
    saved_sync = info = None
    if clap_times is None and resume and sync_path.exists():
        try:
            saved_sync, info = io.load_sync(str(sync_path), with_info=True)
        except io.StageFileDamaged as e:
            print(f"{e}, searching for the {mark} again")
    if saved_sync is not None:
        saved_typed = [cid for cid in (info["typed_by_hand"] or []) if cid in ids]
        saved_settings = info["settings"] or {}
        if any(cid not in saved_sync.clap_time_s for cid in ids):
            print(f"{sync_path.name} is for different cameras, searching for the {mark} again")
            replaced = saved_typed
        else:
            if info["video_fingerprints"] is None:
                changed = []
                print(f"{sync_path.name} was saved before it recorded its videos, using its clap times this once")
            else:
                changed = [cid for cid in ids if info["video_fingerprints"].get(cid) != videos_now[cid]]
            # files saved before the settings were recorded count as made with these
            other = []
            if saved_settings.get("signal", sync_signal) != sync_signal:
                other.append(f"the {saved_settings['signal']}")
            old_threshold = float(saved_settings.get("threshold", clap_threshold))
            if old_threshold != float(clap_threshold) and set(saved_typed) != set(ids):
                other.append(f"clap threshold {old_threshold:g} (now {float(clap_threshold):g})")
            names = ", ".join(Path(video_paths[ids.index(cid)]).name for cid in changed)
            if other:
                print(f"{sync_path.name} was made with {' and '.join(other)}, searching for the {mark} again")
                replaced = saved_typed
            elif not changed:
                clap_times = [saved_sync.clap_time_s[cid] for cid in ids]
                clap_source = "saved file"
                typed_by_hand = saved_typed
                print(f"Using saved clap times from {sync_path.name}")
            elif mark == "chirp" and len(changed) < len(ids):
                # each chirp is found on its own, against the known sweep
                search_only = changed
                typed_by_hand = [cid for cid in saved_typed if cid not in changed]
                replaced = [cid for cid in saved_typed if cid in changed]
                print(f"{names} changed since {sync_path.name} was saved, searching for the chirp again "
                      f"in {'it' if len(changed) == 1 else 'them'}; the other videos keep their saved times")
            else:
                # each clap is cross-checked against camera 0's, so all are found together
                print(f"{names} changed since {sync_path.name} was saved, searching for the {mark} again"
                      + (" in every video" if len(changed) < len(ids) else ""))
                replaced = saved_typed
    if replaced:
        print(f"The {mark} times typed by hand for {', '.join(replaced)} are replaced by the audio search; "
              f"to keep yours, give every video's time with --sync")
    try:
        with metrics.time("sync"):
            if search_only:
                found = sync.detect_sync_times(
                    [video_paths[ids.index(cid)] for cid in search_only], sync_signal, clap_threshold)
                found = dict(zip(search_only, found))
                clap_times = [found.get(cid, saved_sync.clap_time_s[cid]) for cid in ids]
                clap_source = "saved file and audio"
            sync_result, keypoints = sync.synchronise(
                video_paths, keypoints, clap_times, clap_threshold, signal=sync_signal
            )
    except sync.ClapNotFoundError as e:
        # a lower threshold cannot help when the audio itself cannot be decoded
        weaker = "" if isinstance(e, sync.AudioUnreadableError) else \
            f" --clap-threshold 0.5 accepts weaker {mark}s."
        raise SystemExit(
            f"{e}\n--sync takes one {mark} time per video in seconds, e.g. --sync 1.25 0.80 1.10; "
            f"a video player shows the time.{weaker}"
        )
    _stop_if_videos_changed(video_paths, ids, videos_now, f"the {mark} sync")
    io.save_sync(sync_result, str(sync_path), videos_now, sync_settings, typed_by_hand)
    # what the 3D joints depend on: the clap times and timeline, not the settings saved beside them
    sync_checksum = io.sync_checksum(sync_result)

    # api.py takes "Clap at" / "Chirp at", the desktop tester "Clap at", as the end of sync
    print(
        ("Chirp at " if sync_signal == "chirp" else "Clap at ")
        + ", ".join(f"{cid} {t:.3f} s" for cid, t in sync_result.clap_time_s.items())
    )
    metrics.record("sync.clap_time_s", sync_result.clap_time_s)
    metrics.record("sync.clap_times_from", clap_source)
    metrics.record("sync.signal", sync_signal)
    metrics.record("sync.clap_threshold", float(clap_threshold))
    metrics.record("sync.common_frames", int(len(sync_result.common_timestamps)))
    metrics.record("sync.common_fps", float(config.TARGET_FPS))

    if _stop("sync", stop_after):
        return "sync"

    # Stage 2b: where the cameras are, then real-world units, floor and Y up.
    calib_path = Path(calibration_path)
    if calib_path.exists() and not recalibrate:
        print(f"Using existing calibration {calib_path}")
        short_before = _partial_reads(partial_marker)
        if short_before:
            print(
                f"Warning: {calib_path.name} was not remade, but the saved joints of "
                f"{', '.join(short_before)} held only part of the video and were detected "
                f"again. If {calib_path.name} was made from that earlier run, rerun with --recalibrate (and --height-m)."
            )
        rig, calib_checksum = io.load_rig(str(calib_path), with_checksum=True)
        metrics.record("calibrate.reused_file", str(calib_path))

        if len(rig.cameras) != n:
            raise SystemExit(
                f"{calib_path} has {len(rig.cameras)} cameras but {n} videos were given, "
                f"add --recalibrate"
            )

    else:
        if performer_height_m is None:
            raise SystemExit(
                "--height-m (performer height in metres) is needed to calibrate"
            )

        with metrics.time("calibrate"):
            rig = calibrate_cameras(keypoints, video_paths, types, fov)
            rough_pose = triangulate.triangulate_sequence(keypoints, rig)
            rig = scale_floor.make_metric(rig, rough_pose, performer_height_m)
        _stop_if_videos_changed(video_paths, ids, videos_now, "calibration")
        calib_checksum = io.save_rig(rig, str(calib_path))
        # solved from complete joints now: the warning about an earlier partial read no longer applies
        partial_marker.unlink(missing_ok=True)

        print(f"Saved calibration to {calib_path}")

    metrics.record("calibrate.reprojection_error_px", rig.reprojection_error_px)
    # a reused file is checked too: its errors are saved with it (None: a file without them, unknown)
    warning = calibration_warning(rig, max_error_px)
    metrics.record("calibrate.over_max_error", (warning is not None) if rig.reprojection_error_px else None)
    # the limit it was judged by, so a page that shows the warning later shows the same number (issue #191)
    metrics.record("calibrate.max_error_px", float(max_error_px))
    if warning:
        print(warning, flush=True)
    metrics.record("calibrate.camera_types", dict(zip(ids, types)))

    if _stop("calibrate", stop_after):
        return "calibrate"

    # Stage 2c: final 3D joints. Saved before smoothing, since smoothing is the
    # cheap step most likely to be tuned. The file keeps a checksum of each
    # input: the calibration and keypoints files as this run read or wrote them,
    # and the clap times and timeline from sync (not the whole sync file, whose
    # settings and video records do not change the joints). A resumed run reuses
    # it only while all of them are unchanged (file times tie within
    # milliseconds, and an older file can replace a newer one).
    pose_path = paths["pose"]
    inputs = {"calibration": calib_checksum, "sync": sync_checksum,
              **{f"keypoints.{cid}": kp_checksums[cid] for cid in ids}}
    pose = None
    if resume and pose_path.exists():
        try:
            saved_pose, saved_inputs = io.load_pose3d(str(pose_path), with_inputs=True)
        except io.StageFileDamaged as e:
            print(f"{e}, triangulating again")
        else:
            changed = sorted(n for n in set(saved_inputs) | set(inputs) if saved_inputs.get(n) != inputs.get(n))
            if not saved_inputs:
                print(f"{pose_path.name} was saved before it recorded its inputs, triangulating again")
            elif changed:
                print(f"{_describe_inputs(changed)} changed since {pose_path.name} was saved, triangulating again")
            else:
                pose = saved_pose
                print(f"Using saved 3D joints from {pose_path.name}")
    if pose is None:
        with metrics.time("triangulate"):
            pose = triangulate.triangulate_sequence(keypoints, rig)
        io.save_pose3d(pose, str(pose_path), inputs)
    metrics.record("pose_raw", metrics.pose_summary(pose, joints_provided(detector)))

    if _stop("triangulate", stop_after):
        return "triangulate"

    raw_pose = pose
    if smoothing:
        with metrics.time("smooth"):
            pose = smooth.smooth(smooth.fill_gaps(pose), smoother)
    metrics.record("pose_final", metrics.pose_summary(pose, joints_provided(detector)))

    io.save_pose3d_json(pose, out_path, sync_result.common_timestamps)
    print(f"Saved {len(pose.points)} frames of 3D joints to {out_path}")

    # Per-frame joint quality for the website's results view. A pose.npz saved before
    # triangulation kept each camera's error has it rebuilt (an approximation, see quality.py).
    # Optional: the take goes on without it rather than fail.
    skipped = quality.write(str(paths["quality"]), raw_pose, pose, keypoints, rig)
    metrics.record("quality.skipped", skipped)
    if skipped:
        print(f"Per-frame joint quality not written: {skipped}")
    else:
        print(f"Saved per-frame joint quality to {paths['quality']}")
        # the whole-take table's numbers, kept where Django already stores metrics (quality.py, summary)
        metrics.record("quality.summary", quality.summary_from_file(str(paths["quality"])))

    # Stage 3: skeleton rig file (.bvh next to the JSON, same name).
    if bvh:
        bvh_path = Path(out_path).with_suffix(".bvh")
        with metrics.time("rig"):
            export_bvh(pose, str(bvh_path), roll=roll, pose_model=detector)
        print(f"Saved skeleton animation to {bvh_path}")
    return None


def export_bvh(pose, bvh_path: str, roll: str | None = None, pose_model: str | None = None) -> None:
    """
    Stage 3: Pose3D -> H36M skeleton with fixed bone lengths -> joint rotations -> .bvh.
    roll is how limb twist is chosen (rotations.ROLL_METHODS; config.ROLL when None).
    pose_model is the stage 1 detector that made the pose, if known; it only
    names the cause in the log when the take has no hand points.
    """
    roll = config.ROLL if roll is None else roll
    rig = rotations.solve_rig(pose, roll=roll)
    rig_positions, offsets, root_positions = rig.positions, rig.offsets, rig.root
    local_rotations, unsolved, copied = rig.local, rig.unsolved, rig.copied
    metrics.record(
        "rig.bone_lengths",
        metrics.bone_length_summary(rig_positions, RIG_JOINTS, RIG_PARENTS),
    )
    metrics.record("rig.roll", roll)
    rotating = [n for n in RIG_JOINTS if n not in RIG_END_SITES]
    per_joint = {n: int(c) for n, c in zip(rotating, unsolved.sum(axis=0))}
    measured_from_details = {}
    for i, n in enumerate(rotating):
        if n not in rotations.DETAIL_RULES:
            continue
        c, u = copied[:, i], unsolved[:, i]
        # frames with the points back but still fading out of the copied pose
        fading = ~c & ~u & (rotations.fade_weights(c) > 0)
        measured_from_details[n] = {"measured": int((~c & ~u & ~fading).sum()), "copied": int(c.sum()),
                                    "fading": int(fading.sum())}
    metrics.record("rig.feet_and_hands", {n: c for n, c in measured_from_details.items() if n != "Head"})
    metrics.record("rig.head", measured_from_details["Head"])
    hand_points = any(measured_from_details[n]["measured"] for n in rotations.HAND_RULES)
    metrics.record("rig.hand_points", hand_points)
    # palm readings too narrow to trust (rotations.palm_mask): the twist is kept from the last good one
    details = skeleton.detail_points(pose)
    ignored = {}
    for side in ("Left", "Right"):
        index, pinky = details.get(side + "Index"), details.get(side + "Pinky")
        if index is None or pinky is None:
            continue
        width = np.linalg.norm(index - pinky, axis=1)
        ignored[side] = int((np.isfinite(width) & ~rotations.palm_mask(width)).sum())
    metrics.record("rig.palm_ignored_frames", ignored)
    for side, n in ignored.items():
        if n:
            print(f"{side} hand: {n} of {len(copied)} frames had the index and pinky points too close "
                  "together to trust the palm's direction; its last good twist is kept there")
    if not hand_points:
        model_lacks_hands = pose_model is not None and "LEFT_INDEX" not in joints_provided(pose_model)
        cause = f"The {pose_model} pose model has no hand points" if model_lacks_hands else \
            "No hand points were found in this take"
        advice = " MediaPipe measures them." if model_lacks_hands else ""
        print(f"{cause}, so the hands follow the forearms in the skeleton file "
              f"(no wrist bend or palm turn).{advice}")
    for n, c in measured_from_details.items():
        if c["copied"] and (hand_points or n not in rotations.HAND_RULES):
            print(f"{n}: {c['copied']} of {len(copied)} frames had no usable points to measure it "
                  "and copy the rotation of the bone above, fading into it and out of it")
    held = int(unsolved.any(axis=1).sum())
    metrics.record("rig.unsolved_frames", held)
    metrics.record("rig.unsolved_frames_per_joint", per_joint)
    if held:
        joints = ", ".join(f"{n} {c}" for n, c in per_joint.items() if c)
        print(
            f"{held} frames had a joint whose rotation could not be "
            f"solved ({joints}); it keeps the previous frame's rotation there"
        )
    euler = rotations.to_euler_degrees(local_rotations, bvh_writer.ROTATION_ORDER)
    bvh_writer.write_bvh(bvh_path, offsets, root_positions, euler, pose.fps)


def per_camera(parser, name, values, n):
    """One value for all cameras, or one per camera."""
    if values is None:
        return None
    if len(values) == 1:
        return values * n
    if len(values) != n:
        parser.error(
            f"{name} takes one value for all cameras or one per camera ({n}), got {len(values)}"
        )
    return values


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Phone/webcam videos (2 or more cameras) to 3D joints."
    )
    parser.add_argument(
        "videos",
        nargs="+",
        help="One video per camera, at least 2, each starting with a clap. The first is the reference camera.",
    )
    parser.add_argument(
        "--height-m",
        type=float,
        default=None,
        help="Performer height in metres; sets the real-world scale (needed when calibrating).",
    )
    parser.add_argument(
        "--out",
        default=str(DEFAULT_OUT),
        help="Output JSON path (3D joints per frame). Default: backend/output/out3d.json",
    )
    parser.add_argument(
        "--detector",
        choices=list(BACKENDS),
        default=DEFAULT_BACKEND,
        help=f"Pose model for stage 1 (default: {DEFAULT_BACKEND}). When comparing detectors, also "
        "pass --recalibrate or a separate --calibration file per detector, otherwise the "
        "first detector's calibration is reused.",
    )
    parser.add_argument(
        "--rtmpose-mode",
        choices=list(RTMPOSE_MODES),
        default=config.RTMPOSE_MODE,
        help=f"RTMPose model size (default: {config.RTMPOSE_MODE}). lightweight is fastest, "
        "performance most accurate; only used with --detector rtmpose.",
    )
    parser.add_argument(
        "--rtmpose-device",
        choices=list(RTMPOSE_DEVICES),
        default="cpu",
        help="Where RTMPose runs (default: cpu). cuda needs an NVIDIA GPU and onnxruntime-gpu "
        "installed in place of onnxruntime; the run stops at once if the GPU cannot be used.",
    )
    parser.add_argument(
        "--rtmpose-detect-every",
        type=int,
        default=config.RTMPOSE_DETECT_EVERY,
        help="Run RTMPose's person detector every N frames (default: 1, every frame). In between, "
        "the performer is looked for around the previous frame's joints: faster, but check fast "
        "movement and people walking through the shot.",
    )
    parser.add_argument(
        "--model",
        default=None,
        help="MediaPipe pose_landmarker .task file (default: MODEL_FILEPATH in .env, or the "
        "repo's model). Other detectors download their own models.",
    )
    parser.add_argument(
        "--camera",
        nargs="+",
        choices=["auto", "iphone", "webcam"],
        default=["auto"],
        help="Camera type, one for all or one per video. auto: iPhone if the video has Apple's "
        "focal length metadata, otherwise webcam (any non-iPhone camera, uses --fov).",
    )
    parser.add_argument(
        "--fov",
        nargs="+",
        type=float,
        default=[config.DEFAULT_HFOV_DEG],
        help="Horizontal field of view in degrees of the non-iPhone cameras, one for all or one per video.",
    )
    parser.add_argument(
        "--sync",
        nargs="+",
        type=float,
        default=None,
        help="Clap time in seconds in each video, one per video. Default: found from the audio.",
    )
    parser.add_argument(
        "--sync-signal",
        choices=list(sync.SYNC_SIGNALS),
        default="clap",
        help="What marks t = 0 in every video (default: clap). chirp: the sweep from "
        "python -m mocap_pipeline.stage2_reconstruct.chirp, played once from one speaker while "
        "every camera records; --sync and --clap-threshold then apply to the chirp.",
    )
    parser.add_argument(
        "--clap-threshold",
        type=float,
        default=1.0,
        help="Multiplies how loud a clap must be against the room (default 1.0 = the config values). "
        "0.5 accepts a clap half as strong; use it when the clap is reported as not loud enough.",
    )
    parser.add_argument(
        "--calibration",
        default=str(DEFAULT_CALIBRATION),
        help="Calibration file, reused if it exists. Default: backend/output/calibration.json",
    )
    parser.add_argument(
        "--recalibrate",
        action="store_true",
        help="Ignore an existing calibration file.",
    )
    parser.add_argument(
        "--max-error",
        type=float,
        default=config.CALIB_MAX_ERROR_PX,
        help="Calibration above this mean reprojection error (px) is kept but flagged with a warning.",
    )
    parser.add_argument(
        "--smoother",
        choices=list(smooth.SMOOTHERS),
        default=config.SMOOTHER,
        help=f"Stage 2c filter (default: {config.SMOOTHER}). savgol: Savitzky-Golay, "
        f"{config.SMOOTH_WINDOW_FRAMES}-frame window. butterworth: zero-phase low-pass at "
        f"{config.BUTTER_CUTOFF_HZ:g} Hz. Runs even with --resume, so two resumed runs compare them.",
    )
    parser.add_argument(
        "--jobs",
        type=int,
        default=config.DETECT_JOBS,
        help="How many videos to detect joints in at once, each in its own process "
        f"(default: one per video, up to {config.DETECT_MAX_AUTO_JOBS} and the number of "
        "CPU cores). 1 runs them one by one.",
    )
    parser.add_argument(
        "--no-smooth", action="store_true", help="Skip gap filling and smoothing."
    )
    parser.add_argument(
        "--no-bvh",
        action="store_true",
        help="Skip the skeleton animation (.bvh written next to the --out JSON).",
    )
    parser.add_argument(
        "--roll",
        choices=list(rotations.ROLL_METHODS),
        default=config.ROLL,
        help=f"How the skeleton file twists the arms and legs about their bones (default: {config.ROLL}). "
        "smooth: carry the twist forward and ease it toward the natural one, so it never flips. "
        "per-frame: the natural twist of each frame alone, with no memory of earlier frames; "
        "where MediaPipe sees the hand, the forearm and hand take the palm's twist at once, "
        "noise included.",
    )
    parser.add_argument(
        "--resume",
        action="store_true",
        help="Reuse the stage files saved next to --out from an earlier run (joints, clap "
        "times, 3D points) instead of recomputing them. Changed videos are detected.",
    )
    parser.add_argument(
        "--stop-after",
        choices=STAGES,
        default=None,
        help="Run up to this stage, save its file next to --out, and stop.",
    )
    args = parser.parse_args()

    n = len(args.videos)
    if n < config.MIN_CAMERAS:
        parser.error(
            f"give at least {config.MIN_CAMERAS} videos, one per camera (got {n})"
        )
    if args.sync is not None and len(args.sync) != n:
        parser.error(f"--sync needs one clap time per video ({n})")

    run(
        args.videos,
        args.out,
        performer_height_m=args.height_m,
        model_path=args.model,
        camera=per_camera(parser, "--camera", args.camera, n),
        fov=per_camera(parser, "--fov", args.fov, n),
        clap_times=args.sync,
        calibration_path=args.calibration,
        recalibrate=args.recalibrate,
        max_error_px=args.max_error,
        smoothing=not args.no_smooth,
        bvh=not args.no_bvh,
        resume=args.resume,
        stop_after=args.stop_after,
        detector=args.detector,
        smoother=args.smoother,
        clap_threshold=args.clap_threshold,
        jobs=args.jobs,
        rtmpose_mode=args.rtmpose_mode,
        rtmpose_device=args.rtmpose_device,
        rtmpose_detect_every=args.rtmpose_detect_every,
        sync_signal=args.sync_signal,
        roll=args.roll,
    )


if __name__ == "__main__":
    main()
