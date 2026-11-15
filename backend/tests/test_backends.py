"""
Stage 1 pose backends: the Halpe-26 -> MediaPipe joint mapping, picking the
performer, the RTMPose backend's frame handling with a fake model in
place of rtmlib (no model download needed), and its ONNX Runtime threads.
"""
import contextlib
import os

import numpy as np
import pytest

from mocap_pipeline.joints import JOINT_INDEX, NUM_JOINTS
from mocap_pipeline.stage1_keypoints import backends
from mocap_pipeline.stage1_keypoints.backends import (HALPE26_JOINTS, MEDIAPIPE_FROM_HALPE26, RTMPoseBackend,
                                                      halpe26_to_mediapipe, pick_person)


def halpe_person(offset=0.0):
    """26 joints with distinct, recognisable coordinates: joint i at (i, 100 + i)."""
    keypoints = np.stack([np.arange(26), 100 + np.arange(26)], axis=1).astype(float) + offset
    scores = np.full(26, 0.9)
    return keypoints, scores


def test_mapping_puts_each_halpe_joint_in_its_mediapipe_slot():
    keypoints, scores = halpe_person()
    points, confidence = halpe26_to_mediapipe(keypoints, scores)

    assert points.shape == (NUM_JOINTS, 2) and confidence.shape == (NUM_JOINTS,)
    for mp_name, halpe_name in MEDIAPIPE_FROM_HALPE26.items():
        np.testing.assert_array_equal(points[JOINT_INDEX[mp_name]], keypoints[HALPE26_JOINTS.index(halpe_name)])
        assert confidence[JOINT_INDEX[mp_name]] == pytest.approx(0.9)


def test_mapping_keeps_left_and_right():
    keypoints, scores = halpe_person()
    points, _ = halpe26_to_mediapipe(keypoints, scores)
    assert points[JOINT_INDEX["LEFT_HEEL"], 0] == HALPE26_JOINTS.index("left_heel")
    assert points[JOINT_INDEX["RIGHT_FOOT_INDEX"], 0] == HALPE26_JOINTS.index("right_big_toe")


def test_joints_halpe_lacks_are_missing():
    points, confidence = halpe26_to_mediapipe(*halpe_person())
    for name in ("LEFT_EYE_INNER", "MOUTH_LEFT", "LEFT_PINKY", "RIGHT_THUMB"):
        assert np.isnan(points[JOINT_INDEX[name]]).all()
        assert confidence[JOINT_INDEX[name]] == 0


def test_every_joint_stages_2_and_3_use_is_filled():
    # calibration joints, plus ears, heels and foot tips (scale_floor) and the rig's sources
    needed = ["LEFT_SHOULDER", "RIGHT_SHOULDER", "LEFT_ELBOW", "RIGHT_ELBOW", "LEFT_WRIST", "RIGHT_WRIST",
              "LEFT_HIP", "RIGHT_HIP", "LEFT_KNEE", "RIGHT_KNEE", "LEFT_ANKLE", "RIGHT_ANKLE",
              "LEFT_EAR", "RIGHT_EAR", "LEFT_HEEL", "RIGHT_HEEL", "LEFT_FOOT_INDEX", "RIGHT_FOOT_INDEX"]
    assert set(needed) <= set(MEDIAPIPE_FROM_HALPE26)


def test_scores_are_clipped_and_zero_score_joints_are_nan():
    keypoints, scores = halpe_person()
    scores[HALPE26_JOINTS.index("left_knee")] = 1.7
    scores[HALPE26_JOINTS.index("right_knee")] = 0.0
    points, confidence = halpe26_to_mediapipe(keypoints, scores)

    assert confidence[JOINT_INDEX["LEFT_KNEE"]] == 1.0
    assert confidence[JOINT_INDEX["RIGHT_KNEE"]] == 0.0
    assert np.isnan(points[JOINT_INDEX["RIGHT_KNEE"]]).all()


def test_pick_person_takes_the_largest_box():
    bboxes = np.array([[0, 0, 10, 10], [50, 50, 150, 300], [0, 0, 40, 40]], dtype=float)
    assert pick_person(bboxes) == 1
    assert pick_person(np.zeros((0, 4))) is None


class FakeRtmlib:
    """Stands in for rtmlib.BodyWithFeet: fixed boxes, records which box was posed."""

    def __init__(self, bboxes):
        self.bboxes = np.asarray(bboxes, dtype=float).reshape(-1, 4)
        self.posed = []
        self.detections = 0

    def det_model(self, image):
        self.detections += 1
        return self.bboxes

    def pose_model(self, image, bboxes):
        self.posed.append(np.asarray(bboxes[0]))
        keypoints, scores = halpe_person(offset=bboxes[0][0])
        return keypoints[None], scores[None]


def make_backend(fake):
    backend = RTMPoseBackend.__new__(RTMPoseBackend)   # skip __init__: no rtmlib, no download
    backend._model = fake
    return backend


def test_no_person_gives_an_empty_frame():
    fake = FakeRtmlib([])
    points, confidence = make_backend(fake).detect(np.zeros((480, 640, 3), np.uint8), 0.0)
    assert np.isnan(points).all() and (confidence == 0).all()
    assert fake.posed == []                          # pose model never run on the whole image


def test_detect_poses_only_the_performer():
    fake = FakeRtmlib([[0, 0, 10, 10], [200, 50, 400, 450]])
    points, confidence = make_backend(fake).detect(np.zeros((480, 640, 3), np.uint8), 0.0)

    np.testing.assert_array_equal(fake.posed[0], [200, 50, 400, 450])
    assert points[JOINT_INDEX["NOSE"], 0] == 200      # offset by the chosen box
    assert confidence[JOINT_INDEX["NOSE"]] == pytest.approx(0.9)


def test_both_detectors_are_registered():
    assert {"mediapipe", "rtmpose"} <= set(backends.BACKENDS)
    with pytest.raises(ValueError, match="Unknown pose detector"):
        backends.create_backend("openpose")


def test_unknown_rtmpose_mode_is_rejected_before_loading_rtmlib():
    with pytest.raises(ValueError, match="RTMPose mode must be one of"):
        RTMPoseBackend(mode="turbo")


def test_create_backend_passes_options(monkeypatch):
    seen = {}

    class Recorder(backends.PoseBackend):
        def __init__(self, model_path=None, **options):
            seen.update(options, model_path=model_path)

    monkeypatch.setitem(backends.BACKENDS, "recorder", Recorder)
    backends.create_backend("recorder", "m.task", mode="lightweight")
    assert seen == {"mode": "lightweight", "model_path": "m.task"}


def test_gpu_check_explains_a_cpu_only_onnxruntime(monkeypatch):
    onnxruntime = pytest.importorskip("onnxruntime")
    monkeypatch.setattr(onnxruntime, "get_available_providers", lambda: ["CPUExecutionProvider"])
    with pytest.raises(RuntimeError, match="pip install \"onnxruntime-gpu"):
        backends.check_rtmpose_device("cuda")
    backends.check_rtmpose_device("cpu")                # always fine
    with pytest.raises(ValueError, match="device must be one of"):
        backends.check_rtmpose_device("tpu")


class FakeSession:
    def __init__(self, providers):
        self.providers = providers

    def get_providers(self):
        return self.providers


def test_silent_cpu_fallback_is_caught():
    fake = FakeRtmlib([])
    fake.det_model = type("Det", (), {"session": FakeSession(["CUDAExecutionProvider", "CPUExecutionProvider"])})()
    fake.pose_model = type("Pose", (), {"session": FakeSession(["CPUExecutionProvider"])})()
    backend = make_backend(fake)
    with pytest.raises(RuntimeError, match="pose model is running on CPUExecutionProvider"):
        backend._check_running_on("cuda")
    fake.pose_model.session.providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    backend._check_running_on("cuda")                    # both on the GPU: fine


def tracking_backend(fake, every):
    backend = make_backend(fake)
    backend._detect_every = every
    return backend


def test_detect_every_n_runs_the_detector_on_every_nth_frame():
    fake = FakeRtmlib([[200, 50, 400, 450]])
    backend = tracking_backend(fake, 3)
    frame = np.zeros((480, 640, 3), np.uint8)
    for i in range(7):
        backend.detect(frame, i * 33.0)
    assert fake.detections == 3                          # frames 0, 3 and 6
    # in between, the box comes from the previous frame's joints, not the detector
    joints = halpe_person(offset=200)[0]
    assert fake.posed[1][0] < joints[:, 0].min() and fake.posed[1][2] > joints[:, 0].max()


def test_every_frame_is_the_default():
    fake = FakeRtmlib([[200, 50, 400, 450]])
    backend = make_backend(fake)
    for i in range(4):
        backend.detect(np.zeros((480, 640, 3), np.uint8), i * 33.0)
    assert fake.detections == 4


def test_uncertain_joints_send_the_next_frame_to_the_detector():
    class Unsure(FakeRtmlib):
        def pose_model(self, image, bboxes):
            keypoints, scores = super().pose_model(image, bboxes)
            return keypoints, scores * 0.1                # every joint below the tracking score
    fake = Unsure([[200, 50, 400, 450]])
    backend = tracking_backend(fake, 10)
    for i in range(3):
        backend.detect(np.zeros((480, 640, 3), np.uint8), i * 33.0)
    assert fake.detections == 3


def test_box_from_joints_stays_in_the_image():
    keypoints = np.array([[-20.0, 10], [630, 470], [300, 200], [310, 210], [320, 220], [330, 230]])
    box = backends.box_from_joints(keypoints, np.full(6, 0.9), 640, 480)
    assert box[0] == 0 and box[1] == 0 and box[2] == 639 and box[3] == 479
    assert backends.box_from_joints(keypoints[:3], np.full(3, 0.9), 640, 480) is None   # too few joints


def test_detect_every_is_validated():
    with pytest.raises(ValueError, match="detect_every must be a whole number"):
        RTMPoseBackend(detect_every=0)


def test_gpu_check_preloads_the_cuda_libraries_first(monkeypatch):
    onnxruntime = pytest.importorskip("onnxruntime")
    order = []
    monkeypatch.setattr(onnxruntime, "preload_dlls", lambda: order.append("preload"), raising=False)
    monkeypatch.setattr(onnxruntime, "get_available_providers",
                        lambda: order.append("providers") or ["CUDAExecutionProvider", "CPUExecutionProvider"])
    backends.check_rtmpose_device("cuda")
    assert order == ["preload", "providers"]


def test_a_failing_preload_is_left_to_the_provider_check(monkeypatch):
    onnxruntime = pytest.importorskip("onnxruntime")
    def broken():
        raise OSError("cudnn64_9.dll not found")
    monkeypatch.setattr(onnxruntime, "preload_dlls", broken, raising=False)
    monkeypatch.setattr(onnxruntime, "get_available_providers", lambda: ["CPUExecutionProvider"])
    with pytest.raises(RuntimeError, match="needs onnxruntime-gpu"):
        backends.check_rtmpose_device("cuda")


# ---- RTMPose's ONNX Runtime threads (config.RTMPOSE_THREAD_SPINNING) ---------------------

class FakeTool:
    """An rtmlib model (YOLOX or RTMPose) as far as stop_spinning sees it."""

    def __init__(self, path):
        self.onnx_model, self.session = path, "rtmlib's session"


def test_stop_spinning_rebuilds_both_sessions_without_spinning(monkeypatch):
    ort = pytest.importorskip("onnxruntime")
    made = []
    monkeypatch.setattr(ort, "InferenceSession",
                        lambda path, sess_options, providers: made.append((path, sess_options, providers)) or path)
    model = type("Model", (), {"det_model": FakeTool("yolox.onnx"), "pose_model": FakeTool("rtmpose.onnx")})()

    backends.stop_spinning(model)

    assert [m[0] for m in made] == ["yolox.onnx", "rtmpose.onnx"]
    assert model.det_model.session == "yolox.onnx" and model.pose_model.session == "rtmpose.onnx"
    for _, options, providers in made:
        assert options.get_session_config_entry("session.intra_op.allow_spinning") == "0"
        assert options.intra_op_num_threads == 0          # thread count left to ONNX Runtime
        assert providers == ["CPUExecutionProvider"]



def identity_onnx() -> bytes:
    """
    A one-node ONNX model (y = Identity(x), float[1]) written as raw protobuf,
    so the test needs onnxruntime but not the onnx package. Field numbers are
    from onnx.proto: ModelProto ir_version 1, graph 7, opset_import 8.
    """
    def varint(n):
        out = b""
        while True:
            byte, n = n & 0x7F, n >> 7
            out += bytes([byte | (0x80 if n else 0)])
            if not n:
                return out

    def field(number, payload):            # length-delimited (strings and messages)
        return varint(number << 3 | 2) + varint(len(payload)) + payload

    def number(number, value):             # varint
        return varint(number << 3) + varint(value)

    float_1 = field(1, number(1, 1) + field(2, field(1, number(1, 1))))   # TypeProto: float tensor, shape [1]
    graph = (field(1, field(1, b"x") + field(2, b"y") + field(4, b"Identity"))   # NodeProto
             + field(2, b"g")
             + field(11, field(1, b"x") + field(2, float_1))
             + field(12, field(1, b"y") + field(2, float_1)))
    return number(1, 8) + field(7, graph) + field(8, field(1, b"") + number(2, 13))


def test_stop_spinning_on_real_sessions(tmp_path):
    # the fakes above would pass even if the option were set after the session was built;
    # a real session copies its options when created, so read them back from it
    ort = pytest.importorskip("onnxruntime")
    path = tmp_path / "identity.onnx"
    path.write_bytes(identity_onnx())
    model = type("Model", (), {"det_model": FakeTool(str(path)), "pose_model": FakeTool(str(path))})()

    backends.stop_spinning(model)

    for tool in (model.det_model, model.pose_model):
        options = tool.session.get_session_options()
        assert options.get_session_config_entry("session.intra_op.allow_spinning") == "0"
        assert options.graph_optimization_level == ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        assert options.intra_op_num_threads == 0
        assert tool.session.get_providers() == ["CPUExecutionProvider"]
        x = np.array([2.5], np.float32)
        assert tool.session.run(None, {"x": x})[0] == x

@pytest.mark.parametrize("device, spinning, stopped", [("cpu", False, True), ("cpu", True, False),
                                                        ("cuda", False, False)])
def test_backend_stops_spinning_only_on_the_cpu_by_default(monkeypatch, device, spinning, stopped):
    import sys
    import types

    fake_rtmlib = types.ModuleType("rtmlib")
    fake_rtmlib.BodyWithFeet = lambda mode, backend, device: "model"
    monkeypatch.setitem(sys.modules, "rtmlib", fake_rtmlib)
    monkeypatch.setattr(backends.config, "RTMPOSE_THREAD_SPINNING", spinning)
    calls = []
    monkeypatch.setattr(backends, "stop_spinning", calls.append)
    # the device checks are tested above; here neither the GPU nor the loaded model is real
    monkeypatch.setattr(backends, "check_rtmpose_device", lambda device: None)
    monkeypatch.setattr(RTMPoseBackend, "_check_running_on", lambda self, device: None)

    RTMPoseBackend(device=device)
    assert calls == (["model"] if stopped else [])


@pytest.mark.parametrize("mode", backends.RTMPOSE_MODES)
def test_prefetch_downloads_the_detector_and_pose_model_of_the_mode(mode, tmp_path, monkeypatch):
    rtmlib = pytest.importorskip("rtmlib")
    from rtmlib.tools import file as rtmlib_file

    monkeypatch.setenv("TORCH_HOME", str(tmp_path))     # its lock file goes here, not in the real cache
    asked = []
    monkeypatch.setattr(rtmlib_file, "download_checkpoint", lambda url: asked.append(url) or f"cache/{len(asked)}.onnx")
    paths = backends.prefetch_rtmpose_models(mode)
    urls = rtmlib.BodyWithFeet.MODE[mode]
    assert asked == [urls["det"], urls["pose"]]
    assert paths == ["cache/1.onnx", "cache/2.onnx"]


def test_prefetch_refuses_an_unknown_mode():
    with pytest.raises(ValueError, match="RTMPose mode"):
        backends.prefetch_rtmpose_models("fastest")


@pytest.mark.parametrize("env", [{}, {"XDG_CACHE_HOME": "/xdg"}, {"TORCH_HOME": "/torch", "XDG_CACHE_HOME": "/xdg"}])
def test_rtmpose_cache_dir_is_where_rtmlib_saves(env, monkeypatch):
    # written out to avoid a private import; this catches an rtmlib update that moves the folder
    pytest.importorskip("rtmlib")
    from rtmlib.tools import file as rtmlib_file
    for name in ("TORCH_HOME", "XDG_CACHE_HOME"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    # normpath on both sides: rtmlib keeps "~/.cache" as written, which on Windows mixes slashes
    assert backends.rtmpose_cache_dir() == os.path.normpath(os.path.join(rtmlib_file._get_rtmhub_dir(), "checkpoints"))


@pytest.mark.parametrize("mode", backends.RTMPOSE_MODES)
def test_model_files_are_the_ones_rtmlib_looks_for(mode, tmp_path, monkeypatch):
    # rtmlib itself finds the .onnx files at the names given, so it neither downloads nor looks elsewhere;
    # this covers the folder (including its "checkpoints" part) and the file names together
    pytest.importorskip("rtmlib")
    from rtmlib import BodyWithFeet
    from rtmlib.tools import file as rtmlib_file
    monkeypatch.setenv("TORCH_HOME", str(tmp_path))
    files = backends.rtmpose_model_files(mode)
    assert len(files) == 4 and all(os.path.dirname(f) == backends.rtmpose_cache_dir() for f in files)
    onnx = [f for f in files if f.endswith(".onnx")]
    os.makedirs(backends.rtmpose_cache_dir(), exist_ok=True)
    for f in onnx:
        open(f, "wb").close()
    monkeypatch.setattr(rtmlib_file, "download_url_to_file", lambda *a, **k: pytest.fail("rtmlib downloaded"))
    found = [rtmlib_file.download_checkpoint(BodyWithFeet.MODE[mode][kind]) for kind in ("det", "pose")]
    assert [os.path.normpath(f) for f in found] == onnx
    assert [f for f in files if not f.endswith(".onnx")] == [f[:-len(".onnx")] + ".zip" for f in onnx]


def test_damaged_model_advice_names_the_files_not_the_whole_folder(monkeypatch):
    pytest.importorskip("rtmlib")
    monkeypatch.setenv("TORCH_HOME", "/data/torch")
    advice = backends.rtmpose_damaged_model_advice("balanced")
    names = [os.path.basename(f) for f in backends.rtmpose_model_files("balanced")]
    assert advice.startswith(f"in {os.path.normpath('/data/torch/hub/checkpoints')}, delete whichever of these")
    assert all(name in advice for name in names) and "the folder tmp" in advice
    assert "delete the folder" not in advice


# A child process that runs prefetch_rtmpose_models with rtmlib's real download_checkpoint but a
# fake download: each "download" is a zip holding <name>/end2end.onnx whose bytes are the URL, so
# every .onnx file says which model it came from. It appends one line per download to `log`, and
# fails if rtmlib's unpacking folder (tmp) is there when a download starts. It says it is ready,
# then waits for the file `go`, so that several children start together.
_PREFETCH_CHILD = r"""
import os, sys, time, zipfile
from rtmlib.tools import file as rtmlib_file
from mocap_pipeline.stage1_keypoints import backends

go, log, mode = sys.argv[1:4]

def fake_download(url, dst, *args, **kwargs):
    if os.path.exists(os.path.join(os.path.dirname(str(dst)), "tmp")):
        sys.exit("tmp is there as a download starts")
    with open(log, "a") as f:
        f.write(url + "\n")
    time.sleep(1.0)                      # long enough that an unlocked second run would overlap
    with zipfile.ZipFile(dst, "w") as z:
        z.writestr(os.path.basename(url) + "/end2end.onnx", url)

rtmlib_file.download_url_to_file = fake_download
open(f"{go}.{os.getpid()}.ready", "w").close()
while not os.path.exists(go):
    time.sleep(0.01)
print("\n".join(backends.prefetch_rtmpose_models(mode)))
"""


def _run_prefetch_children(tmp_path, modes):
    """Start one prefetch child per mode, release them together, and return their (stdout, stderr, exit code)."""
    import glob
    import subprocess
    import sys
    import time
    from pathlib import Path
    env = dict(os.environ, TORCH_HOME=str(tmp_path / "torch"))
    go = tmp_path / "go"
    children = [subprocess.Popen([sys.executable, "-c", _PREFETCH_CHILD, str(go), str(tmp_path / "log"), mode],
                                 cwd=Path(__file__).resolve().parents[1], env=env,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for mode in modes]
    try:
        deadline = time.monotonic() + 60
        while len(glob.glob(f"{go}.*.ready")) < len(children) and time.monotonic() < deadline:
            if any(child.poll() is not None for child in children):
                break                                    # one died while starting; its stderr says why
            time.sleep(0.01)
        go.touch()
        return [child.communicate(timeout=120) + (child.returncode,) for child in children]
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
                child.communicate()


def _model_urls(mode):
    from rtmlib import BodyWithFeet
    return [BodyWithFeet.MODE[mode]["det"], BodyWithFeet.MODE[mode]["pose"]]


def test_runs_started_together_download_each_model_once_and_both_finish(tmp_path, monkeypatch):
    pytest.importorskip("rtmlib")
    results = _run_prefetch_children(tmp_path, ["balanced", "balanced"])
    assert [code for _, _, code in results] == [0, 0], results

    urls = _model_urls("balanced")
    # the run that waited found both models in place and downloaded nothing
    assert sorted((tmp_path / "log").read_text().split()) == sorted(urls)
    assert sum("Waiting for another run" in out for out, _, _ in results) == 1
    monkeypatch.setenv("TORCH_HOME", str(tmp_path / "torch"))
    files = [f for f in backends.rtmpose_model_files("balanced") if f.endswith(".onnx")]
    folder = backends.rtmpose_cache_dir()
    for out, _, _ in results:
        assert [os.path.normpath(p) for p in out.splitlines()[-2:]] == files
    for f, url in zip(files, urls):
        assert open(f).read() == url                 # each model file holds its own model
    assert sorted(os.listdir(folder)) == sorted([os.path.basename(f) for f in files] + [backends.RTMPOSE_LOCK_FILE])


def test_runs_of_different_modes_started_together_each_get_their_own_models(tmp_path, monkeypatch):
    pytest.importorskip("rtmlib")
    results = _run_prefetch_children(tmp_path, ["lightweight", "balanced"])
    assert [code for _, _, code in results] == [0, 0], results
    monkeypatch.setenv("TORCH_HOME", str(tmp_path / "torch"))
    for mode in ("lightweight", "balanced"):
        files = [f for f in backends.rtmpose_model_files(mode) if f.endswith(".onnx")]
        for f, url in zip(files, _model_urls(mode)):
            assert open(f).read() == url


def test_prefetch_clears_a_leftover_unpack_folder_before_downloading(tmp_path, monkeypatch):
    # a run killed while unpacking leaves tmp/.../end2end.onnx; rtmlib takes the first end2end.onnx in its
    # cache, so without the clean-up the next model downloaded could be saved as that leftover. The child
    # fails if tmp is still there when its first download starts.
    pytest.importorskip("rtmlib")
    monkeypatch.setenv("TORCH_HOME", str(tmp_path / "torch"))
    # "0": rtmlib walks the folder in name order on Windows, so this leftover comes before the new unpack
    planted = os.path.join(backends.rtmpose_cache_dir(), "tmp", "0", "end2end.onnx")
    os.makedirs(os.path.dirname(planted))
    with open(planted, "w") as f:
        f.write("leftover")
    [(out, err, code)] = _run_prefetch_children(tmp_path, ["performance"])
    assert code == 0, err
    files = [f for f in backends.rtmpose_model_files("performance") if f.endswith(".onnx")]
    for f, url in zip(files, _model_urls("performance")):
        assert open(f).read() == url


def test_prefetch_takes_no_lock_when_both_models_are_in_place(tmp_path, monkeypatch):
    # rtmlib then writes nothing, so a read-only cache works and nothing waits behind another download
    pytest.importorskip("rtmlib")
    from rtmlib.tools import file as rtmlib_file
    monkeypatch.setenv("TORCH_HOME", str(tmp_path))
    onnx = [f for f in backends.rtmpose_model_files("balanced") if f.endswith(".onnx")]
    os.makedirs(backends.rtmpose_cache_dir())
    for f in onnx:
        open(f, "wb").close()
    monkeypatch.setattr(backends, "rtmpose_cache_lock", lambda: pytest.fail("locked"))
    monkeypatch.setattr(rtmlib_file, "download_url_to_file", lambda *a, **k: pytest.fail("rtmlib downloaded"))
    assert [os.path.normpath(f) for f in backends.prefetch_rtmpose_models("balanced")] == onnx


def test_prefetch_locks_when_a_model_zip_is_still_there(tmp_path, monkeypatch):
    # a .onnx with its zip beside it: another run may be unpacking, and rtmlib would unpack the zip again
    pytest.importorskip("rtmlib")
    from rtmlib.tools import file as rtmlib_file
    monkeypatch.setenv("TORCH_HOME", str(tmp_path))
    files = backends.rtmpose_model_files("balanced")
    os.makedirs(backends.rtmpose_cache_dir())
    for f in files[:3]:                              # both .onnx, and the detector's zip
        open(f, "wb").close()
    locked = []
    real_lock = backends.rtmpose_cache_lock
    monkeypatch.setattr(backends, "rtmpose_cache_lock", lambda: locked.append(True) or real_lock())
    monkeypatch.setattr(rtmlib_file, "download_checkpoint", lambda url: url)
    backends.prefetch_rtmpose_models("balanced")
    assert locked == [True]


def test_prefetch_holds_the_cache_lock_while_it_downloads(tmp_path, monkeypatch):
    pytest.importorskip("rtmlib")
    import subprocess
    import sys
    from pathlib import Path
    from rtmlib.tools import file as rtmlib_file
    monkeypatch.setenv("TORCH_HOME", str(tmp_path))
    probe = ("import os\nfrom mocap_pipeline.stage1_keypoints import backends as b\n"
             "f = open(os.path.join(b.rtmpose_cache_dir(), b.RTMPOSE_LOCK_FILE), 'a+b')\nprint(b._try_lock(f))")

    def other_process_can_lock():
        return subprocess.run([sys.executable, "-c", probe], cwd=Path(__file__).resolve().parents[1],
                              capture_output=True, text=True, check=True).stdout.strip() == "True"

    seen = []
    monkeypatch.setattr(rtmlib_file, "download_checkpoint", lambda url: seen.append(other_process_can_lock()) or url)
    backends.prefetch_rtmpose_models("lightweight")
    assert seen == [False, False]
    assert other_process_can_lock()                  # and lets go afterwards


def test_prefetch_lock_is_released_when_the_download_fails(tmp_path, monkeypatch):
    pytest.importorskip("rtmlib")
    from rtmlib.tools import file as rtmlib_file
    monkeypatch.setenv("TORCH_HOME", str(tmp_path))

    def fail(url):
        raise ConnectionError("offline")
    monkeypatch.setattr(rtmlib_file, "download_checkpoint", fail)
    with pytest.raises(ConnectionError):
        backends.prefetch_rtmpose_models("balanced")
    with open(os.path.join(backends.rtmpose_cache_dir(), backends.RTMPOSE_LOCK_FILE), "a+b") as f:
        assert backends._try_lock(f)


def test_prefetch_deletes_the_leftover_only_once_it_holds_the_lock(tmp_path, monkeypatch):
    # deleting tmp before locking would pull another run's unpack out from under it
    pytest.importorskip("rtmlib")
    from rtmlib.tools import file as rtmlib_file
    monkeypatch.setenv("TORCH_HOME", str(tmp_path))
    leftover = os.path.join(backends.rtmpose_cache_dir(), "tmp")
    os.makedirs(os.path.join(leftover, "0"))
    there_when_locking = []
    real_lock = backends.rtmpose_cache_lock

    @contextlib.contextmanager
    def watched_lock():
        there_when_locking.append(os.path.isdir(leftover))
        with real_lock():
            yield
    monkeypatch.setattr(backends, "rtmpose_cache_lock", watched_lock)
    monkeypatch.setattr(rtmlib_file, "download_checkpoint", lambda url: url)
    backends.prefetch_rtmpose_models("balanced")
    assert there_when_locking == [True] and not os.path.exists(leftover)
