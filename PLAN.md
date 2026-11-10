# PLAN: take results view on the website

Build plan for `SPEC.md` (same folder). Written 9 November 2026 by the Opus planning arm, from branch `ai/take-preview-plan-opus` at commit `ffa2306`. It is meant to be enough on its own: a builder who has read `SPEC.md` and this file can start slice 1.

How claims are tagged: [VERIFIED] means I read the code or ran the command in this session; [INFERRED] means I reasoned it from code I read; [STATED] means it comes from `SPEC.md` or from memory without a check this session. Paths are relative to the repo root, with line numbers as of `ffa2306`.

## 0. What I found first (it shapes everything below)

1. **On the website, a "take" is a motion version, stored in Django, not a FastAPI take.** The website's motion page renders a motion through Django (`backend/motionboxpro/apps/motions/rendering.py:23-76`), keeps every output in the `MotionVersion` row (`models.py:128-133`: `calibration`, `log`, `out3d`, `bvh`, `metrics`) and fetches the skeleton from `GET /api/v1/motions/<uuid>/versions/<n>/bvh/` (`motions/urls.py`, `views.py:91-100`) [VERIFIED]. The FastAPI client in `frontend/src/lib/api.ts` is only used by `CameraView2D.tsx`, and nothing imports `CameraView2D` [VERIFIED by grep]. So this plan builds on Django. Serving the same view for FastAPI takes is an open question (Q-A).
2. **The pipeline already computes per-camera, per-frame, per-joint reprojection error and throws it away.** `triangulate_sequence` builds `per_cam` with shape (cameras, frames x joints) on every outlier pass (`backend/mocap_pipeline/stage2_reconstruct/triangulate.py:459`) and the final per-joint error (`:473`), then records only whole-take means per joint (`:477-486`) [VERIFIED]. Keeping those arrays is the core backend change.
3. **Filled-in joints can already be told apart.** `fill_gaps` interpolates short gaps and leaves `num_views = 0` on them "so they can be told apart from measured ones" (`smooth.py`, `fill_gaps` docstring) [VERIFIED]. But the website keeps only `out3d.json`, where a filled joint looks like any other; `num_views` lives in `out3d.pose.npz`, which Django deletes with its temporary folder (`rendering.py:44-47`) [VERIFIED].
4. **Cameras and skeleton are already in one world frame.** `calibration.json` is saved after `scale_floor.make_metric` has moved every camera into metres, Y up, floor at Y = 0 (`run_pipeline.py:654-667`, `scale_floor.py:122-164`); triangulation then uses that metric rig (`run_pipeline.py:684`); the BVH is written from the same points in centimetres (`bvh_writer.py:42,124`) and the website already scales it back to metres (`frontend/src/features/viewer/motion.ts:86-118`) [VERIFIED]. Django stores `calibration.json` for every finished version (`rendering.py:83`) [VERIFIED], so **camera positions are available for versions rendered before this change too**.
5. **There is no test runner on the website** (`frontend/package.json` has no test script and no test library) and **Django is not installed in the test environment here** (`/var/tmp/fable-pilot/pydeps` has FastAPI and aniposelib but no Django) [VERIFIED]. So the maths goes into plain Python in `mocap_pipeline` (tested with pytest) and plain TypeScript modules with no React or three.js imports (testable with Node's built-in runner, see section 3).
6. Baseline: `tests/test_metrics.py` and `tests/test_api.py` pass, 34 tests [VERIFIED, run this session].

## 1. Architecture

### 1.1 The data path, end to end

```
pipeline run (Django render process)
  triangulate_sequence  -> Pose3D + per-camera error + which views were used   (new arrays)
  fill_gaps + smooth    -> final Pose3D (num_views 0 = filled)
  quality.build(...)    -> out3d.quality.json                                   (new file)
  export_bvh            -> out3d.bvh                                            (unchanged)
rendering._keep_outputs -> MotionVersion.quality (new JSON field), .calibration, .bvh (existing)

browser: /motions/:motionId/versions/:number/results
  GET .../versions/<n>/bvh/       skeleton (existing endpoint)
  GET .../versions/<n>/results/   status, cameras (position, direction, error), what is available   (new)
  GET .../versions/<n>/quality/   per-frame, per-joint, per-camera error and state                  (new)
  -> typed arrays built once -> 3D scene + panel driven by one playhead, no React render per frame
```

### 1.2 Where per-joint, per-frame reprojection error is computed and stored

**Options**
- A. In `triangulate_sequence`, from the arrays it already has: the reprojection of the triangulated (raw, unsmoothed) point into each camera. Cheap, and its whole-take mean equals the number `metrics.json` already reports (`triangulate.mean_reprojection_px_per_joint`), so the two can be checked against each other. It describes the triangulated point, not the smoothed one that is drawn.
- B. A new pass after smoothing that projects the final, smoothed points into each camera. Describes what is drawn, but smoothing pulls points off the rays, so a good joint would read worse, and filled-in frames would get numbers against detections the pipeline had rejected.
- C. Project the BVH skeleton's joints. Closest to the picture, but the BVH has fixed bone lengths and derived joints (Spine, Neck, Head) that no camera observes, so there is nothing to compare most of them against.
- D. Compute it in the browser from the 2D keypoints and calibration. Would also work for old versions, but Django never saves the 2D keypoints (`MotionRecording.keypoints_npz` exists, `models.py:171`, but `_keep_outputs` never fills it, `rendering.py:79-93`) [VERIFIED], and it moves heavy numeric work into the page.

**Pick: A.** It is the standard definition the repo already uses (`metrics.py:1-11` cites Zhang 2000 and Triggs et al. 1999 for reprojection error as the quality measure [VERIFIED that the file cites them; the papers themselves not re-read]), it costs almost nothing, and it gives the per-camera split for free. The difference between triangulated and smoothed points is a known limitation, listed under risks.

**What is stored, per frame and per MediaPipe joint** (all 33, because "keep every stage's metrics" applies; the endpoint can serve fewer):
- `error_px`: mean reprojection error over the views the triangulation kept, in pixels. This is exactly the value at `triangulate.py:473`, so its mean over frames equals the existing metric. Kept also for joints that were then dropped for being over `MAX_REPROJECTION_ERROR_PX` (15 px, `config.py:139`), so the page can say "the cameras disagreed by 23 px" instead of only "no data".
- `per_camera_px[camera]`: that camera's error for the joint, for **every** camera that detected it confidently, including a view the outlier check dropped. A dropped view is the camera that "let it down", which is the user's question in SPEC "Who uses it". A parallel `used[camera]` flag says whether the view counted.
- `state`: `measured` (two or more views kept), `filled` (no usable measurement; position interpolated by `fill_gaps`), or `untracked` (no position at all; the BVH holds the previous pose there, `run_pipeline.py:715-726`).
- The colour cut-offs travel with the data: new `config.QUALITY_GOOD_PX = 3.0` and `config.QUALITY_BAD_PX = 10.0` (SPEC "Decided", 10 November 2026). The page applies them, so changing a cut-off is one line in `config.py`.

**How it is kept**
- `Pose3D` (`schemas.py:314-320`) gets two optional fields, `view_error_px` (cameras, F, J) and `view_used` (cameras, F, J), default `None`, so every other stage and test that builds a `Pose3D` keeps working. `io.save_pose3d`/`load_pose3d` (`io.py:159-176`) save them when present and return `None` for old files.
- New module `mocap_pipeline/quality.py`: one pure function `build(raw_pose, final_pose, camera_ids, fps)` that returns the JSON-ready dict, plus `view_errors(points3d, keypoints, rig)` that recomputes per-camera errors from the raw points, the synced 2D keypoints and the calibration. The second one is the fallback for `--resume` with a `pose.npz` written before this change (`run_pipeline.py:679-681` loads it without triangulating); there the "used" flag is approximated as "confident, and under 15 px", which can differ slightly from the iterative outlier check. Documented in the docstring.
- `run_pipeline._run_stages` writes `out3d.quality.json` next to `out3d.json`, after smoothing (`run_pipeline.py:691-697`), path from `io.stage_paths` (`io.py:30-50`, new key `quality`).
- File layout (joint-major, so a panel row is one array; tenths of a pixel as integers to keep it small; `null` where there is no value):

```json
{"format": 1, "fps": 30.0, "frames": 1800,
 "thresholds_px": {"good": 3.0, "bad": 10.0},
 "joints": ["NOSE", "..."], "cameras": ["<camera_id>", "..."],
 "state":   {"LEFT_KNEE": "string of F characters: m = measured, f = filled, u = untracked"},
 "error_dpx": {"LEFT_KNEE": [37, 41, null, "..."]},
 "per_camera_dpx": {"<camera_id>": {"LEFT_KNEE": [30, 52, null, "..."]}},
 "used": {"<camera_id>": {"LEFT_KNEE": "string of F characters: 1 used, 0 dropped, - not detected"}}}
```

  Size, inferred: 33 joints x 1800 frames x (1 + cameras) numbers is about 300,000 numbers for a one-minute, four-camera take, roughly 1.2 MB of JSON. Section 1.6 trims what is sent.
- Django: new nullable `MotionVersion.quality = JSONField` (migration `0003_...`), filled in `_keep_outputs` from `out3d.quality.json` when the file exists (missing file leaves it `None` rather than failing the render, unlike the other outputs, because the skeleton is still usable).

**Takes processed before this change**
- Options: (a) show the skeleton in a neutral colour with a message, (b) colour by the whole-take mean per joint from `metrics.json` (`triangulate.mean_reprojection_px_per_joint`), (c) recompute from saved files.
- (c) is impossible for Django versions: the 2D keypoints are gone (see D above) [VERIFIED]. It would work for FastAPI take folders, which keep `out3d.keypoints.*.npz`, `out3d.sync.json`, `calibration.json` and `out3d.pose.npz` (`api.py:17-23`) [VERIFIED], via `quality.view_errors`.
- **Pick (a)**, because done check 10 asks for exactly that ("the quality data is missing (skeleton shown in a neutral colour)"). The message says the version was processed before per-moment quality was recorded and that rendering it again (on the motion page) will add it. Cameras still show, because calibration is stored. Whether to also show (b) is open question Q-C.

### 1.3 Camera positions and directions, in the skeleton's world frame

**Options**
- A. Server derives them from the stored `calibration` (Python, numpy) and sends position, viewing direction, up direction and field of view.
- B. Browser derives them from raw K, R, t sent as is.
- C. Pipeline writes them into a new file at render time.

**Pick: A.** The maths is three lines, but there is no frontend test runner and pytest is available, and the synthetic scene gives known truth to test against (`backend/tests/synthetic_scene.py:174-186`, `evaluate_synthetic.py:52-58`) [VERIFIED]. Unlike C it also works for every version already rendered, because `calibration` is already in the database.

**The maths** (OpenCV pinhole convention, world to camera `x_cam = R X + t`, camera looks along its +Z, image y down; this is how `synthetic_scene.look_at_camera` builds cameras, `synthetic_scene.py:174-186`, and how `calibrate.rig_to_group` hands them to aniposelib through `cv2.Rodrigues`, `calibrate.py:40-46`) [VERIFIED]:
- position `C = -Rᵀ t` (the same formula as `synthetic_scene.camera_centre`, `:184`)
- viewing direction `Rᵀ [0, 0, 1]`, up `-Rᵀ [0, 1, 0]`
- horizontal field of view `2 atan((width / 2) / fx)` and aspect `width / height`. Width and height come from the motion's recording in that slot (`MotionRecording.width`, `height`, exposed in `ApiMotionRecording`, `frontend/src/lib/motions.ts:12-24`) [VERIFIED]; when they are missing, fall back to `2 cx` by `2 cy`, which is right for our own intrinsics because the principal point is put at the image centre (`stage2_reconstruct/iphone_camera.py:171`) [VERIFIED]. Whether calibration's bundle adjustment moves the principal point was not checked; the recording size avoids depending on it.
- Reference: Hartley and Zisserman, 2004, *Multiple View Geometry in Computer Vision*, 2nd ed., section 6.1 (camera centre from P) [STATED from memory, not re-read this session]. OpenCV docs, "Camera Calibration and 3D Reconstruction" (calib3d module) for the axis convention [STATED from memory].
- Only use positions when `calibration.is_metric` is true (`io.py:136,154`); otherwise the scene would be in arbitrary units, and the page shows "camera positions are not in metres for this take" instead of drawing them.

**Same frame as the skeleton:** no transform is needed (finding 4). One thing to check in slice 2: that the BVH root keeps its world position rather than being re-centred. `rotations.solve_rotations` returns `root_positions (F, 3)` (`rotations.py:158-168`) and `bvh_writer` writes them as is in centimetres (`:124`) [VERIFIED], and the website's motion page already draws the skeleton where it stood; slice 2 adds a test that the BVH hip at frame 0 is within 1 cm of the midpoint of the hips in `out3d.json`.

**Poor calibration (done check 3):** `calibration.reprojection_error_px` per camera (`schemas.py:307-309`, saved by `io.save_rig`) [VERIFIED], compared against the documented "under 3 px" (`docs/procedures/processing-a-take.md:66`) [VERIFIED]. That is the same 3 px as `QUALITY_GOOD_PX`, but it is a separate constant `config.CALIB_GOOD_PX = 3.0` because the two could be tuned apart. A camera at or over it is drawn with a warning outline and icon, its label says "4.8 px, over 3 px", and the camera list marks it "Check" in text.

**Camera names:** calibration lists cameras in video order, which is camera-slot order (`rendering.py:63-65`) [VERIFIED]; the endpoint pairs camera *i* with the motion's recording in slot *i* and labels it "Camera 1 · <recording name>". Risk: recordings changed after the render (section 5).

### 1.4 Mapping the skeleton file's bones to the quality data

- The BVH's joints are the 17 rig joints in `joints.RIG_PARENTS` (`joints.py:385-403`), plus end sites, which `motion.ts` names `<parent>End` (`motion.ts:93`) [VERIFIED]. Each rig joint is computed from MediaPipe joints listed in `joints.RIG_JOINT_SOURCES` (`joints.py:362-381`) [VERIFIED].
- **Options:** (a) the pipeline writes quality per rig joint; (b) the API sends the source table and the browser combines; (c) copy the table into TypeScript.
- **Pick (b).** The results endpoint returns `rig_sources` built from `RIG_JOINT_SOURCES` (names only), so the table has one home and the stored data stays the raw 33 joints. (c) would drift; (a) bakes one combining rule into stored data.
- **Combining rule for a rig joint:** its error is the **worst** (largest) of its sources' errors that frame; its state is the worst of their states (untracked over filled over measured). For one-source joints (knees, elbows, wrists, ankles, shoulders, hips) this is just that joint. A safe-side rule: a derived point is only as trustworthy as its worst input. No published source sets this rule; it is a judgement, kept in one function (`combineSources` in `quality.ts`) so it is cheap to change.
- **Limb colour:** a bone takes the worse of its two end joints. Options were: the child joint only (forearm coloured by the wrist), the parent only, or the worse of the two. Worse-of-two is the honest one, since the segment's position depends on both ends; no published source. One function (`boneQuality`), cheap to change. End-site bones take their parent's quality.
- **Joint dots:** every rig joint gets a dot coloured by its own quality, and its side comes from the name prefix (`Left`, `Right`, otherwise centre).
- **Name trap:** `Head` is written as a BVH End Site under `Neck` (`joints.py:406-409`, `RIG_END_SITES`) [VERIFIED], so in the browser it appears as `NeckEnd` (`motion.ts:93`, and `BVH_PART_JOINTS` already maps `NeckEnd` to the head, `motion.ts:26-42`) [VERIFIED]. `quality.ts` keeps one alias table, `NeckEnd -> Head`, and the other end sites (`LeftWristEnd` and so on) take their parent's quality. A unit test covers the alias.

### 1.5 API endpoints

All under the existing Django app, owner-only through the existing `OneMotionMixin` (`views.py:39-52`) [VERIFIED]:

| Endpoint | Status | Returns |
|---|---|---|
| `GET /api/v1/motions/<uuid>/versions/<n>/bvh/` | existing, unchanged | BVH text |
| `GET /api/v1/motions/<uuid>/versions/<n>/results/` | new | `{number, status, stage, error, fps, frame_count, duration_s, has_quality, cameras: [{index, camera_id, label, position, forward, up, hfov_deg, aspect, calibration_error_px, calibration_ok}] or null, cameras_problem: null or a message, thresholds_px, calibration_good_px, rig_sources}`. Always 200 for an existing version, whatever its status, so the page can show "still processing" or "failed" from one call. 404 for an unknown version or someone else's motion. |
| `GET /api/v1/motions/<uuid>/versions/<n>/quality/` | new | the stored quality JSON, limited by default to the 14 MediaPipe joints the rig uses (shoulders, elbows, wrists, hips, knees, ankles, ears); `?joints=all` for all 33. 404 with a clear message when the version has none. |

The geometry and trimming live in `mocap_pipeline/quality.py` and a new `mocap_pipeline/view_cameras.py` (plain numpy, pytest-tested); the Django views only fetch the row and call them.

Not changed: FastAPI (`backend/api.py`). The pipeline will write `out3d.quality.json` into FastAPI take folders too, without any endpoint serving it yet (Q-A).

### 1.6 Website route, components and state

**Route.** `motions/:motionId/versions/:number/results`, inside the logged-in shell in `frontend/src/app/routes.tsx:35-51`. This follows SPEC Q4's default ("its own address per take"). It is linked from the motion page next to the version picker (an "Open results" link, shown when the chosen version is done), which is where finished versions are listed today (`VersionPicker.tsx`, `MotionPage.tsx:250`) [VERIFIED]. Adding the link does not touch the motion page's viewer, which SPEC lists as out of scope.

**New code, all under `frontend/src/features/results/`:**
- `TakeResultsPage.tsx`: reads the route, loads results, BVH and quality in that order (the skeleton shows before quality arrives), owns page state, lays out the regions, shows every problem state.
- `ResultsScene.tsx`: the 3D view. It reuses `motion.ts` (`motionFromBvh`, `samplePositions`, `motionBounds`) and the same `Canvas`, `Grid` and `OrbitControls` setup as `MotionViewport.tsx:163-181`, but it is a new component, so the motion page's viewer is not touched (SPEC out of scope 3). To "match the desktop preview" (SPEC "Decided") it uses the desktop's look: dark background `#0e1116`, a 6 m floor grid in 0.5 m cells, a small axes marker at the origin, and the same starting viewpoint (`desktop/src/renderer/viewer.ts:31-42`) [VERIFIED], framed so the skeleton and every camera are in view. Contains `SkeletonQuality` (bones and dots coloured per frame) and `CameraMarkers` (a small view pyramid per camera, drawn with lines, and a DOM label through drei's `Html`).
- `Transport.tsx`: play/pause button, previous and next frame buttons, a native `<input type="range">` time bar, the current time and frame as text. Same controls as the desktop preview, whose page has a Play/Pause button driving `BvhViewer.play`/`pause` and a clock set through `setTime` (`desktop/src/renderer/main.ts:28,446-460`, `viewer.ts:83-99`) [VERIFIED], plus the frame-step buttons check 9 needs.
- `ViewButtons.tsx`: rotate left, rotate right, zoom in, zoom out, reset view. Needed because dragging must have a single-pointer alternative (WCAG 2.2 success criterion 2.5.7, Dragging Movements) and for keyboard users.
- `QualityLegend.tsx`: each colour, its pattern, its name and its numbers ("Good: under 3 px", "So-so: 3 to 10 px", "Bad: over 10 px", "Filled in: no camera saw it, the pipeline interpolated", "Not tracked: no position, the skeleton holds its last pose", "Quality unknown"), plus the left/right marker key and the camera key.
- `QualityPanel.tsx`: rows are joints, columns are frames. Drawn on a `<canvas>` once per data or filter change (one cell per frame, scaled up without smoothing), so playback never redraws it. The current-moment line is a separate absolutely positioned element moved with a CSS transform. A camera picker above it ("All cameras" or one camera) switches between the kept-views mean and that one camera's error. Row labels are text and say "Left knee", "Right knee", so side is never colour-only.
- `CameraList.tsx`: a plain list of cameras with name, calibration error in px, and "OK" or "Check", for screen readers and small screens.
- `quality.ts` (no React, no three.js): parse the quality JSON into typed arrays, `classify(errorPx, state, thresholds)`, `combineSources`, `boneQuality`, `frameAt(time, fps, frames)`, and a per-frame table `Uint8Array` of class per rig joint and per bone, built once.
- `appearance.ts` (no React, no three.js): the single home for colours, patterns and the left/right marker style (Q2). See below.
- `playhead.ts`: a tiny store (`get`, `set`, `subscribe`) for the current time. The 3D frame loop writes it every frame; the panel line and the transport subscribe and update the DOM directly; React state is updated about 10 times a second for the text, the way `MotionViewport.tsx:301-311` already does.
- `lib/motions.ts` gets `getVersionResults` and `getVersionQuality`; `loadVersionBvh` already exists.

**Page state:** `results` (load state, or the response), `motion` (parsed BVH), `quality` (parsed tables, or `null` with a reason), `selection` (joint and frame chosen in the panel), `cameraFilter`, `playing`. The playhead is not React state.

**Q2: left and right alongside quality colours, kept cheap to change.** `appearance.ts` exports one `SIDE_STYLE` object: `{left: 'filled', right: 'ring', centre: 'square'}` for option B. The scene, the panel's row labels and the legend all read from it, and nothing else knows about shapes. Switching to another option means editing that object (and, for a style not yet supported, adding one draw case in `SkeletonQuality`). Dots are flat discs or rings that always face the viewer (drei `Billboard`), with a dark outline so they read on any colour.

**Colour (done checks 4, 6, 8).** Options: a traffic-light set (green, amber, red: familiar, but red and green collapse under the most common colour blindness); the Okabe and Ito set (designed to stay distinct under colour blindness); a single-hue sequential ramp light to dark (order is carried by lightness, which survives colour blindness and greyscale). **Pick: an ordered set where lightness falls with quality and hues come from Okabe and Ito**: good = bluish green, so-so = yellow-orange, bad = vermilion. "Filled in" is a light grey with a diagonal stripe pattern in the panel and a dashed, half-transparent bone in 3D; "not tracked" is an empty cell with only an outline in the panel and a dotted outline bone in 3D; "quality unknown" (no data for the take) is a plain mid grey with no pattern. So every state differs by pattern or lightness, not only hue. Sources: Okabe and Ito, 2008, "Color Universal Design (CUD): how to make figures and presentations that are friendly to colorblind people", J*Fly web page [STATED from memory]; Harrower and Brewer, 2003, "ColorBrewer.org: an online tool for selecting colour schemes for maps", The Cartographic Journal 40(1) [STATED from memory]; Crameri, Shephard and Heron, 2020, "The misuse of colour in science communication", Nature Communications 11 [STATED from memory]. None re-read this session; the builder should check the exact hex values against a simulator anyway (done check 8). Contrast: every colour must reach 3:1 against the dark viewport (`--viewport: #0a0a0c`, `tokens.css:32`) and the panel background (WCAG 2.2 criterion 1.4.11, Non-text Contrast); the builder verifies with a contrast checker.

### 1.7 Keyboard and shortcuts

The notebook's conventions table has no row for play, pause or step (`/mnt/code/notebook/tools/shortcut-conventions.md`, "Common actions") [VERIFIED], and rule 7 says not to invent one but to pick from the safe ranges and ask. So the default is **no page-wide shortcuts at all**; every key works only while its control has focus, which WCAG 2.2 criterion 2.1.4 allows for single keys (rule 6 of the conventions file):
- Buttons and the time bar are native elements: Tab reaches them, Enter or Space activates, and the native range input already steps with the arrow keys, Page Up and Page Down, Home and End. The time bar's step is one frame; its `aria-valuetext` reads "12.4 s, frame 372 of 1800".
- The 3D view region is focusable; while it has focus, the arrow keys rotate the view and Plus and Minus zoom (no modifier, so no clash with browser zoom, which is Ctrl+Plus).
- The panel is one focusable element with a visible keyboard cursor: Up and Down change joint, Left and Right move one frame, Page Up and Page Down move one second, Home and End go to the start and end, Enter jumps the 3D view to that joint and moment. The cell under the cursor is read out in text next to the panel and through an `aria-live="polite"` region ("Left knee, 12.4 s: 7.2 px, so-so, 3 of 4 cameras"). One focusable element instead of 30,000 cells keeps the page fast; the ARIA grid pattern does not fit a canvas, so the panel is a `role="group"` with `aria-roledescription="quality chart"` and the live readout as its value. Source for the focus-scoped keys: W3C WAI-ARIA Authoring Practices, "Developing a Keyboard Interface" (S6 in the conventions file) [STATED via that file].
- Page-wide shortcuts (for example Space or K to play anywhere) are open question Q-E; if Gianni wants them, they need an on/off setting (criterion 2.1.4).

### 1.8 Problem states (done check 10)

| Situation | How it is detected | What is shown |
|---|---|---|
| Still processing | `results.status` is `queued` or `running` | "This take is still processing (stage: triangulating)." The page polls `results/` every 3 seconds and loads the view when it is done. |
| Failed | `status == failed` | "Processing failed: <error>." with a link back to the motion page. |
| Server unreachable | `fetch` throws (as `django.ts:56-61`) | "Can't reach the server at <url>. Is Django running?" and a Try again button. |
| Not found | 404 | "This take was not found, or it is not yours." |
| Camera data missing | `cameras` is null, or calibration not in metres | Skeleton shown; a notice in the scene corner: "Camera positions are not available for this take." |
| Quality data missing | `has_quality` false, or `quality/` fails | Skeleton in the neutral colour; notice "Quality was not recorded for this take (it was processed before this view existed). Render it again on the motion page to see it."; the panel shows the same message instead of an empty grid. |
| No WebGL | same check as `MotionViewport.tsx:49-56` | The existing message; legend, panel and camera list still work. |
| 3D crash | an error boundary like `MotionViewport.tsx:59-70` | "The 3D view stopped: <message>"; the rest of the page stays. |

Messages use `role="status"` for waiting states and `role="alert"` for failures (WCAG 2.2 criterion 4.1.3, Status Messages).

### 1.9 Phone width (done check 11)

At or below 720 CSS px the regions stack: scene (16:10, at least 260 px tall), transport, legend (collapsed into a "What the colours mean" disclosure), panel, camera list. The panel scrolls sideways with the joint labels kept in a sticky first column; tapping a cell jumps, like a click. All targets at least 24 by 24 CSS px (criterion 2.5.8). Reflow down to 320 CSS px wide without two-way scrolling except inside the panel (criterion 1.4.10 allows two-dimensional scrolling for content like charts). Orbit and pinch zoom are OrbitControls' touch defaults.

### 1.10 Smooth playback on long takes (done check 12)

- **Options:** (a) the existing approach, positions for every frame computed once into a `Float32Array` (`motion.ts:104-118`) and sampled each animation frame; (b) three's `AnimationMixer` and `SkeletonHelper` live, as the desktop does (`viewer.ts:76-85`); (c) a web worker.
- **Pick (a)**, plus the same idea for quality: every class per rig joint and per bone is precomputed into one `Uint8Array` (frames x items), so each animation frame does about 40 position updates and 40 colour lookups, and no React rendering. A one-minute take at 30 fps (`config.TARGET_FPS = 30.0`, `config.py:44` [VERIFIED]) is 1,800 frames x about 20 joints: about 0.4 MB of positions, built once. A worker is not needed at that size.
- Materials: one material per state, shared, swapped by reference per mesh each frame (no material creation in the loop, no `needsUpdate`).
- The panel is drawn once to a canvas; only the line moves (CSS transform, no layout).
- `onTimeChange` style updates to React at about 10 Hz only, for the text readouts.
- Payload: the quality endpoint sends 14 joints by default (section 1.5), about 0.5 MB for a one-minute, four-camera take [INFERRED from the layout]; Django has no compression middleware (`settings.py:53-62`) [VERIFIED], so this matters on phones (risk R5).
- Skeleton and dots follow `prefers-reduced-motion`: the take does not start playing by itself when it is set.

## 2. Change list

Backend, pipeline:
- `backend/mocap_pipeline/config.py`: add `QUALITY_GOOD_PX = 3.0`, `QUALITY_BAD_PX = 10.0`, `CALIB_GOOD_PX = 3.0`, each with its source.
- `backend/mocap_pipeline/schemas.py`: optional `view_error_px` and `view_used` on `Pose3D`.
- `backend/mocap_pipeline/stage2_reconstruct/triangulate.py`: keep a reference to the confident 2D points before the outlier loop (the loop copies `p2ds` before blanking a view, `:468`, so the original stays intact); after the loop, compute each camera's error against that original for every confident view, before failed joints are blanked at `:475`; the used-view mask is `~isnan(p2ds)` after the loop. Return both on the `Pose3D`. No change to the 3D points or to the existing metrics.
- `backend/mocap_pipeline/io.py`: save and load the two new arrays in `pose.npz`; `stage_paths` gets `quality`; `save_quality` writes the JSON.
- `backend/mocap_pipeline/quality.py` (new): `build`, `view_errors`, `trim_joints`.
- `backend/mocap_pipeline/view_cameras.py` (new): `cameras_for_view(calibration_dict)` returning position, forward, up, field of view, error and ok flag.
- `backend/mocap_pipeline/run_pipeline.py`: build and save the quality file after smoothing; on resume with old arrays, call `view_errors`.
- `backend/mocap_pipeline/README.md`: list the new output file.

Backend, Django:
- `backend/motionboxpro/apps/motions/models.py`: `MotionVersion.quality = JSONField(null=True, blank=True)`.
- `backend/motionboxpro/apps/motions/migrations/0003_motionversion_quality.py` (new).
- `backend/motionboxpro/apps/motions/rendering.py`: `_keep_outputs` reads `out3d.quality.json` when present.
- `backend/motionboxpro/apps/motions/views.py`: `MotionVersionResultsView`, `MotionVersionQualityView`.
- `backend/motionboxpro/apps/motions/urls.py`: the two routes.
- `backend/motionboxpro/apps/motions/tests.py`: endpoint tests (Django test runner).

Backend tests:
- `backend/tests/test_quality.py` (new): pipeline-side quality tests.
- `backend/tests/test_view_cameras.py` (new): camera geometry tests.
- `backend/tests/test_synthetic_pipeline.py`: add camera-position and quality checks against truth.
- `backend/tests/test_io.py`: round trip of the new `pose.npz` arrays, and old files still load.
- `backend/tests/test_resume.py`: resume writes the quality file.

Website:
- `frontend/src/app/routes.tsx`: the new route.
- `frontend/src/features/motions/MotionPage.tsx`: an "Open results" link for a finished version (link only).
- `frontend/src/lib/motions.ts`: types and the two fetch functions.
- `frontend/src/features/results/TakeResultsPage.tsx`, `ResultsScene.tsx`, `Transport.tsx`, `ViewButtons.tsx`, `QualityLegend.tsx`, `QualityPanel.tsx`, `CameraList.tsx`, `quality.ts`, `appearance.ts`, `playhead.ts`, `results.css` (all new).
- `frontend/test/quality.test.mjs` and `frontend/tsconfig.test.json` (new), and a `test` script in `frontend/package.json` (`tsc -p tsconfig.test.json && node --test test/`), copying the desktop's pattern (`desktop/package.json` "test") with no new dependency. See Q-F.

Docs:
- `docs/procedures/processing-a-take.md`: what the colours and states mean, and the new file.
- `docs/DESIGN.md` or `docs/decisions/DECISIONS.md`: left to the repo's design-interrogator agent after merge, as the repo already does.

Not changed: `desktop/` (it reads `out3d.json`, `out3d.bvh` and `metrics.json` only; an extra file does not affect it), `frontend/src/features/viewer/*`, `backend/api.py`.

## 3. Test list

Automated (backend, pytest in `backend/tests`):
- [4] `test_quality.py`: on a small hand-built case (two cameras, three frames, one joint seen, then not seen, then filled), `build` marks the states `m`, `u`, `f` in the right frames.
- [4] The mean of `error_px` over measured frames equals `metrics.json`'s `triangulate.mean_reprojection_px_per_joint` for every joint, on the synthetic scene (within 0.1 px).
- [4] A view dropped by the outlier check has `used = 0` and a per-camera error over 15 px; the mean error excludes it.
- [4] `fill_gaps` output marks a filled gap as `f` and a long gap as `u`.
- [12] File size: a synthetic 60-second, four-camera take gives a trimmed quality payload under 1 MB.
- [2] `test_view_cameras.py`: a camera built by `synthetic_scene.look_at_camera` at a known spot comes back at that spot (1 mm) and pointing at its aim (0.1 degree).
- [2] `test_synthetic_pipeline.py`: after calibration on the synthetic scene, every estimated camera centre, after the same rigid alignment `evaluate_synthetic.py:52-58` uses, is within 10 cm of the truth and its direction within 5 degrees (thresholds to be set from the measured values with headroom, as that file's header says).
- [2] The BVH hip at frame 0 is within 1 cm of the midpoint of `LEFT_HIP` and `RIGHT_HIP` in `out3d.json` (same frame for skeleton and cameras).
- [3] `cameras_for_view` marks a camera at 4.8 px "not ok" and one at 1.2 px "ok".
- [10] `cameras_for_view` on a calibration with `is_metric: false` returns no positions and a reason.
- [1] Quality frame count equals the BVH frame count on the synthetic run.
- `test_io.py`: a `pose.npz` without the new arrays still loads, with `None`.
- `test_resume.py`: a resumed run with an old `pose.npz` still writes `out3d.quality.json`.

Automated (Django, `python manage.py test motionboxpro.apps.motions`, needs a Django environment, see risk R7):
- [10] `results/` for a queued, running, failed and done version returns 200 and the right status; someone else's motion gives 404.
- [10] `quality/` for a version without quality gives 404 with the message; with quality gives the 14 joints, and `?joints=all` gives 33.
- [3] `results/` includes `calibration_ok: false` for the poor camera.

Automated (website, Node test runner on `quality.ts` and `appearance.ts`):
- [4] `classify(2.9) = good`, `classify(3.0) = so-so`, `classify(10.0) = so-so`, `classify(10.1) = bad`, a filled state is "filled" whatever its number. (Boundaries: SPEC says "under 3", "3 to 10", "over 10"; I read 10.0 as so-so. Q-G.)
- [4] `combineSources` takes the worst; `boneQuality` takes the worse end.
- [5] `SIDE_STYLE` gives a different marker for `LeftKnee` and `RightKnee`, and centre for `Spine`.
- [7] `frameAt` maps 0 s to frame 0 and the last time to the last frame, and never goes out of range.

By looking (the builder runs these with the dev server and a rendered synthetic or real take; each states pass or fail):
- [1] Open a finished version's results address: the skeleton stands on the grid and plays; drag rotates, wheel zooms, play, pause and the time bar work.
- [2] Every camera shows as a pyramid with its name, pointing at the performer; on the synthetic take the layout matches the scene's ring of cameras; on a real take, compare with the setup photo.
- [3] Render a take with one camera's field of view set wrong (`--fov`): that camera has the warning outline, icon and "over 3 px" text.
- [4] Play a take where an arm leaves one camera's view: the arm's colour changes as it does; a filled moment shows the dashed, faded bone and the stripe pattern in the panel, clearly unlike a red bad moment.
- [5] Dots: left joints filled, right joints rings (Q2 option B); centre joints squares.
- [6] The legend lists all six states with their numbers, the side markers and the camera warning.
- [7] The panel shows every joint against time in the same colours; the line follows playback; clicking a cell moves the 3D view to that moment and highlights that joint.
- [8] Hovering or focusing a cell, a joint dot or a bone shows its number (for example "7.2 px"); tooltip stays while hovered, closes with Escape (criterion 1.4.13). Chrome DevTools' Rendering panel, "Emulate vision deficiencies" (protanopia, deuteranopia, tritanopia, achromatopsia): every state still tells apart.
- [9] Unplug the mouse: Tab through every control, play, pause, step a frame, move through the panel with the arrows, press Enter to jump. No focus trap; focus always visible (criteria 2.4.7, 2.4.11). Run axe DevTools or Lighthouse accessibility: no failures. Check that no key works page-wide.
- [10] Each problem state from section 1.8, forced by: a queued version; a failed version; Django stopped; a version with its `calibration` set to null in the admin; a version rendered before this change.
- [11] Chrome device toolbar at 360 by 740 and at 320 wide: everything reachable, panel scrolls sideways, labels stay.
- [12] A take of at least one minute (synthetic, `tests/synthetic_video.py`, or a real one): play for the whole length with DevTools' Performance panel recording; no long task over 50 ms after load, frame rate steady near the display's.

What must keep working:
- Desktop tester: `cd desktop && npm test` and `npm run typecheck` pass; `backend/tests/test_desktop_tester.py` passes; the desktop preview still plays a take.
- Website: `npm run typecheck` and `npm run build` pass; the motion page still plays a version and its version picker still works; projects, recordings, streaming and settings pages open as before.
- Backend: the whole `backend/tests` suite passes (34 tests in `test_metrics.py` and `test_api.py` today, plus the rest), and FastAPI endpoints are unchanged (`test_api.py`).
- A render started before the migration is applied still finishes (the new field is nullable and the file is optional).

## 4. Slice order

Each slice ends in something visible and is finishable in one session. Slice 1 runs end to end on what exists today.

1. **Results page with the skeleton.** Route, link from the motion page, `TakeResultsPage` using the existing BVH endpoint and the version status from the existing motion detail call, `ResultsScene` with grid, orbit, `Transport`, `ViewButtons`, `playhead.ts`, the problem states for processing, failed, unreachable, not found and no WebGL, phone layout basics. No backend change. Visible: the skeleton playing at its own address. Checks 1, part of 10, part of 11.
2. **Cameras.** `view_cameras.py` and its tests (including synthetic truth and the BVH hip check), the `results/` endpoint (cameras, calibration status, thresholds, rig sources; works on old versions), `CameraMarkers`, `CameraList`, poor-calibration styling, camera-missing state. Visible: cameras around the skeleton with names; the poor one stands out. Checks 2, 3, part of 10.
3. **Quality data in the pipeline and the database.** Config constants, `Pose3D` fields, `triangulate.py`, `io.py`, `quality.py`, `run_pipeline.py`, the Django field, migration, `_keep_outputs` and the `quality/` endpoint, with all their tests. Visible: the results page shows "Quality: recorded for 1,800 frames" (or the missing-quality message for old versions), and the endpoint's JSON in the browser.
4. **Coloured skeleton and legend.** `quality.ts`, `appearance.ts` with `SIDE_STYLE`, `SkeletonQuality`, `QualityLegend`, neutral colour when missing, the website's Node test script. Visible: limbs changing colour while playing, left and right dots. Checks 4, 5, 6, rest of 10.
5. **Per-joint panel.** `QualityPanel` with the camera picker, moving line, click to jump, hover readout. Visible: the panel under the scene. Checks 7, part of 8.
6. **Keyboard, accessibility, phone, speed.** Panel keyboard cursor and live readout, view-region keys, focus styles, colour-blindness and contrast pass, phone layout finish, one-minute take performance pass. Visible: the whole view working from the keyboard and on a phone. Checks 8, 9, 11, 12.

Each slice then goes through the check step SPEC sets ("two Opus agents and one Fable agent per check step").

## 5. Risks

- R1. **Smoothed points versus triangulated error.** The colour describes the triangulated point, but the drawn skeleton is smoothed and has fixed bone lengths. Shows up as: a limb that looks wrong on screen while its colour says good, or the reverse, mostly around fast moves. Mitigation: the legend says what the number measures; a later step could add a second number.
- R2. **Combining rule hides or exaggerates.** Taking the worst source makes the head and neck turn bad whenever one ear is poorly seen. Shows up as: a mostly red head on takes where the ears are often hidden. Mitigation: one function to change; Q-B.
- R3. **Camera names drift.** The endpoint pairs calibration cameras with the motion's current recordings by slot. If someone changes a motion's recordings after rendering (`MotionRecordingsView`, `views.py:56-66`), old versions get wrong names or a count mismatch. Shows up as: a label on the wrong camera, or "Camera 3" with no name. Mitigation: when the counts differ, show "Camera N" only; Q-D asks whether to store names at render time.
- R4. **BVH root not where `out3d.json` is.** If the rig solve shifts the root, the skeleton stands away from where the cameras point. Shows up as: cameras aimed at empty floor. Caught by the hip test in slice 2.
- R5. **Payload on phones.** Around 0.5 MB of quality JSON per minute, uncompressed, plus the BVH. Shows up as: a long "loading quality" on mobile data for long takes. Mitigation: the trimmed default; compression is Q-H.
- R6. **Colour reading under simulators.** Picked hues may still be too close on the dark background in one simulation. Shows up as: two states looking the same in DevTools' vision-deficiency emulation. Mitigation: states also differ by pattern; check 8 tests it by looking.
- R7. **Django tests cannot run in the planning environment.** Shows up as: endpoint code merged without its tests having run. Mitigation: the builder needs a Django environment (`backend/requirements.txt`), or Gianni runs `manage.py test` (Q-I).
- R8. **Resume with an old `pose.npz`** uses an approximate used-view mask. Shows up as: small differences between a fresh and a resumed run's per-camera "used" flags. Documented in `quality.view_errors`.
- R9. **Frame alignment.** If the BVH frame count ever differs from the quality frame count (for example a future change that trims frames), colours would drift in time. Shows up as: colour changes that lag the motion. Caught by the frame-count test; the page refuses to colour and shows the neutral state with a message if they differ.
- R10. **Render processes started by an older server** write versions without quality. Shows up as: a just-rendered version showing "quality not recorded". Expected; the message tells the user to render again.

## 6. Cost estimate (Claude Opus 5.5)

Prices: $4 per million input tokens, $20 per million output tokens, $0.20 per million cached input tokens.

Assumptions (estimates, not measurements): one build session per slice; every tool call resends the context, so input tokens = calls x average context; 90% of that is cached; output is code plus replies. A check agent reads the slice's files and diff, about 30 calls at a 50,000-token average context, 85% cached, 12,000 tokens out.

| Slice | Calls | Avg context | Input (M) | Output (k) | Build cost | Two Opus checks | Slice total (Opus) |
|---|---|---|---|---|---|---|---|
| 1 Skeleton page | 60 | 70k | 4.2 | 45 | $1.68 + $0.76 + $0.90 = $3.34 | $2.4 | $5.7 |
| 2 Cameras | 55 | 70k | 3.9 | 35 | $1.54 + $0.69 + $0.70 = $2.93 | $2.4 | $5.3 |
| 3 Quality data | 75 | 85k | 6.4 | 50 | $2.55 + $1.15 + $1.00 = $4.70 | $2.4 | $7.1 |
| 4 Colours, legend | 55 | 75k | 4.1 | 35 | $1.65 + $0.74 + $0.70 = $3.09 | $2.4 | $5.5 |
| 5 Panel | 60 | 80k | 4.8 | 40 | $1.92 + $0.86 + $0.80 = $3.58 | $2.4 | $6.0 |
| 6 Keyboard, a11y, speed | 65 | 85k | 5.5 | 35 | $2.21 + $1.00 + $0.70 = $3.91 | $2.4 | $6.3 |
| **Total** | | | | | **$21.6** | **$14.4** | **about $36** |

How a build cost is worked out, slice 1: 4.2 M input, 10% uncached = 0.42 M x $4 = $1.68; 90% cached = 3.78 M x $0.20 = $0.76; 45,000 out x $20 per M = $0.90. A check agent: 1.5 M input, 15% uncached = $0.90, cached $0.26, output $0.24, about $1.20 each.

Not included: the Fable agent in each check step (SPEC "Decided"), because I do not have Fable's prices; the notebook's pre-push Sonnet scan and Opus check; reruns after a failed check. Expect up to half as much again for reruns. Every slice is under the notebook's $15 line on its own; the whole feature is over it, so Gianni's go-ahead per slice is the natural checkpoint.

## 7. Open questions for Gianni

- **Q2 (from SPEC, still open).** How left and right sit alongside the quality colours. Built as option B first (filled dots on the left, rings on the right), in `appearance.ts` `SIDE_STYLE`, so changing it is one object. Also: what do centre joints (hip, spine, neck, head) look like? Default: small squares.
- **Q4 (from SPEC).** Where the view is reached from. Default used: its own address, `/motions/<id>/versions/<n>/results`, linked from the motion page beside the version picker. Should motion cards or the project page link to it too?
- **Q-A.** Should FastAPI takes (`backend/api.py`) get the same view? The website does not list them today. Default: no; the pipeline still writes `out3d.quality.json` into their folders.
- **Q-B.** Combining rule for derived joints and bones: worst of the sources, and the worse end for a bone. Alternatives: average, or the child joint only.
- **Q-C.** For versions rendered before this change, show only the neutral skeleton (SPEC check 10, the default), or also colour each joint by its whole-take average from `metrics.json`, marked as "take average"?
- **Q-D.** Store the camera names (recording names) with the version at render time, so later changes to the motion's recordings cannot mislabel old versions? That is one more field written by `_keep_outputs`.
- **Q-E.** Page-wide shortcuts for play, pause and step (for example Space or K, J and L, comma and period, as video sites use)? The conventions file has no row for these, so the default is none; any single-key shortcut would need an on/off setting.
- **Q-F.** May the website get a `test` script that compiles `quality.ts` with the TypeScript compiler it already has and runs Node's built-in test runner (no new package)? Or would you rather add Vitest (a new dependency, your decision)?
- **Q-G.** Is exactly 10.0 px "so-so" or "bad", and exactly 3.0 px "good" or "so-so"? Default: 3.0 is so-so and 10.0 is so-so, reading "under 3" and "over 10" literally.
- **Q-H.** Turn on response compression in Django (`GZipMiddleware`) for the quality data? It affects every response, so it is your call. Default: no, and the payload is trimmed instead.
- **Q-I.** Who runs the Django tests (they need a Django environment the build session may not have)?
- **Q-J.** The panel's rows: the 17 skeleton joints (default, matching what is drawn), or all 14 measured MediaPipe joints, or both with a switch?
- **Q-K.** Should the page also offer a plain table of numbers per joint (share of good, so-so, bad and filled frames)? It would help screen-reader users, but it edges toward the written verdict SPEC puts in a later step, so it is not in this plan.

## Not covered

The 50-call cap was not reached (about 33 calls used), but these were left out to stay inside it, and the builder should cover them at the start of the slice named:
- The desktop preview's page layout and styles (`desktop/src/renderer/index.html`, `styles.css`) were not read, only its viewer and transport code. Read them in slice 1 before styling, so "look like the desktop preview" is matched closely.
- `MotionPage.tsx` was read only around the viewer (lines 80 to 150, 250, 422); the exact spot for the "Open results" link is for slice 1 to choose.
- Whether aniposelib's bundle adjustment moves the principal point was not checked (section 1.3 avoids depending on it).
- None of the papers or web pages cited were re-read (no network in this run); each is marked [STATED from memory]. The repo citations in `metrics.py` were only seen as citations.
- Only `tests/test_metrics.py` and `tests/test_api.py` were run (34 passed). The rest of `backend/tests`, the desktop tests and the website type check were not run.
- Fable's price is unknown here, so the Fable check agent is not in the cost table.
- The Django serializer for versions and the `Stage` choices were not read in full; slice 2 should reuse the stage labels the motion page already shows.
- This run created an empty scratch folder, `.tmp/`, because the brief asks every command to set `TMPDIR` there. It is untracked and can be removed.

## Changes during the build

Arm O build, from 10 November 2026. SPEC wins where it and this plan disagree (handoff, section 2).

- **Slice 1, keys (SPEC wins).** Section 1.7 planned no page-wide keys, arrows to rotate the 3D view and Plus and Minus to zoom. SPEC "Decided" (10 November 2026, "Keys ok") sets the keys instead: K or Space play and pause, J and L jump 10 s, Comma and Period step one frame, arrows on the time bar jump 5 s, all only while the player has focus. Built that way in `playbackKeys.ts`. Arrows in the 3D view are not bound (SPEC gives them no meaning there), and Plus and Minus are not bound because the conventions file lists them as VLC's slower and faster (rule 1: no new meaning for a known key); the view buttons do turning and zoom. The keys were built in slice 1, not slice 6, because the transport they drive is built here.
- **Slice 1, test runner.** Node 24 runs TypeScript test files directly (type stripping), so the website's `npm test` is `node --test "test/**/*.test.ts"` with no `tsconfig.test.json` and no compile step. No new dependency (Q-F's default holds). The test folder is added to `tsconfig.json`'s `include`, so `npm run typecheck` checks the tests too.
- **Slice 1, telling "not found" from "unreachable".** `lib/django.ts` gains a `DjangoError` with the HTTP status (null when nothing answered), and `lib/motions.ts` a `loadVersionBvhText`. Neither was in the change list; both are additive and the rest of the site still sees an `Error`.
- **Slice 1, processing message.** It says "waiting to start" or "running" but not the stage (for example "triangulating"), because the motion detail call has no stage field. The `results/` endpoint in slice 2 can add it.
- **Slice 1, 403 reads as not found** as well as 404, so someone else's motion looks the same as a missing one.
- **Slice 2, the page reads two calls.** The plan has the page read status from `results/` alone. It reads the motion (for its name, the version list and the breadcrumb) and `results/` together, and keeps working if `results/` fails: the skeleton still shows, with "Camera positions could not be loaded". While a take is processing, both are asked again every 3 seconds, and the message now names the stage ("running: triangulating").
- **Slice 2, manual edits.** `results/` uses the parent version's calibration when a manual edit has none of its own, because a manual edit "reads them from its parent" (`models.py`, `MotionVersion` docstring). Not in the plan.
- **Slice 2, camera tolerances.** The plan suggested 10 cm and 5 degrees for the synthetic camera check, "to be set from the measured values with headroom". Measured 0.2 to 0.3 cm and under 0.03 degrees, so the test uses 2 cm and 1 degree.
- **Slice 2, `has_quality`.** Always false for now, because per-frame quality has no database field (SPEC "Decided", "2 hold off", 10 November 2026). `thresholds_px` joins `results/` in slice 3 with the quality constants.
- **Slice 2, start view.** Framed by fitting the box of the skeleton and the cameras exactly, seen from the desktop preview's angle, instead of wrapping it in a sphere: the sphere left the skeleton small (screens/slice2, first run).
- **Check round 1 fixes (all in scope).** F1 (last frame showed the first pose) is fixed in `features/viewer/motion.ts`, which the motion page's viewer shares, so that viewer is fixed too. The playback clock moved from the 3D scene to the page (`playbackLoop.ts`), so playback works without WebGL. The page asks for `results/` after the motion (`loadTake.ts`), not alongside it. A 403 now reads "your login session has ended", not "not found". `results/` no longer uses the recordings' stored video sizes (fix A): the calibration's principal point already gives the decoded frame size, because calibration never refines intrinsics. Details and the findings in `/var/tmp/take-preview/checks/arm-o/findings.md`.
- **Slice 3, no database field (SPEC wins).** SPEC "Decided" ("2 hold off", 10 November 2026) replaces the plan's `MotionVersion.quality` field, migration `0003`, `_keep_outputs` change and `quality/` endpoint: none are built. The pipeline side is built in full (per-camera errors kept in triangulation, saved in `pose.npz`, written to `out3d.quality.json` by `quality.write`); the website reads a sample file named by the development setting `VITE_QUALITY_SAMPLE_URL` (`frontend/public/samples/synthetic_walk.quality.json`, trimmed to the 14 skeleton joints, with its skeleton `synthetic_walk.bvh`), refuses a file whose frame count differs from the skeleton's (risk R9), and otherwise says quality is not stored yet. `results/` gains `thresholds_px`; `has_quality` stays false. What is left for when Gianni decides the field: the field and migration, reading the file in `_keep_outputs`, a `quality/` endpoint serving `quality.trim_joints(..., SKELETON_SOURCE_JOINTS)` by default, and pointing the page at it when `has_quality` is true.
- **Slice 3, the quality file never fails a take.** The plan wrote the file unconditionally. `quality.write` skips it with a reason (in `metrics.json` as `quality.skipped` and in the log) when per-camera errors cannot be rebuilt, and removes a stale file, so a quality problem never costs a render its skeleton. Found when the resume tests (whose fake triangulation returns a pose of another length) failed 17 times.
- **Slice 3, plan line numbers.** The plan's line references for `triangulate.py` (`:459`, `:473`) and `schemas.py` (`:314`) do not match this code (`triangulate.py` has 84 lines); the structure it describes does, and the change follows the structure.
- **Slice 3, `error_px` is not stored on `Pose3D`.** The plan stored only `view_error_px` and `view_used`; so does this build. Each joint's error is their mean over counted views, computed in `quality.build`; the end-to-end test checks it against `metrics.json` within 0.1 px.
- **Slice 4, colours (SPEC wins).** Section 1.6 picked bluish green, yellow-orange and vermilion. SPEC "Decided" ("3 sky blue", 10 November 2026) sets sky blue `#56B4E9`, yellow `#F0E442` and vermillion `#D55E00`; built that way in `appearance.ts`. Filled-in joints are a see-through light grey (60%) and thinner bones; untracked are a fainter white (40%) and thinner still; unknown is a solid neutral grey. The plan's dashed and dotted bones are replaced by thickness and see-through, which three.js draws without custom line shaders; every state, blended as drawn, is tested at 3:1 or more against the background.
- **Slice 4, centre marker (SPEC wins).** The plan's default was squares; SPEC "Decided" option B says diamonds for the centre line. `SIDE_STYLE = {left: 'filled', right: 'ring', centre: 'diamond'}`.
- **Slice 4, unlit colours.** Bones and markers use unlit materials, so they show exactly the legend's colours; with lighting the vermillion rendered brown (screens/slice4, first run).
- **Slice 4, a bone with an unknown end is unknown.** The plan's "worse of the two ends" ranks unknown lowest, which would rate a bone with one unrated end by its other end. Such a bone is now unknown (`boneClass`).
- **Slice 4, the sample is a noisier synthetic take.** The clean synthetic run is nearly all "good", so the committed sample (`public/samples/synthetic_walk.*`) is a run with 4 px pixel noise, 15% dropout and 3% outliers: 2,101 good, 1,470 so-so, 53 bad, 973 filled and 23 untracked joint-frames over the 14 skeleton joints. Its calibration errors (3.5 to 3.8 px) also mark all three cameras "Check".
- **Slice 4, the legend's class names** are `qlegend`, because the motion page already styles `.legend` (`projects.css:109`).
- **Check round 2 fixes (all in scope).** The quality file is now format 2: the pipeline classes each frame on the exact error (letters g, s, b), marks joints the cameras saw but disagreed on as rejected (r, drawn as bad with their number), stores numbers in hundredths of a pixel for display, carries the skeleton-joint table (`rig_sources`) and a `rebuilt` flag, and `quality.write` never raises. A skeleton joint made of several sources takes the worst *measured* one and is filled in only when none was measured (this changes the plan's default for Q-B; Gianni can reverse it). The 3D view renders without tone mapping, so drawn colours are exactly SPEC's. Poll replies are ordered by a reply gate; held K and Space toggle once. Details in `/var/tmp/take-preview/checks/arm-o/findings.md`.
- **Correction to slice 4's entry above:** filled-in joints are drawn at 60% opacity, which is 40% see-through, not "see-through (60%)" (fable, round 2).
- **Slice 5, panel keys (SPEC wins).** The plan put the panel's keyboard cursor in slice 6; SPEC's keys include "arrow keys move between cells in the quality panel", so the cursor (arrows, Page Up and Down one second, Home, End, Enter to jump) is built with the panel in slice 5, and K, Space, J, L, comma and period work in the panel too ("while the viewer or panel has focus").
- **Slice 5, readout instead of tooltips.** The number for the cell under the pointer or keyboard cursor is shown in a line under the panel (also read out politely), not in a floating tooltip, so WCAG 1.4.13's hover rules do not arise. Hover numbers on limbs and dots in the 3D view remain for slice 6.
- **Slice 5, rows.** The 17 skeleton joints (Q-J's default), centre line from the head down, then left limbs, then right, each label with its side marker. With one camera picked, cells are coloured by that camera's own error for the joint's sources (classed from the stored hundredths of a pixel).
- **Slice 6, thicker bones for worse quality.** Not in the plan. Under achromatopsia, SPEC's good and bad differ only by lightness (1.68:1, as SPEC records), which is hard to read on thin bones; bone radius now rises with worse quality (good 15 mm, so-so 20 mm, bad 26 mm), a cue independent of colour vision. Colours unchanged.
- **Slice 6, no Lighthouse or axe run.** The plan's check 9 used axe DevTools or Lighthouse. Running Lighthouse through `npx` was refused by this session's safety check, and the repo has neither as a dependency. Instead: a Playwright keyboard walk (every control reached in order, focus visible on each, names present, no trap), the accessibility tree read with `ariaSnapshot`, and target sizes measured. Gianni can allow Lighthouse for a full audit.
- **Slice 6, phone camera labels.** At 720 px and below the 3D camera labels show only "Camera N" (and the warning icon), because full labels covered the skeleton in a 320 px view.
- **Check round 3 fixes (final round).** A skeleton joint made of several sources is filled in whenever any source has no position (the skeleton then fills the whole joint), and "Not tracked" now says the skeleton draws a straight line across the gap, not that it holds its last pose. Panel rows are 24 px (WCAG 2.5.8); its camera picker uses the page's camera names; one-camera "no error" cells are empty and keyed. Readouts say "just under 3 px" or "just over 10 px" at a cut-off. Final poll errors (401, 403, 404) end the waiting with their own message. Reset view frames for the current window shape. Left for Gianni: the one-camera view classes from rounded hundredths (3.C).
