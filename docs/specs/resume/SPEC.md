# Resume reuses only what still matches its inputs

Branch `ai/resume-fingerprints`, off origin/main ec26dcb. Issues #86 (all three parts), #134 and #118.

## What and why

`run_pipeline --resume` (also the desktop tester's Resume box) reruns a take and reuses the files saved by the last run. Today it can reuse files that no longer match what it was given, or crash on a damaged one:

- The saved 3D joints are reused when they are "at least as new" as their inputs. Files written in the same few milliseconds tie, so after re-detecting a video the old joints can be kept (#86 part 1; the test `test_changed_video_is_detected_again` fails 6 of 40 runs on main).
- A different calibration file that happens to be older than the saved joints is loaded, but the joints from the old calibration are kept (#134).
- A keypoints file cut short (Ctrl-C, full disk, the desktop tester's Cancel) crashes every later resumed run with `BadZipFile` (#86 part 2).
- After the videos change, the saved sync file keeps its old timeline (12 frames while the result has 60) (#86 part 3).
- A video replaced under the same name gets the old video's clap time (#118, also when two videos with the same name swap places).

All five reproduced on main on 2026-11-16 with probes on the repo's own test fakes.

The reporter wants (#134's words): "A resumed run should reuse only what still matches its inputs."

## Who uses it

Teammates running the pipeline from the command line with `--resume`, and anyone using the desktop tester with Resume ticked. The web app and the local API always run from scratch and are unaffected, but the API reads the sync and keypoints files, so those must stay readable as they are.

## Out of scope

- #84 (a calibration file reused by camera count alone, so reordered cameras pair with the wrong videos).
- Noticing changed pipeline settings other than the detector (for example triangulation or calibration constants in `config.py`).
- The partial-video-read check on the local branch `ai/fix-partial-video-read` (it edits the lines next to these; whichever merges second gets a small merge conflict).

## Decided

- 2026-11-16, Gianni, "1 a": one branch for the whole family (#86 all three parts, #134, #118).
- 2026-11-16, Gianni, "1a 2a 3 yes": the saved 3D joints remember each input file by a checksum of its contents (videos keep their size-and-time fingerprint); old 3D joints files are rebuilt once and an old sync file is trusted once, then rewritten; spec and plan approved.

## Done checks

Each passes or fails by looking at the run's printed log and files, or a test's output.

1. **Changed video.** Replace one video and resume: that camera's joints are detected again, its clap is searched for again (the other cameras keep theirs), and the 3D joints are rebuilt. The log says why for each.
2. **Different calibration.** Resume with another calibration file, including one older than the saved joints: the 3D joints are rebuilt, and the log says the calibration changed.
3. **No ties.** `test_changed_video_is_detected_again` passes 50 runs out of 50, and a new test that forces equal file times passes.
4. **Damaged files.** A keypoints, sync or 3D joints file cut in half: the resumed run says the file is damaged, redoes that stage and finishes.
5. **Timeline.** After the videos change, the sync file's number of frames equals the frames in `out3d.json`.
6. **No half-written files.** A save interrupted part way leaves the previous file intact (or no file), never a broken one.
7. **Nothing changed, nothing redone.** Resuming with the same inputs still reuses every stage (no detection, clap search or triangulation).
8. **Still compatible.** The desktop tester's progress bar still recognises the resume lines (`desktop/src/shared/progress.ts:132-165`); files from before the change load as the open question 2 answer says; `api.py` still reads the sync and keypoints files; the backend test suite passes.
