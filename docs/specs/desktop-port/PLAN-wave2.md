# Desktop port, second wave: plan

For `SPEC-wave2.md`. Branch `ai/desktop-port-wave2` from main 1942aed. Status: approved 2026-11-28 ("1a 2 yes"); built, scanned and fixed 2026-11-28 to 29.

## Pull requests

Two, so the most useful half can be deployed and tried early:

- **PR A** (slices 0 to 5): deleting, log wording, render settings, the video check using them, rerun with the other smoother, camera order. Carries the wave's one database migration (0006: a settings field on each render). Dzmitry runs migrate once.
- **PR B** (slices 6 to 9): chirp sync, calibration reuse, compare table, timeline marks. No migration planned.

Each PR: the repo's checks, a scan (Sonnet xhigh, then Opus check, Fable check as standing go-ahead), fixes, then pushed and merged under the notebook's own-PR rule (main merged in first, checks rerun).

## Slices

0. **Delete and wording.** Server routes and confirm dialogs for what question 8 settles (at least failed and cancelled renders); a running render refused. Recording delete refused while a motion with renders uses it, with the motions named. Log wording: the pipeline messages that name an option (`--resume`, `--sync`, `--recalibrate`, `--height-m`, `--clap-threshold`) get website words where the website shows them (the render's live log, failure messages, video check), without changing what the command line prints.
1. **Settings stored and used.** Migration 0006: `settings` (JSON) on the render, validated by the start-render request: smoother (savgol, butterworth), clap loudness (1.0, 0.7, 0.5), clap times (one per camera or none), field of view per camera (only cameras without lens data; 30 to 120 degrees), sync signal (clap, chirp), calibration source (new, or an earlier render, slice 7). Passed to the pipeline's `run()`. Shown with the render's results. An empty settings object gives exactly today's render.
2. **Settings form.** "More settings" under the pose model, closed until opened, starting from the last render's settings. Clap time boxes empty by default, with the line "Leave empty to find each clap from the sound (the default)", and "Use the video check's times" when a check has run. Field of view only for cameras the video check (or the recording's lens data) says are not iPhones. Keyboard reachable, labelled.
3. **Video check uses the settings.** The check takes the form's clap loudness, clap times and sync signal, so a quiet clap or a chirp can be checked before rendering.
4. **Rerun with the other smoother.** A button on a finished render: a new render with the same settings except the smoother.
5. **Camera order.** A route that sets the camera slots of a motion with no renders (refused otherwise); up and down buttons per camera, the first labelled "reference camera"; focus stays on the moved camera.
6. **Chirp.** The server makes the sync sound once with the pipeline's own chirp code (so the sound played is exactly the one listened for) and serves it; a play button and a download link on the motion page, with one line on how to use it.
7. **Calibration reuse.** A list of the user's finished renders whose cameras match (count, and video size camera by camera); choosing one writes its stored calibration into the render's folder and runs without recalibrating; the log and results say it was reused, with the warning that the cameras must not have moved.
8. **Compare table.** On the motion page above the results, with two or more finished renders: pose model, smoother, at-a-glance numbers with their grades, time taken; a row opens that render.
9. **Timeline marks.** Stretches of lost joints (from the per-frame quality letters) and of one camera disagreeing by more than 10 px (from the 2D points file), merged when close together, drawn on the quality timeline with a sentence each; click jumps and picks the joint and camera.
10. **See it working.** Walk all 13 done checks on the local test site with screenshots; the website rules' checks (keyboard, contrast, Lighthouse) for the changed pages.

## Tests (plain cases, one or more per done check)

- 1: deleting a failed, a cancelled (and, per question 8, a finished) render removes it; a running one is refused; the recordings unlock when no render is left; another user's render cannot be deleted; a recording used by a rendered motion is refused with the motion named.
- 2: every option name the pipeline can print, passed through the website's message cleaning, comes out with no "--" and with a website instruction.
- 3, 6: a render started with settings stores and passes each one (pipeline call recorded in the test); bad values refused (unknown smoother, wrong number of clap times, field of view out of range); the form opens with the last render's settings.
- 4, 5: the video check with loudness 0.5 finds a clap that 1.0 rejects (a recorded quiet clip in the test data, or a made one); typed clap times reach the pipeline and the log says they were given.
- 7: rerun copies every setting except the smoother.
- 8: reordering a motion with no renders changes the slots; with a render it is refused; the next render's video order follows the slots.
- 9: the served sound is the pipeline's chirp; the check finds the chirp in a made video with it mixed in.
- 10: only matching renders are offered; a reused render's calibration equals the source's; a mismatch is refused by the server even if sent by hand.
- 11: the table lists finished renders only, with their numbers and grades.
- 12: marks from a made quality file and points file: a lost joint over 20 frames gives one mark with the right times; a camera over 10 px gives its own mark; short gaps merge.
- 13: the full existing suites (backend, Django, website) pass; a render with empty settings calls the pipeline with the same arguments as before.

The bug-replay rule applies to the two fixes in slice 0 (deleting, log wording): each test is shown failing on main first.

## Risks, and how each would show up

- **Time.** About a day and a half of work against a 1 December deadline, with the live run-through still to do. Shows up as slice 8 or 9 not started by the evening of 30 November; then PR B ships without them and they stay in #240 and #241.
- **A reused calibration from cameras that moved** gives wrong 3D without an error. Shows up as a high triangulation error in the results; the warning and the at-a-glance grades are the guard.
- **Chirp through a laptop speaker** may be too quiet or filtered. Shows up as the check not finding it; the download lets a phone play it instead.
- **Camera disagreement per frame** may not be in the stored files at the needed detail. Shows up in slice 9; then marks start with lost joints only, and I say so before cutting.
- **Migration on the live server.** Shows up as errors on render pages after deploy without migrate; the Discord message to Dzmitry covers 0005 and says one more may follow.
- **Deleting a recording a rendered motion uses** would break that motion's 2D view and video check. Guarded by refusing it.

## Cost

About $70 (range $55 to $100): slices 0 to 5 about $30, slices 6 to 9 about $28, walking and two scans with fixes about $12. Chat 03 ran about 1.5 times its plan, so the top of the range is realistic. Gianni, 2026-11-28: "the cost is fine no matter what we pick".

## Changes during the build

- 2026-11-28, deleting: Gianni, "1a": everything a user owns can be deleted (renders not running, motions, recordings unless a rendered motion uses them, projects), each confirmed. Nothing could be deleted before.
- The sync sound's play and download sit under "Sync signal" in More settings and show when Chirp is chosen.
- Calibration reuse is offered only for renders whose cameras match (same count, video sizes and places of shared recordings) and that were made at this render's performer height; the stored calibration is renamed to this take's cameras when written.
- 2026-11-29, after the scans (four Sonnet xhigh scans, an Opus and a Fable check of each; work folder 2026-11-28-wave2-scan-a and -scan-b): Gianni, "1 yes 2 a": fix plan approved, and one pull request for the whole wave instead of two. Fixes: per-camera boxes follow their camera and a start for an older camera order is refused; render numbers are never reused (Motion.last_version_number, in migration 0006); a reused calibration is not carried into the next form; timeline marks merge joints lost together, mark filled-in joints, and on a two-camera take say the two cameras disagreed without naming one (the pipeline cannot tell which is off); plus the smaller fixes in the fix plan.
