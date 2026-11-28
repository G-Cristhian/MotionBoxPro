"""
What a web user sees when a render fails (motionboxpro/apps/motions/rendering.py): the error keeps its name
and is never blank, server paths are taken out, and the log lines shown on the web leave tracebacks on the
server. These helpers import nothing from Django, so no database is needed.
"""
import io
import json
from types import SimpleNamespace

import pytest

from motionboxpro.apps.motions.rendering import (
    LINE_LIMIT,
    LOG_TAIL_LINES,
    LOG_TAIL_WINDOW,
    _keep_metrics,
    cap,
    describe_error,
    explain_error,
    log_tail,
    remove_paths,
)

VIDEO = "/home/someone/CS472_Mocap/backend/media/recording/3f2a/cam1.mp4"
REPLACEMENTS = {
    VIDEO: '"Warm-up" (Cam 2)',
    "/tmp/motion-version-abc123/": "",
    "/tmp/motion-version-abc123": "the render's working folder",
    "/home/someone/CS472_Mocap/backend/media": "media",
}


# ---- describe_error -----------------------------------------------------------------------

def test_error_without_text_is_named_not_blank():
    # out of memory has no text; before, the web showed "The render failed: unknown error"
    assert describe_error(MemoryError()) == "MemoryError"


def test_error_keeps_its_name_with_its_text():
    # str(KeyError('Head')) alone is "'Head'", which says nothing about what went wrong
    assert describe_error(KeyError("Head")) == "KeyError: 'Head'"
    assert describe_error(OSError(28, "No space left on device")) == "OSError: [Errno 28] No space left on device"


def test_pipeline_stop_keeps_its_message():
    error = SystemExit("Could not find a clap in cam1.mp4.")
    assert describe_error(error) == "The pipeline stopped: Could not find a clap in cam1.mp4."


@pytest.mark.parametrize(
    "code, expected",
    [
        (3, "The pipeline stopped with exit code 3."),
        (None, "The pipeline stopped before writing its outputs, without giving a reason."),
        (0, "The pipeline stopped before writing its outputs, without giving a reason."),
        ("   ", "The pipeline stopped without giving a reason."),
    ],
)
def test_pipeline_stop_without_a_message_still_says_something(code, expected):
    assert describe_error(SystemExit(code)) == expected


def test_interrupt_is_named():
    assert describe_error(KeyboardInterrupt()) == "KeyboardInterrupt"


# ---- remove_paths -------------------------------------------------------------------------

def test_video_path_becomes_its_recording_and_camera():
    text = f"{VIDEO} has no audio track, so the clap cannot be found."
    assert remove_paths(text, REPLACEMENTS) == '"Warm-up" (Cam 2) has no audio track, so the clap cannot be found.'


def test_temporary_folder_is_cut_to_the_file_name():
    text = "[Errno 28] No space left on device: '/tmp/motion-version-abc123/out3d.json'"
    assert remove_paths(text, REPLACEMENTS) == "[Errno 28] No space left on device: 'out3d.json'"
    assert remove_paths("cannot clean /tmp/motion-version-abc123", REPLACEMENTS) == (
        "cannot clean the render's working folder"
    )
    # a temporary folder the render did not name (an older render's) is cut by the general rule
    assert remove_paths("missing: '/tmp/motion-version-zzz/out3d.bvh'") == "missing: 'out3d.bvh'"


def test_longest_known_path_wins():
    # the video lies inside the media folder; the video's own label must win over "media/..."
    assert "Warm-up" in remove_paths(VIDEO, REPLACEMENTS)


def test_unknown_absolute_paths_are_cut_to_their_file_name():
    assert remove_paths("cannot open /srv/app/backend/models/pose.task") == "cannot open pose.task"
    assert remove_paths(r"cannot open C:\Users\jo\mocap\backend\media\cam0.mp4") == "cannot open cam0.mp4"
    assert remove_paths("cannot open C:/Users/jo/cam0.mp4") == "cannot open cam0.mp4"


def test_web_addresses_and_plain_words_are_left_alone():
    text = "See https://docs.example.com/guide/clap.html and use 1/2 speed, km/h or and/or."
    assert remove_paths(text) == text


def test_no_replacements_is_fine():
    assert remove_paths("") == ""
    assert remove_paths("nothing to change", None) == "nothing to change"


# ---- log_tail -----------------------------------------------------------------------------

def test_log_tail_drops_tracebacks_but_keeps_the_error_line():
    log = "\n".join(
        [
            "Detecting cam0.mp4: 100%",
            "Traceback (most recent call last):",
            '  File "/home/someone/CS472_Mocap/backend/motionboxpro/apps/motions/rendering.py", line 46, in render_version',
            "    _run_pipeline(version, folder, log)",
            "KeyError: 'Head'",
            "",
            "During handling of the above exception, another exception occurred:",
            "",
            "Traceback (most recent call last):",
            '  File "/usr/lib/python3.12/json/decoder.py", line 1, in decode',
            "ValueError: bad",
        ]
    )
    assert log_tail(log) == ["Detecting cam0.mp4: 100%", "KeyError: 'Head'", "ValueError: bad"]


def test_log_tail_removes_paths():
    log = f"Reading {VIDEO}\nSaved /tmp/motion-version-abc123/keypoints_cam1.npz\n"
    assert log_tail(log, REPLACEMENTS) == [
        'Reading "Warm-up" (Cam 2)',
        "Saved keypoints_cam1.npz",
    ]


def test_log_tail_keeps_only_the_last_lines():
    log = "\n".join(f"line {i}" for i in range(100))
    tail = log_tail(log)
    assert len(tail) == LOG_TAIL_LINES
    assert tail[-1] == "line 99"
    assert log_tail(log, limit=0) == []


def test_log_tail_of_an_empty_log_is_empty():
    assert log_tail("") == []
    assert log_tail("\n\n   \n") == []


# ---- _keep_metrics ------------------------------------------------------------------------

def test_metrics_are_kept_when_present(tmp_path):
    (tmp_path / "out3d.metrics.json").write_text(json.dumps({"run": {"status": "failed", "error": "x"}}))
    version, log = SimpleNamespace(metrics="old"), io.StringIO()
    _keep_metrics(version, tmp_path, log)
    assert version.metrics == {"run": {"status": "failed", "error": "x"}}
    assert log.getvalue() == ""


def test_missing_metrics_clear_the_field(tmp_path):
    version = SimpleNamespace(metrics="old")
    _keep_metrics(version, tmp_path, io.StringIO())
    assert version.metrics is None


def test_unreadable_metrics_never_raise(tmp_path):
    # on a failed render this runs while the real error is on its way out, and must not replace it
    (tmp_path / "out3d.metrics.json").write_text("{not json")
    version, log = SimpleNamespace(metrics="old"), io.StringIO()
    _keep_metrics(version, tmp_path, log)
    assert version.metrics is None
    assert "out3d.metrics.json could not be read: JSONDecodeError" in log.getvalue()


# ---- remove_paths: forms a path can take (the 2026-11-14 scan's examples) ------------------

@pytest.mark.parametrize(
    "text, expected",
    [
        # a quoted path, as Python prints a file name in an error, may hold spaces
        ("No such file: '/home/john smith/clips/a.mp4'", "No such file: 'a.mp4'"),
        ("No such file: 'C:\\\\Users\\\\bob smith\\\\clips\\\\x.mp4'", "No such file: 'x.mp4'"),
        # a home folder itself: its name is the account name
        ("dir /home/gianni/", "dir ~/"),
        ("dir C:\\Users\\bob\\", "dir ~/"),
        # after ':', 'file:' and an ellipsis
        ("Could not open file:///srv/secret/dir/x.mp4", "Could not open x.mp4"),
        ("Unable to open path:/srv/secret/dir/x.mp4", "Unable to open path:x.mp4"),
        ("Loading.../srv/secret/dir/x.mp4", "Loading...x.mp4"),
        # a Windows path as Python prints it inside quotes (repr), with doubled backslashes
        ("'C:\\\\Users\\\\bob\\\\clips\\\\x.mp4'", "'x.mp4'"),
        ("open C:\\\\Users\\\\bob\\\\clips\\\\x.mp4 failed", "open x.mp4 failed"),
        # relative paths that say so
        ("./uploads/secret/x.mp4", "x.mp4"),
        ("../a/b/c.mp4", "c.mp4"),
        ("~/secret/x.mp4", "x.mp4"),
        # a list of paths keeps its separators
        ("path=/srv/a/b.mp4;/srv/c/d.mp4", "path=b.mp4;d.mp4"),
        ("/srv/a/b.mp4, /srv/c/d.mp4", "b.mp4, d.mp4"),
        # a top folder not on the list: cut when the path is long or names a file (the fix commit's check)
        ("No such file: '/scratch/bob/models/x.onnx'", "No such file: 'x.onnx'"),
        ("loading /models/pose/x.onnx", "loading x.onnx"),
        ("loading /models/x.onnx", "loading x.onnx"),
    ],
)
def test_paths_in_every_form_are_cut(text, expected):
    assert remove_paths(text) == expected


@pytest.mark.parametrize(
    "text",
    [
        "ratio (3)/4/5",
        "took 120 /ms/frame",
        "use 1/2 speed, km/h or and/or",
        "See https://docs.example.com/guide/clap.html",
        # a relative path that does not say so cannot be told from ordinary words; it stays (it holds no
        # account name, and the server's own paths are absolute)
        "backend/media/secret/y.mp4",
    ],
)
def test_ordinary_text_is_not_cut(text):
    assert remove_paths(text) == text


def test_known_paths_are_found_in_their_escaped_windows_form_too():
    video = "C:\\Users\\jo\\media\\recording\\cam1.mp4"
    replacements = {video: '"Front" (Cam 1)'}
    assert remove_paths(f"cannot open '{video}'", replacements) == "cannot open '\"Front\" (Cam 1)'"
    escaped = video.replace("\\", "\\\\")
    assert remove_paths(f"cannot open '{escaped}'", replacements) == "cannot open '\"Front\" (Cam 1)'"


def test_a_space_in_the_media_folders_own_path_does_not_leak():
    # the fix commit's check: "C:\Users\John Smith\..." became "~ Smith\..."
    media = "C:\\Users\\John Smith\\CS472_Mocap\\backend\\media"
    line = f"{media}\\recording\\ab12\\cam0.mp4: 40%"
    assert remove_paths(line, {media: "media"}) == "cam0.mp4: 40%"
    media = "/Users/John Smith/CS472_Mocap/backend/media"
    assert remove_paths(f"{media}/recording/ab12/cam0.mp4: 40%", {media: "media"}) == "cam0.mp4: 40%"
    assert remove_paths(f"{media} is full", {media: "media"}) == "media is full"


def test_another_file_in_the_media_folder_is_cut_to_its_name():
    # the media folder's label is for the folder alone; a file inside it is cut like any other path
    other = "/home/someone/CS472_Mocap/backend/media/recording/9b1c/other.mp4"
    assert remove_paths(f"missing {other}", REPLACEMENTS) == "missing other.mp4"
    assert remove_paths("/home/someone/CS472_Mocap/backend/media is full", REPLACEMENTS) == "media is full"


# ---- explain_error and cap ----------------------------------------------------------------

@pytest.mark.parametrize(
    "error, expected",
    [
        (MemoryError(), "The server ran out of memory during the render.\nMemoryError"),
        (
            OSError(28, "No space left on device"),
            "The server ran out of disk space during the render.\nOSError: [Errno 28] No space left on device",
        ),
        (
            KeyboardInterrupt(),
            "The render was stopped on the server (for example by a restart) before it finished.\nKeyboardInterrupt",
        ),
        (KeyError("Head"), "KeyError: 'Head'"),
        (SystemExit("No clap found."), "The pipeline stopped: No clap found."),
    ],
)
def test_server_failures_are_said_plainly_first(error, expected):
    assert explain_error(error) == expected


def test_numpy_out_of_memory_counts_as_out_of_memory():
    np = pytest.importorskip("numpy")
    try:
        np.empty(2**47, dtype=np.float64)  # 1 PiB, refused at once; no memory is touched
    except MemoryError as error:
        assert explain_error(error).startswith("The server ran out of memory during the render.\n")
        assert "Unable to allocate" in explain_error(error)
    else:  # pragma: no cover
        pytest.skip("the allocation did not fail")


def test_an_error_whose_text_cannot_be_read_is_named():
    class Broken(Exception):
        def __str__(self):
            raise RuntimeError("no text")

    assert describe_error(Broken()) == "Broken (its message could not be read)"


def test_cap_marks_what_it_cuts():
    assert cap("short", 10) == "short"
    assert cap("a" * 20, 10, " [cut]") == "a" * 10 + " [cut]"


# ---- log_tail: progress lines and odd endings ---------------------------------------------

def test_a_progress_counter_counts_once():
    log = "Detecting\n" + "".join(f"\rframe {i}/200" for i in range(200)) + "\nDone detecting\n"
    assert log_tail(log) == ["Detecting", "frame 199/200", "Done detecting"]


def test_windows_line_endings_keep_their_lines():
    assert log_tail("one\r\ntwo\r\n") == ["one", "two"]


def test_an_exception_group_traceback_is_left_out():
    log = "\n".join(
        [
            "Detecting",
            "  + Exception Group Traceback (most recent call last):",
            '  |   File "/srv/app/x.py", line 1, in run',
            "  | ExceptionGroup: two failed (2 sub-exceptions)",
            "  +-+---------------- 1 ----------------",
            "    | KeyError: 'a'",
            "    +------------------------------------",
        ]
    )
    assert log_tail(log) == ["Detecting"]


def test_long_lines_are_cut_and_only_the_end_of_a_huge_log_is_read():
    tail = log_tail("x" * (LINE_LIMIT + 10))
    assert tail == ["x" * LINE_LIMIT + " … (line cut short)"]
    huge = "the very first line\n" + "filler\n" * (LOG_TAIL_WINDOW // 5) + "last line\n"
    tail = log_tail(huge, limit=10**9)  # no line limit: only the window bounds what is read
    assert tail[-1] == "last line"
    assert "the very first line" not in tail
    assert len(tail) <= LOG_TAIL_WINDOW // len("filler\n") + 1


# ---- render fix commit 2 (the scan of 010a415) -----------------------------------------------

@pytest.mark.parametrize(
    "text, expected",
    [
        # folders with spaces, unquoted, as a native library prints them (the scan's examples)
        (r"Cannot open C:\Users\John Smith\AppData\a.mp4", "Cannot open a.mp4"),
        ("/home/john smith/video.mp4", "video.mp4"),
        ("/Users/Jane Doe/Movies/a.mov", "a.mov"),
        ("/mnt/c/Users/John Smith/out.json", "out.json"),
        (r"Could not open C:\Program Files\Python312\lib\x.py", "Could not open x.py"),
        (r"Error loading D:\video files\a take.mp4", "Error loading a take.mp4"),
        ("~/my videos/take one/a.mp4: bad", "a.mp4: bad"),
        # forward slashes in a Windows path, as ffmpeg prints one
        ("ffmpeg: C:/Users/John Smith/AppData/Local/Temp/motion-version-ab/out3d.json: Invalid data",
         "ffmpeg: out3d.json: Invalid data"),
        # network paths, in each form
        ("//fileserver/share/rec/a.mp4 and more", "a.mp4 and more"),
        (r"\\server\share\dir\a.mp4 failed", "a.mp4 failed"),
        (r"open '\\\\server\\share\\a.mp4' failed", "open 'a.mp4' failed"),
        # a file name, then words, then a slash: the words are not a folder
        ("/home/john smith/a.mp4 failed and/or x", "a.mp4 failed and/or x"),
        (r"C:\Users\x\a.mp4 and then /foo", "a.mp4 and then /foo"),
    ],
)
def test_paths_with_spaces_and_network_paths_are_cut(text, expected):
    assert remove_paths(text, REPLACEMENTS) == expected


@pytest.mark.parametrize("text", ["(3)/4/5/6", "10/20/30 frames", "a rate of 3 m/s/ms/x", "a // b/c", "2026/11/16/12"])
def test_numbers_and_units_of_any_length_stay(text):
    assert remove_paths(text, REPLACEMENTS) == text


def test_a_known_path_in_forward_slash_form_is_found():
    folder = r"C:\Users\John Smith\AppData\Local\Temp\motion-version-ab"
    replacements = {folder + "\\": "", folder: "the render's working folder"}
    assert remove_paths("ffmpeg: C:/Users/John Smith/AppData/Local/Temp/motion-version-ab/out3d.json: bad", replacements) == "ffmpeg: out3d.json: bad"
    assert remove_paths("cd C:/Users/John Smith/AppData/Local/Temp/motion-version-ab failed", replacements) == "cd the render's working folder failed"


def test_another_file_that_starts_with_a_known_files_name_is_not_renamed():
    video = "/srv/media/recording/3f2a/a b.mp4"
    out = remove_paths(f"kept {video}.bak", {video: '"Warm-up" (Cam 2)', "/srv/media": "media"})
    assert "Warm-up" not in out and "/srv" not in out and out.endswith("b.mp4.bak")


def test_long_runs_of_words_and_slashes_stay_fast():
    import time

    start = time.perf_counter()
    for text in ("C:\\" + "a b c d\\" * 2000 + " x" * 5000, "/home/" + "a b/" * 3000 + "x y " * 3000,
                 "\\\\" + "w " * 20000, "//" + "a b c/" * 5000):
        remove_paths(text, REPLACEMENTS)
    assert time.perf_counter() - start < 2


def test_a_worker_processs_traceback_is_left_out_with_its_quote_lines():
    log = (
        "Detecting\n"
        "concurrent.futures.process._RemoteTraceback:\n"
        '"""\n'
        "Traceback (most recent call last):\n"
        '  File "/srv/app/x.py", line 1, in f\n'
        "ValueError: bad frame 3\n"
        '"""\n'
        "\n"
        "The above exception was the direct cause of the following exception:\n"
        "\n"
        "Traceback (most recent call last):\n"
        '  File "/srv/app/y.py", line 2, in g\n'
        "ValueError: bad frame 3\n"
    )
    assert log_tail(log, REPLACEMENTS) == ["Detecting", "ValueError: bad frame 3"]


OOM_IN_DETECTION = SystemExit(
    "Detection failed for cam0.mp4: MemoryError: \n"
    "Detection failed for cam1.mp4: MemoryError: \n"
    "Detection failed for 2 of 2 video(s): cam0.mp4, cam1.mp4. The computer ran out of memory while detecting ..."
)


@pytest.mark.parametrize(
    "error, first",
    [
        (OOM_IN_DETECTION, "The server ran out of memory during the render."),
        (SystemExit("Detection failed for cam0.mp4: MemoryError: Unable to allocate 1.2 GiB for an array"),
         "The server ran out of memory during the render."),
        (SystemExit("Detection failed for cam0.mp4: BrokenProcessPool: A process in the process pool was "
                    "terminated abruptly while the future was running or pending."),
         "A part of the render was stopped on the server, most often because the server ran out of memory."),
        (SystemExit("Detection failed for cam0.mp4: OSError: [Errno 28] No space left on device"),
         "The server ran out of disk space during the render."),
    ],
)
def test_memory_or_disk_running_out_inside_the_pipelines_message_is_said_plainly_first(error, first):
    lines = explain_error(error).split("\n")
    assert lines[0] == first
    assert lines[1].startswith("The pipeline stopped: Detection failed for cam0.mp4")


def test_a_broken_worker_pool_raised_as_itself_is_said_plainly_first():
    from concurrent.futures.process import BrokenProcessPool

    error = BrokenProcessPool("A process in the process pool was terminated abruptly")
    assert explain_error(error).split("\n")[0].startswith("A part of the render was stopped on the server")


def test_the_pipelines_other_stops_get_no_server_line():
    error = SystemExit("Could not find a clap in cam1.mp4.")
    assert explain_error(error) == "The pipeline stopped: Could not find a clap in cam1.mp4."


def _pipeline_stop(errors: list[str]) -> SystemExit:
    """The pipeline's own message for videos that failed with these errors, with its real advice line."""
    from mocap_pipeline import run_pipeline

    kinds = {run_pipeline._resource_kind(e) for e in errors}
    # the pipeline writes this advice only when every error is the computer's own; anything else is a test
    # of a message that cannot happen
    assert None not in kinds, errors
    lines = [f"Detection failed for cam{i}.mp4: {e}" for i, e in enumerate(errors)]
    names = ", ".join(f"cam{i}.mp4" for i in range(len(errors)))
    lines.append(f"Detection failed for {len(errors)} of {len(errors)} video(s): {names}. "
                 + run_pipeline._resource_advice(kinds))
    return SystemExit("\n".join(lines))


@pytest.mark.parametrize(
    "errors, first",
    [
        # the pipeline's advice for a full disk says only "disk space" now, but a mixed one says "out of memory
        # or disk space": the disk signs are read first, so a full disk is never told it ran out of memory
        (["OSError: [Errno 28] No space left on device: 'cam0.joints.json'"] * 2,
         "The server ran out of disk space during the render."),
        (["MemoryError: ", "OSError: [Errno 28] No space left on device"],
         "The server ran out of disk space during the render."),
        (["MemoryError: Unable to allocate 1.2 GiB for an array"] * 2,
         "The server ran out of memory during the render."),
        # a worker that died without a word: the hedged advice holds no memory sign, so the worker line
        (["BrokenProcessPool: A process in the process pool was terminated abruptly"] * 2,
         "A part of the render was stopped on the server, most often because the server ran out of memory."),
    ],
)
def test_the_pipelines_real_advice_gets_the_right_server_line(errors, first):
    lines = explain_error(_pipeline_stop(errors)).split("\n")
    assert lines[0] == first
    assert lines[1].startswith("The pipeline stopped: Detection failed for cam0.mp4")


@pytest.mark.parametrize(
    "text, expected",
    [
        # privacy first: a folder with spaces is taken whole, even when ordinary words follow (they stay in the
        # server's log); this keeps every server folder and account name out of the message
        ("/home/x/out failed and/or retry", "or retry"),
        ("C:\\data\\renders frame 12/30", "30"),
        # a file name followed by punctuation ends the path
        ("see /home/x/a.mp4) and/or b", "see a.mp4) and/or b"),
        ("C:\\x\\a.mp4. Try again/later", "a.mp4. Try again/later"),
        ("\\\\server\\my share\\a.mp4 and/or b", "a.mp4 and/or b"),
        # and real paths with spaces are still cut
        ("/home/john smith/my take.mp4 failed", "my take.mp4 failed"),
        ("/home/john smith/out/ is full", "out/ is full"),
        ("Could not open C:\\Users\\John Smith\\AppData\\Local\\Temp\\cam0.mp4.", "Could not open cam0.mp4."),
        ("/Users/Jane Doe/Movies/Take 2/a.mov) failed", "a.mov) failed"),
        # more path after the words does not make a file name with punctuation part of a folder
        ("see /home/x/a.mp4) and/c/d.txt", "see a.mp4) and/c/d.txt"),
        ("C:\\x\\a.mp4. Then retry\\later\\b.txt", "a.mp4. Then retry\\later\\b.txt"),
    ],
)
def test_a_folder_with_spaces_is_hidden_whole_and_punctuation_after_a_file_name_ends_the_path(text, expected):
    assert remove_paths(text) == expected


@pytest.mark.parametrize(
    "text, expected",
    [
        # the folder under home or Users is an account name: it stays hidden whatever follows the path
        ("/home/john smith/output failed", "output failed"),
        ("C:\\Users\\John Smith\\Desktop failed", "Desktop failed"),
        # privacy first: the words after the path go with it (they stay in the server's log)
        ("/Users/Jane Doe/out failed and/or retry", "or retry"),
        ("~/my videos/out is full", "out is full"),
    ],
)
def test_an_account_name_with_a_space_never_shows(text, expected):
    assert remove_paths(text) == expected


@pytest.mark.parametrize(
    "errors, first",
    [
        # a worker lost beside a MemoryError was stopped for memory too: the plain memory line, as the advice
        (["MemoryError: ", "BrokenProcessPool: A process in the process pool was terminated abruptly"],
         "The server ran out of memory during the render."),
        (["OSError: [Errno 28] No space left on device", "BrokenProcessPool: terminated abruptly"],
         "The server ran out of disk space during the render."),
        # Windows' own words for a full disk
        (["OSError: [WinError 112] There is not enough space on the disk"] * 2,
         "The server ran out of disk space during the render."),
    ],
)
def test_mixed_failures_get_the_server_line_their_advice_gives(errors, first):
    lines = explain_error(_pipeline_stop(errors)).split("\n")
    assert lines[0] == first


def test_the_hedged_worker_advice_reads_as_no_certain_cause_on_the_website():
    # the website reads "out of memory" and the like as certain: the hedged advice must not hold them
    from mocap_pipeline import run_pipeline
    from motionboxpro.apps.motions import rendering

    advice = run_pipeline._resource_advice({"worker"})
    assert not any(sign in advice for sign in rendering._MEMORY_SIGNS + rendering._DISK_SIGNS)
    assert "--jobs 1, the cause is the setup" not in advice
    assert "If it keeps happening with plenty of memory free, the cause is most likely the setup" in advice
    assert "not the videos" not in advice


@pytest.mark.parametrize(
    "text, expected",
    [
        # every one of these showed a server folder or part of an account name under render fix 3's rule
        ("Could not create C:\\Mocap Renders\\take1", "Could not create take1"),
        ("D:\\John Smith\\take1", "take1"),
        ("C:\\Mocap Data\\warm up take 2 cam1.mp4", "warm up take 2 cam1.mp4"),
        ("C:/Mocap Renders/take1", "take1"),
        ("c:\\users\\john smith\\desktop failed", "desktop failed"),
        ("D:\\Backup\\Users\\John Smith\\Desktop", "Desktop"),
        ("\\\\server\\c$\\Users\\John Smith\\Desktop", "Desktop"),
        ("C:\\Users\\J.R. Smith\\Desktop\\a.mp4", "a.mp4"),
        ("/Users/A.J. Lee/Movies/a.mov", "a.mov"),
        ("/home/gianni/Mocap Data/take1", "take1"),
        ("\\\\fileserver\\Mocap Share\\take1", "take1"),
        # a dotted word in brackets is part of its folder, not a file name that ends the path (render fix 5
        # showed these three whole or in part)
        ("Could not write C:\\Clients (acme.com) Renders\\take1", "Could not write take1"),
        ("/home/gianni/Clients (acme.com) Renders/take1", "take1"),
        ("C:\\Renders (Vol.II) Final\\take1", "take1"),
        ("D:\\Mocap [build.v2] Out\\take1", "take1"),
    ],
)
def test_no_server_folder_or_account_name_shows(text, expected):
    assert remove_paths(text) == expected


@pytest.mark.parametrize(
    "error, first",
    [
        # Windows' memory words and onnxruntime's, through the pipeline's message
        (SystemExit("Detection failed for cam0.mp4: OSError: [WinError 1455] The paging file is too small for this "
                    "operation to complete"), "The server ran out of memory during the render."),
        (SystemExit("Detection failed for cam0.mp4: OSError: [WinError 1455] Le fichier de pagination est insuffisant"),
         "The server ran out of memory during the render."),
        # the English words alone, without the code
        (SystemExit("Detection failed for cam0.mp4: OSError: The paging file is too small for this operation to "
                    "complete"), "The server ran out of memory during the render."),
        (SystemExit("Detection failed for cam0.mp4: RuntimeError: Failed to allocate memory for requested buffer"),
         "The server ran out of memory during the render."),
        # the Windows disk code alone (a Windows in another language) and the English words alone
        (SystemExit("Detection failed for cam0.mp4: OSError: [WinError 112] Espace insuffisant sur le disque"),
         "The server ran out of disk space during the render."),
        (SystemExit("Detection failed for cam0.mp4: OSError: There is not enough space on the disk"),
         "The server ran out of disk space during the render."),
    ],
)
def test_windows_memory_and_disk_words_are_read_on_the_website(error, first):
    assert explain_error(error).split("\n")[0] == first
