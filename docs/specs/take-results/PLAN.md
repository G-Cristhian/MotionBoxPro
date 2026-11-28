# PLAN: per-frame quality file and whole-take table (follow-up to the take results view)

Branch `ai/take-preview-quality-file`, local, started from arm O's head 46c22f4 (`ai/take-preview-build-opus`). The plan that built the take results view is in git history: `git show 46c22f4:PLAN.md`, including its "Changes during the build". Size: Medium (notebook `tools/build-workflow.md`: stages 1, 3, 4, 5, 6, 7). Approved by Gianni with "Plan go", 10 November 2026.

## 0. Why

Gianni chose to keep the database field on hold indefinitely ("Keep the database field on hold indefinitely", 10 November 2026). Without stored per-frame data, the limb colours and the per-joint panel (done checks 4 and 7) never reach a real take. Gianni then chose "2 B": store the per-frame quality as a file beside each version's outputs, with no schema change. He also chose "1 A": keep arm O and add arm F's whole-take table. SPEC.md "Decided" and done checks 13 to 16 record both.

## 1. Architecture

### 1.1 Where the file lives
- Django's default file storage, the one recording videos already use (`settings.py:136-137`, `MEDIA_ROOT`; `recordings/models.py:78`).
- Path: `motionversion/<version uuid>/out3d.quality.json.gz`, following the repo's own pattern (`utils/files.py`: `<model name>/<uuid>/<file name>`). The path is worked out from the version's uuid, so no model field is needed.
- Content: arm O's quality file, format 2, trimmed to the skeleton's source joints (`quality.trim_joints(data, quality.SKELETON_SOURCE_JOINTS)`), then gzip-compressed. Measured on the 72 s planted take: 0.57 MB trimmed, 0.17 MB compressed (comparison report, 10 November 2026).
- One small helper module (for example `apps/motions/quality_files.py`) owns the path and the save, open, exists and delete calls, so storage can change later in one place.

### 1.2 Writing it
- `rendering._keep_outputs` (`apps/motions/rendering.py:79`) runs while the pipeline's temporary folder still exists (`rendering.py:45-47`). After the existing fields are read, it reads `out3d.quality.json` if present, trims it, compresses it and saves it.
- A missing, unreadable or unsaveable quality file never fails the render. The version still saves, and the reason goes into `metrics` as `quality.stored: false` with a reason, the way the pipeline's `quality.skipped` already does.
- Re-rendering a version overwrites its file.
- Manual edits: a manual edit has its own frames but no measurement of its own, so it gets no quality file. Its page shows the neutral skeleton with a message. (Default; see section 7.)

### 1.3 Whole-take summary (arm F's idea)
- The pipeline writes a whole-take summary into `out3d.metrics.json` under `quality.summary`, which Django already keeps in `MotionVersion.metrics`. Per skeleton joint: mean error, and the share of frames in each state (good, so-so, bad including thrown-out joints, filled in, untracked). Per camera: mean joint error and the share of views left out.
- Port the logic from arm F `backend/mocap_pipeline/quality.py:172-213` (`_shares`, `summary`), adapted to arm O's format-2 state letters (`g`, `s`, `b`, `r`, `f`, `u`). Arm O counts `r` (thrown out because the cameras disagreed) as bad (round 2, finding 2.1); keep that rule.
- Write the summary into metrics, not into a new field, so it needs no migration.

### 1.4 Serving it
- New view `MotionVersionQualityView`: `GET /api/v1/motions/<uuid>/versions/<n>/quality/`, owner only like `results/` (`OneMotionMixin`). 404 when there is no file. Otherwise it answers the stored bytes with `Content-Encoding: gzip` and `Content-Type: application/json`, so the browser unpacks it.
- `results/` (`views.py`, `MotionVersionResultsView`): `has_quality` becomes true when the file exists, replacing the fixed `False`. It also returns `quality_summary` from metrics (null when missing) and `quality_reason` when there is no file (rendered before this change, manual edit, or not stored, with the stored reason).

### 1.5 Deleting it
- A `post_delete` signal on `MotionVersion` removes the file. Django sends it for each version, including versions removed when their motion is deleted. Connect it in the app's `ready()`.
- A delete that fails on the storage side is logged and never blocks the database delete.

### 1.6 The page
- `TakeResultsPage.tsx:241-270`: when `results.has_quality` is true, fetch `quality/` through the existing Django helper (`lib/django.ts`, `DjangoError`) and check it with the existing `checkQualityFile` (frame count must match the skeleton, risk R9 of the earlier plan). Otherwise use the development sample setting `VITE_QUALITY_SAMPLE_URL` when set, and otherwise show `quality_reason`.
- `source` in the quality state gains `'server'` alongside `'sample'`, so "From a sample file (development only)" shows only for the sample.
- Add `getVersionQuality` to `lib/motions.ts` next to `getVersionResults`.
- To keep `TakeResultsPage.tsx` (593 lines) from growing, the quality loading moves into a small hook (for example `useVersionQuality.ts`) with its own unit test of the choice between server, sample and missing. This is the only refactor in scope, and it is limited to the code this plan touches.

### 1.7 The whole-take table
- New component `JointSummary.tsx`, ported from arm F (`frontend/src/features/results/JointSummary.tsx` and `panel.ts` `jointSummaryRows`). One row per skeleton joint, with the shares of good, so-so, bad and filled in, then "Largest error" and "Longest gap" as buttons that jump the view and the panel to that joint and frame, using arm O's existing jump (the panel's click handler).
- With per-frame data, the table is computed in the browser from the quality table the page already builds. Without it, the table comes from `quality_summary`, and it then has no jump links, because the frames are unknown.
- Shares under 0.5% show as "<1%", never "0%" (arm F round 2, finding R2-F1).
- Placed under the panel; full width at phone sizes; horizontal scroll inside its own box.

## 2. Change list

Backend:
- `backend/mocap_pipeline/quality.py`: `summary(data)` on the format-2 dict.
- `backend/mocap_pipeline/run_pipeline.py` (near line 703): record `quality.summary` in metrics when the file is written.
- `backend/motionboxpro/apps/motions/quality_files.py` (new): path, save (trim plus gzip), exists, open, delete.
- `backend/motionboxpro/apps/motions/rendering.py`: `_keep_outputs` stores the file, guarded.
- `backend/motionboxpro/apps/motions/views.py`: `has_quality`, `quality_summary`, `quality_reason` in `results/`; new `MotionVersionQualityView`.
- `backend/motionboxpro/apps/motions/urls.py`: the `quality/` route.
- `backend/motionboxpro/apps/motions/signals.py` (new) plus `apps.py` `ready()`: delete on `post_delete`.
- Tests: `backend/tests/test_quality.py` (summary), `backend/motionboxpro/apps/motions/tests.py` (store, serve, permissions, missing, delete).

Website:
- `frontend/src/lib/motions.ts`: `getVersionQuality`; the `results/` type gains `quality_summary` and `quality_reason`.
- `frontend/src/features/results/useVersionQuality.ts` (new) and `TakeResultsPage.tsx`.
- `frontend/src/features/results/JointSummary.tsx` (new), a summary-rows function in `panel.ts` or a new `summary.ts`, and `results.css`.
- Tests: `frontend/test/summary.test.ts` (rows, rounding, jump targets), `frontend/test/useVersionQuality.test.ts` or a pure chooser function's test.

Docs: `docs/procedures/processing-a-take.md` gets one line saying where the quality file is kept.

No new dependency, no migration, no settings change.

## 3. Test list (plain English)

One or more per done check:
- 13: a version saved by `_keep_outputs` from a synthetic pipeline run has a quality file; `results/` says `has_quality: true`; `quality/` answers the trimmed data, gzip-encoded, with the skeleton's frame count. Walked live in stage 5 with no development setting.
- 14: the summary rows match counts made by hand on a small fixed quality file; "<1%" for a tiny share; the "largest error" target is the frame with the largest error; the "longest gap" target is the start of the longest run of filled-in or untracked frames.
- 15: a version without a file answers `has_quality: false` with a reason; `quality/` answers 404; the page shows the neutral skeleton and the reason. A version with a summary but no file shows the table without jump links.
- 16: deleting a version removes its file; deleting a motion removes all its versions' files; a storage error on delete does not stop the delete.
- Privacy: another user's `quality/` answers 404, like `results/`.
- Failure: a missing or corrupt `out3d.quality.json` in the render folder still saves the version, with `quality.stored: false` and a reason.

What must keep working: every existing backend, Django and website test (arm O at 46c22f4: backend 213 passed, 7 skipped, 1 known flake in `test_resume.py`; Django 11; website 75; typecheck clean), and the development sample path.

## 4. Slice order

1. Backend: summary in the pipeline, the storage helper, `_keep_outputs`, `results/` fields, `quality/` view, delete signal, with their tests.
2. Website: `getVersionQuality`, the loading hook, the server source in the page, the whole-take table, with their tests.
3. Stage 5: seed a version through the real `_keep_outputs` from the planted 72 s take (`/var/tmp/take-preview/compare/take-o/`, or regenerate with the script named in the handoff), then walk done checks 4, 7, 10, 13, 14, 15 and 16 with screenshots.
4. Stage 6: one Sonnet scan at xhigh of the whole feature at the branch head, then one Opus and one Fable checker at high on the same report (notebook, "Two checkers, one of them Fable"). Fix findings in scope; bring the rest to Gianni.

## 5. Risks

- **Production disk.** If the deployed server's disk is wiped on redeploy, quality files are lost. Recording videos sit in the same storage, so this is no worse than today [INFERRED; the deployment was not checked]. How it would show up: real versions say "quality not stored" after a redeploy.
- **Manual edits.** If Gianni wants colours on manual edits, the parent's file could be reused when the frame count matches; not built by default.
- **Large takes.** About 1.4 MB compressed for 10 minutes [INFERRED from the 72 s measurement]. How it would show up: a slow "loading quality" on phones.
- **Two definitions of a share.** Browser-computed rows and the pipeline's summary could disagree. Guard: one test feeds the same small file to both and compares.
- **The development sample hides a server bug.** If `VITE_QUALITY_SAMPLE_URL` is set while walking, the page could show the sample instead of the server file. Guard: walk with it unset, and the page labels the source.

## 6. Cost estimate

- Build, slices 1 and 2: $14 to $20 (arm O's six slices cost $34.94).
- Stage 5 walk: about $2.
- Stage 6: Sonnet scan about $2.50, Opus check about $1.20, Fable check about $3.00.
- Total about $25 (range $18 to $35). Report at each $25 mark.

## 7. Defaults taken (Gianni can change any)

- Compressed on disk (`.json.gz`).
- The development sample setting stays as a development aid.
- Arm O's rule stays: a thrown-out joint is drawn as bad, with its number.
- Manual edits get no quality file and show the neutral skeleton with a message.
- Arm O's other open items (its handoff, section 4) are unchanged.

## Not covered

- Not checked: how the production server stores media files, or whether its disk persists.
- Arm F's other strengths, not in this plan: exact rebuild on resume, atomic writes, the website tests in CI, the planted-problem sample page, the legend generated from the drawing tables. One line each to Gianni if wanted.

## Changes during the build

- 10 November 2026, slice 1: the summary also counts an "unknown" share (a skeleton joint whose sources are not in the file, or an unknown letter), so every joint's shares add up to 1, and the summary carries `format: 1`. The render's notes are `metrics.quality.stored` and `metrics.quality.stored_reason` (the plan said "`quality.stored: false` with a reason"). A quality file whose frame count differs from the skeleton's is not stored (a reason is recorded), the same check the page makes.
- 10 November 2026, slice 2: the quality choice lives in a pure function, `qualitySource.ts`, with its own test, and the hook (`useVersionQuality.ts`) only fetches what it picks; the plan allowed either. The hook adds "Try again" when the server's file fails to load. The table's summary-rows code is a new `summary.ts`, as the plan allowed. `.env.example` now describes the sample setting as a fallback.
- 10 November 2026, stage 5: a table jump moved the player and picked the joint, but the panel's cursor and read-out stayed where they were. Plan 1.7 asks for the jump to reach "the view and the panel", so `QualityPanel` gained a `goTo` prop that moves its cursor. The gap wording now says "filled in", "not tracked", or "filled in or not tracked" by what the run holds, and the jump links may wrap so the table fits a desktop panel without scrolling.
- 10 November 2026, stage 5 set-up: stopping arm O's Vite on 5173 was refused by the session's permission check, so this branch's Vite ran on 5175 with a local proxy config (`frontend/.vite.o2.local.mjs`, not committed) that sends `/api` to Django on 8002. No settings change.
- 10 November 2026, stage 5: the planted 72 s take was run again through this branch's pipeline (`checks/arm-o2/take-o2/`, 8 s), so its metrics carry the real summary.
- 10 November 2026, stage 6, check round 1 (Sonnet scan, Opus and Fable checks; report in `checks/arm-o2/round-1/`): fixed in one commit. Saving removes any earlier file first, and `results/` and `quality/` never show a file for a render that recorded "not stored" (finding 1, Medium). Reasons on the page are plain words and the errors go to the log (finding 3). A failed `results/` no longer says "the server did not answer" (finding 2); an ended login or a vanished file gets its own words and no useless "Try again" (Fable's note). Jump buttons' names start with their visible text and the duplicate region name is gone (finding 5). After a jump, a line by the table says where it went, with "Go to the player" (finding 6). A table pick is tied to its take (Fable's flag A). A file is removed only once its delete commits. The second-save test now checks the new content (finding 7).
- 10 November 2026, finding 4 (deleting a motion loads every version's row because of the delete signal): Gianni: "That sounds like another issue that needs to be opened, not having a delete endpoint. We can't fix that right now." Kept as it is and noted in `signals.py`; the issue text is drafted for him. Not covered: no test of the `useVersionQuality` hook, since the website has no React test library and adding one needs his go-ahead.
