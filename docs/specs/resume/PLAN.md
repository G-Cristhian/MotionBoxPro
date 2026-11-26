# Plan: resume reuses only what still matches its inputs

Approved 2026-11-16 ("1a 2a 3 yes"), with A for both questions that were open in SPEC.md.

## Changes

`backend/mocap_pipeline/io.py`
- One `_atomic_write` helper: write to a temporary name in the same folder, then `os.replace`. Every stage save (keypoints, sync, calibration, 3D joints) goes through it.
- `file_checksum(path)`: SHA-256 of a file's bytes.
- 3D joints file: also stores `inputs`, the checksum of each input file by role (calibration, sync, keypoints per camera). Loading returns it alongside, like `load_keypoints(with_fingerprint=True)`.
- Sync file: adds `video_fingerprints`, one per camera (the same size-and-time record the keypoints files keep). New keys only, so `api.py` and older readers still work.
- Loaders raise one `StageFileDamaged` error for a file that cannot be read (bad zip, bad JSON, missing field), naming the file.

`backend/mocap_pipeline/run_pipeline.py`
- Stage 1: a damaged keypoints file prints "<file> is damaged (cut short?), detecting again" and is re-detected.
- Stage 2a: saved clap times are reused only for cameras whose video fingerprint matches; the clap is searched for again for the others (only those videos), and the log names them. An old sync file without fingerprints is trusted once (open question 2). A damaged sync file means searching again. The sync file is rewritten whenever its contents would change (new clap or a different timeline), not otherwise.
- Stage 2c: the saved 3D joints are reused only if every input's checksum matches the stored one; otherwise the log says which input changed ("calibration changed", "keypoints for cam1 changed", "sync changed", "saved before inputs were recorded"). `_up_to_date` goes away.
- Existing log line starts stay as they are, so the desktop progress parser keeps working.

`backend/mocap_pipeline/README.md` and `docs/procedures/processing-a-take.md`: the resume section says what is compared.

## Tests (`backend/tests/test_resume.py`, plus `test_io.py` where it fits)

One or more per done check:
1. Replaced video: re-detected, clap searched for that camera only (the fake records which videos were searched), triangulated again.
2. Calibration swapped for an older file: triangulated again; the same file touched but unchanged: not triangulated again.
3. Equal times forced with `os.utime` (no luck needed): triangulated again; the old flaky test run 50 times in stage 5.
4. Keypoints, sync and joints files cut in half: each stage redone, the run finishes.
5. Real `synchronise` with clap times given, videos changed to 60 frames: sync file has 60 frames, as does the result.
6. A save that fails part way (a patched writer that raises): the old file is unchanged and no temporary file is left.
7. Existing `test_resume_skips_detection_sync_and_triangulation` still passes.
8. Files saved by main's code (written with today's `save_*` format): joints rebuilt once, sync trusted once and upgraded; `api.py`'s sync and keypoints readers on the new files.

Must keep working: the rest of `backend/tests`, especially `test_resume.py` and `test_api.py`.

## Slices (each: test first, see it fail, code, full backend tests, commit)

1. Atomic saves and the damaged-file error (checks 4, 6).
2. Input checksums in the 3D joints file, replacing the time comparison (checks 2, 3, 7, part of 8).
3. Video fingerprints in the sync file; clap searched again only for changed cameras (check 1).
4. Rewrite the sync file when its timeline changes; old sync files trusted once (checks 5, 8).
5. README and procedure text.

## Risks

- **Checksumming large keypoints files slows resume.** A 5,400-frame file is a few MB; SHA-256 takes milliseconds. Shows up as a slower "Using saved 3D joints" step; measured in stage 5 on the real take's files.
- **Searching for the clap for one camera only** could pick a different sound than the original search did for the others. Shows up as a clap time far from the others; the existing cross-check (#119 notes it is weak) still runs.
- **Merge conflict with `ai/fix-partial-video-read`** in the stage 1 reuse block. Shows up when the second branch merges; resolved by hand.
- **A teammate's tool reads `out3d.pose.npz` directly.** Only new fields are added, so old readers still work.

## Stage 5 (see it working)

The done checks on the test fakes, plus one real resume on the three-iPhone take already detected on claude-dev (`/var/tmp/mocap-rd-real/`, read only; copied first): replace one video's file time, resume, show the log.

## Cost estimate

About $14 to $20 in all: plan so far about $4; build $6 to $9; stage 5 about $1; scan about $4 to $6 (Sonnet xhigh scan, Opus and Fable checks).

## Changes during the build

1. **A changed video means searching for the clap in every video, not only the changed one** (chirps: only the changed ones, as planned). Found while building slice 3: `sync.detect_claps` refines each camera's clap against camera 0's sound (`stage2_reconstruct/sync.py:200-207`), so searching one video alone would skip that cross-check, and if camera 0's saved time was typed by hand the new time would not line up with it. Chirps are found one by one against the known sweep, so they keep the plan. Done check 1's "the other cameras keep theirs" therefore holds for chirps only. Confirmed by Gianni, 2026-11-16 ("1 yes"), with hand-typed clap times now remembered in the sync file and a plain message when the audio search replaces them.
2. **Slices 3 and 4 built as one commit**, since both change how the sync file is saved.
3. **The sync file is rewritten on every run**, rather than only when its contents would change: identical contents give an identical checksum, so the saved 3D joints stay reusable, and the code is simpler. Shown on the real take (stage 5, step E).
4. **`test_new_calibration_retriangulates` now writes a different calibration** instead of touching the same file, which no longer counts as a change; a new test checks that a touched but unchanged calibration is not triangulated again (#134 named this test gap).
5. **`load_rig` also raises `StageFileDamaged`** for an unreadable calibration file, for a clearer message; the pipeline does not redo calibration on it (out of scope).
6. **Scan fixes (2026-11-16, Gianni: "2 yes").** The scan of f4a05b8 (Sonnet, checked by Opus and Fable) found: the sync signal and clap threshold were not recorded, so switching them reused the old times (and a chirp resume after one video changed could mix clap and chirp times); the MediaPipe model file was not recorded; the 3D joints' checksums were read from disk at stage 2c rather than taken when each file was read or written; `out3d.json`, the `.bvh` and the metrics file were written in place; a folder in a file's place was called "damaged" and a sync file of the wrong shape crashed; a killed save left a randomly named temporary file forever, and the longer name broke very long file names; the "damaged" line could be shown by the desktop tester as a run's error. All fixed in one commit, with tests.
7. **Rescan fixes (2026-11-16, Gianni: "1 yes 2 a 3 a").** The rescan of 5cca2fb found: the fixed temporary name followed a link planted at it (now removed first and created new, never followed); keypoints saved before the model was recorded were kept with any `--model` (now kept only with the default model, Gianni's "2 a"); a video replaced while the run used it went unnoticed (now the run stops with a message); the 3D joints were rebuilt when only the sync settings changed, under a wrong message (they now record the clap times and timeline only); a wrong-typed setting in a sync file crashed (now damaged); a disk read error was called "damaged" (now reported as itself); five behaviours had no test. Fixed in one commit; Gianni chose one Opus review of it ("3 a") rather than a full rescan.
8. **Opus review fixes (2026-11-20, Gianni: "1 yes").** The review of b7e0d87 found four small problems, all fixed in one last commit with no further scan: a keypoints file whose video record held its numbers as text made every resume stop with "changed while this run was using it" (the record is now kept as numbers); with the default MediaPipe model file missing, keypoints saved before the model was recorded were detected again even with a copy of the default model (the model's name now decides when the default file is not there to compare with); three test gaps (the temporary file opened without following a link, the timeline in the sync checksum, the sync checksum taken from this run and not the file on disk) and one test that always passed; and wording that still described the sync entry as a file checksum. It also closes the rest of the rescan's mid-run finding: the videos are checked again after the sync and after calibration, and the run stops before saving if one was replaced in between.
