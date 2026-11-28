# PLAN: desktop tester features on the website, first wave

Branch `ai/desktop-port`, made 2026-11-28 from `ai/take-preview-quality-file` (acb9644, the 10 November results view with its per-frame quality file). Spec: `SPEC.md` beside this file. Size: Large. Written for Gianni's approval; nothing is built until he says go. File and line references are to `origin/main` ff46411 unless they name the branch.

## 0. What exists already (checked 2026-11-28)

- **The results view** on the branch: a page per version at its own address (`frontend/src/features/results/`, about 3,900 lines with tests), the per-frame quality file kept beside each version (`apps/motions/quality_files.py`), the `results/` and `quality/` API routes, the whole-take table. Built and checked 10 November, never reviewed by the team or pushed as a PR.
- **Merging main into it:** a trial merge on 2026-11-28 stopped on 7 files with 10 conflict blocks (`mocap_pipeline/io.py`, `apps/motions/tests.py`, `urls.py`, `views.py`, `frontend/.env.example`, `lib/django.ts`, `lib/motions.ts`), all in files both sides added to. Small.
- **Website renders** run in their own process (`rendering.py:170-202`, `start_render`), with a heartbeat thread (`rendering.py:315`, `_beat`) and a watcher thread in the web server. The pipeline's printed output is collected in memory and saved as `MotionVersion.log` only when the run ends (`rendering.py:414-431`, `:331`). The motion page already polls a running render (`MotionPage.tsx:39-44`) and shows a log tail for failures (`MotionPage.tsx:188`).
- **Stages:** `MotionVersion.stage` exists (`models.py:88-92`, `:143`) but nothing sets it during a website render.
- **Per-camera progress:** the pipeline prints `progress: detect <video> <frame>/<total>` when `MOCAP_PROGRESS` is set (`stage1_keypoints/detect.py:47-83`); the desktop tester sets it and turns those lines into per-camera bars (`desktop/src/shared/progress.ts`).
- **Cancel:** none on the website. The desktop stops its child process group (`desktop/src/main/pipeline.ts:127-132`).
- **The video check:** `mocap_pipeline/check_videos.py` (`check()`, line 103) does everything the spec asks, but prints text instead of returning results.
- **At a glance:** pure code in `desktop/src/shared/metrics.ts:95-110`, with its thresholds (calibration and triangulation 3/10 px, bone spread 10/20 mm, missing 5/15 %, upright frames 30/10), reading the metrics Django already keeps.
- **2D points:** the pose model's points and confidences exist during a render, but the website keeps none of them (`MotionRecording.keypoints_npz` exists, `models.py:191`, and is never written). Each camera's clap time is in the metrics (`run_pipeline.py:855`), and the common timeline is in `out3d.json`.
- **Videos** are served with byte ranges, so the browser can seek (`recordings/views.py:32-113`). They are not converted: an iPhone HEVC video plays in Safari, and in Chrome only where the computer can decode HEVC.

## 1. Architecture

### 1.1 Progress, live log and cancel (done checks 3 to 6)
- The render process sets `MOCAP_PROGRESS=1` and, instead of collecting output only in memory, writes it through a small line reader that (a) keeps the whole log as now, (b) turns stage and `progress: detect` lines into a progress record, using the same rules as the desktop's `progress.ts`, ported to Python with the same test cases.
- The heartbeat thread (`_beat`, already beating every few seconds) also saves the progress record, the stage and the log so far, so the page can show them while the render runs. Log text is passed through the existing `remove_paths` before it is saved, so folder names never reach the page.
- **Cancel:** a new `POST .../versions/<n>/cancel/`. A waiting render is marked cancelled at once and gives its place in line back. A running one is marked "cancel requested"; the render process's heartbeat sees it within one beat and stops itself and any child processes (detection workers), and the version is saved as cancelled with its log. This works whichever web-server worker received the cancel, because the request goes through the database, not a process handle only one worker holds.
- **Storage (question 1):** recommended, one small migration adding a "Cancelled" status, a progress field and a cancel-requested time to `MotionVersion`, the same kind of change as migration 0004 (`waiting_for_slot`). The other way is files beside the version, like the quality file, with no migration. The quality file's "no new database field" decision ("2 B") was about per-frame data; this is a few bytes of state that changes every few seconds, which a database holds better than files.

### 1.2 The video check (done checks 1 and 2)
- `check_videos.py` gains a function that returns the results as data (per video: size, frame rate, length, lens data, clap time or the reason it was not found, warnings; across cameras: warnings and the cross-check; overall verdict). The existing `check()` prints from it, so the command-line tool keeps working.
- New `POST /api/v1/motions/<uuid>/check/`, owner only, runs it on the motion's recordings in camera order and answers the result. It reads audio and metadata only, no pose model, so it takes seconds. One check at a time per motion.
- Plain words for each failure, with what to do next (for example "No clap found in the first 10 s of IMG_3511. Clap once, loudly, in view of every phone, near the start, and record again."), in the style of the website's existing failure messages (`rendering.py:487-560`).
- On the page: a "Check videos" button in the Recordings section, results in a panel under it.

### 1.3 Results inside the motion page (done checks 7 to 12, 14 to 17)
- The motion page's plain viewer is replaced, for a finished version, by the results view's parts: the 3D scene (`ResultsScene.tsx`), the transport, the legend, the camera list. The version page at its own address stays as a deep link (it costs nothing to keep and the 10 November tests cover it), but nothing on the site needs it.
- The 10 November per-joint panel (`QualityPanel.tsx`) becomes the opened state of the new timeline: a spike graph (a new small SVG component) of the worst joint's error per frame, computed from the quality file the page already loads, with 3 px and 10 px lines. "Show joints" opens the panel under it.
- The whole-take table (`JointSummary.tsx`) goes under the timeline.
- **At a glance:** `desktop/src/shared/metrics.ts`'s summary and its thresholds are copied into the website with their tests and a line saying where they came from (the two apps are separate packages; sharing one file between them would tie their builds together). Shown beside the Export panel.
- The Export panel and the rest of the motion page stay as they are.

### 1.4 Per-camera 2D view (done check 13)
- During a render, the pipeline already holds each camera's 2D points and confidences after detection. The render saves them as one compressed file per version (`motionversion/<uuid>/points2d.json.gz`, same helper and delete rule as the quality file), trimmed to the skeleton's joints and to the synced frames. Rough size: 2 cameras x 33 joints x 3 numbers x 700 frames, about 0.2 MB compressed [INFERRED, to be measured in slice 6].
- A new `GET .../versions/<n>/points2d/` serves it, owner only, like `quality/`.
- On the page: one tile per camera with its video (the existing recording video route) and a canvas drawing the points over it, kept in step with the 3D playback using that camera's clap time and the common timeline. Points coloured by confidence (three steps, with the same three colours and shapes as the 3D, and a legend); a missing point is drawn as a grey ring at its last known place, or listed as missing when it was never seen.
- A video the browser cannot play (HEVC in some Chrome set-ups) shows the points on a plain background, with a message saying so.

### 1.5 Log panel (done check 6)
- A panel fixed to the bottom of the motion page, closed until opened, for the selected version. While the render runs it fills from the live log (1.1); afterwards it shows the saved log. The existing failure log tail stays where it is.

## 2. Change list

Backend:
- `mocap_pipeline/check_videos.py`: a data-returning check; `check()` prints from it.
- `apps/motions/progress.py` (new): the line reader and progress record (port of `progress.ts`).
- `apps/motions/rendering.py`: `MOCAP_PROGRESS`, the line reader, stage and progress saved by the heartbeat, cancel handled in the render process, the 2D points file kept with the outputs.
- `apps/motions/models.py` plus migration 0005 (if question 1 is A): Cancelled status, `progress`, `cancel_requested_at`.
- `apps/motions/points_files.py` (new) or a widened `quality_files.py`: the 2D points file.
- `apps/motions/views.py`, `urls.py`, `serializers.py`: `check/`, `cancel/`, `points2d/`; progress, stage and live log in the motion detail.
- `apps/motions/signals.py`: delete the 2D points file with its version.
- Tests: `backend/tests/test_check_videos.py` (data form), `apps/motions/tests.py` (check, cancel, progress, points file, permissions, delete).

Website:
- `features/motions/MotionPage.tsx`: results in place of the plain viewer, the check panel, progress, cancel, log panel.
- New: `features/motions/VideoCheck.tsx`, `RenderProgress.tsx`, `LogPanel.tsx`; `features/results/QualityTimeline.tsx` (spike graph), `AtAGlance.tsx`, `CameraTiles.tsx` (2D view), `points2d.ts`, `glance.ts` (copied from the desktop).
- `lib/motions.ts`: `checkVideos`, `cancelVersion`, `getVersionPoints2d`, the new fields.
- Tests in `frontend/test/`: progress display, timeline spikes, at-a-glance grades, 2D sync times and point colours.

Docs: `docs/procedures/processing-a-take.md`, a line each for the check button, cancel and the files kept per version.

No new dependency. One migration if question 1 is A.

## 3. Test list (plain English, at least one per done check)

1. The check's data form gives the same verdicts as today's printed check on the repo's test videos; a two-video motion answers within 30 s on claude-dev.
2. A video with no clap gets a plain-words reason naming the video and what to do.
3. A render of the synthetic take saves stages in order and per-camera frame counts that only go up; the page shows them without a reload.
4. A camera whose video cannot be read is named in the progress with its reason.
5. Cancelling a waiting render frees its place at once; cancelling a running one leaves no render process (checked by process ID) within a few seconds; the version shows Cancelled; a new render starts.
6. The live log grows while running, matches the saved log at the end, and contains no server folder names (the existing path-removal tests plus one for the live text).
7 to 12, 14 to 17. The 10 November tests stay green after the merge; new tests for the spike graph's worst-joint values and jump frames, the at-a-glance grades at each threshold edge, and the page choosing results or a message for each version state.
13. The 2D sync maps a skeleton frame to the right video time for two cameras with different clap times; a point's colour follows its confidence; a point never found is listed as missing.
18. Deleting a version or motion removes its 2D points file as well as its quality file.

What must keep working: every backend, Django, website and desktop test on main and on the branch, the command-line `check_videos`, the version page at its own address, the Export panel.

## 4. Slices, in priority order for 1 December

Each slice ends with its tests and the repo's checks passing, and a commit.

0. Merge main into the branch; all existing tests green.
1. Results inside the motion page, with the quality timeline (spike graph opening into rows), the whole-take table and at a glance.
2. Progress and the live log panel.
3. Cancel.
4. The video check.
5. The per-camera 2D view.
6. Stage 5: render the real take (IMG_5624 and IMG_3511) on a local site, walk all 18 done checks with screenshots, phone width included.
7. Stage 6: one Sonnet scan at xhigh of the whole feature with this spec, then an Opus and a Fable check; fix what is in scope with replay tests.

If time runs short, slices 1 to 4 are the competition-critical part and could go up as one pull request with slice 5 following (question 2).

## 5. Risks, and how each would show up

- **HEVC video in Chrome.** iPhone videos may not play in Chrome on Windows or Linux. Shows up as a black tile; handled by the points-on-plain-background state, but the judge would see less.
- **Deadline.** About 3 days to 1 December, with team review and merge on top. Shows up as slices 4 and 5 unfinished; hence the priority order.
- **Migration on the server.** Dzmitry runs hosting; a migration needs `migrate` on deploy. Shows up as a server error on the motion page after deploy. The PR will say so in its first line, and Gianni or Dzmitry confirms.
- **Cancel and child processes.** Detection runs videos in parallel in child processes (`run_pipeline.py:305-319`, a process pool and a manager). Shows up as a process left running after cancel; the test checks by process ID.
- **Heartbeat writes.** Saving the log every few seconds on a long take means more database writes. Shows up as a slow page on SQLite; the saved log is capped like today's tail.
- **Stale 10 November code.** The results view was built against main of 10 November. Shows up as merge fallout in slice 0; the trial says it is small.
- **A wrong sync offset** puts the 2D points off the person in the video. Shows up in the slice 6 walk; the test in item 13 guards the arithmetic.

## 6. Cost estimate

Based on the 10 November results view (six slices $34.94, quality file follow-up about $25) and chat 02's rotations work ($18 against $22 to $27):
- Slice 0, merge: about $3.
- Slice 1, results in the page, timeline, at a glance: about $9.
- Slice 2, progress and live log: about $7.
- Slice 3, cancel: about $5.
- Slice 4, video check: about $5.
- Slice 5, 2D view: about $10.
- Slice 6, live walk: about $4.
- Slice 7, scan ($3), Opus check ($1.50), Fable check ($3), fixes (about $6): about $14.
- **Total about $57, range $45 to $75.** Report at each $15 mark. Fable is used only as a scan checker (standing go-ahead).

## 7. Questions for Gianni (in the reply, in the answer format)

1. Storage for progress and cancel: A one small migration (recommended), B files beside the version.
2. Pull requests: A one PR for slices 1 to 4 as soon as they pass, then a second for the 2D view (recommended, so the team can merge the critical part before 1 December), B one PR at the end.
3. Cost: go ahead at about $57 (range $45 to $75)?

## Answers (Gianni, 2026-11-28)

"1 yes 2 a 3 a 5 yes". In the chat the spec approval was question 1 and this plan's section 7 questions were 2, 3 and 4. So: spec approved; storage A (one small migration for progress and cancel); pull requests A (slices 1 to 4 as one pull request as soon as they pass, then a second for the 2D view); "5 yes" read as the cost go-ahead (question 4; there was no question 5; said so in the reply).

## Changes during the build

- 2026-11-28, slice 0 (merge 16af381): the branch's results and quality-file Django tests moved to `apps/motions/tests_results.py`, because main grew its own `tests.py` separately (pytest skips both names). The results code uses main's `ApiError` instead of the branch's `DjangoError`, with main's plain no-answer message. The merge found a real bug: main now keeps the metrics after the outputs (#99), which wiped the quality-file note; `render_version` now keeps the metrics first, and one main test expects that note.
- 2026-11-28, from chat "09 CS472_Mocap: triangulation weighting": the desktop tester already had a per-camera 2D view, never merged, on `origin/test/desktop-fixes` 491cdf1 (`backend/mocap_pipeline/report.py`, `desktop/src/shared/report.ts`, `desktop/src/renderer/runReport.ts`). Slice 5 reads it first and ports what fits (sync arithmetic, point colours, report data). `test/desktop-fixes` joins this feature's closeout queue, to be decided with Gianni after slice 5.
- 2026-11-28, slice 1 (fadd9a6, c0ca935, 4cd94e9): "at a glance" is worked out on the server (`views.glance`) and only the six numbers reach the page; the plan said the desktop's TypeScript summary would be copied, but the metrics file holds file names, so only the grading (`glance.ts`, thresholds copied from the desktop) is copied. The results view's body became one component, `VersionResults`, used by the motion page and the version's own page. The spike graph uses a log scale with a top that fits nineteen moments in twenty, after the live look on the real take showed a solid wall of red with a straight scale (some joint over 10 px on 564 of 669 frames).
- 2026-11-28, slices 4 to 7 for the first pull request: video check (54e6ad4); walk fixes (8ed2fbe: a failed camera stops at detection; grey notes darkened to AAA after Lighthouse found main's at 2.77:1). Scan (three Sonnet xhigh scans split server-progress / server-check / website, checked by Opus and Fable): 19 findings, all real, 4 Medium. Gianni, 2026-11-28: "1 a" (fix all). Fixed in a0c93da (server) and e6a726e (website), each with a replay test or a browser check; a late cancel is now either cancelled (saving nothing) or too late (the result stands), decided under one lock. a872353 gives main's plain viewer box a role (Lighthouse 96 to 100 on a cancelled version's page). Left as a known limit, with the existing "rerun with --resume" item: the pipeline's own log lines can name command-line options. The 2D view (slice 5) is on `ai/desktop-port-2d` for the second pull request.
- 2026-11-28, slice 5 (4455d29, 28dd85b): built from the desktop tester's unmerged 2D view (`test/desktop-fixes` 491cdf1, `backend/mocap_pipeline/report.py`), extended with each point's confidence, unsure points and each camera's clap time, rather than from scratch. The stored file is `out3d.points2d.json.gz` (0.28 MB for a three-camera, 669-frame take, measured 2026-11-28; an earlier 0.65 MB figure counted all 33 joints). Cameras are matched to recordings by video file name, because the pipeline lists them in its own order (alphabetical on the real take). Point classes: sure at 80% or more (our choice, no source), used from the pipeline's own 50% cut (`TRIANGULATION_MIN_CONFIDENCE`), too unsure below it. The headless test browser has no HEVC, so the live check used H.264 copies of the two test videos; with HEVC the page says it cannot show the video and draws the points on a plain background.
- 2026-11-28, the 2D view's scan (Sonnet xhigh, then Opus and Fable checks; 9 findings, all real, plus one both checkers raised; 5 Medium). Gianni: "1a" (fix all). The server now builds the website's file with `report.for_web`: only the skeleton's joints, every one of them listed even when no camera was ever sure of it (it showed nowhere before), confidence rounded down (49.9% read as 50% and "used"), and 13.7 MB peak memory on the real take against 45.5 MB. On the page, each video is placed at the right moment as soon as it has loaded, also when the player starts paused (reduced motion showed each video's own start); a playing video catches up by playing a little faster or slower and jumps only past 1 s, allowing for the jump's own delay, so the points stay within a frame or two of the picture (they could sit 0.15 s off, and a slow video re-seeked for ever); tiles off screen wait; a failed video says whether the login ended, the file is missing or the connection dropped; the read-out sits at the top, follows the playing frame and closes with Escape; the word list follows the moment shown while paused. PLAN 1.4's grey ring at a missing joint's last place was not built: the spec asks that missing joints be shown as missing, which the list under each tile does.

