# PLAN: full joint rotations and website downloads

Written 14 November 2026 for `SPEC.md` (same branch). Size: Large (Gianni, "1 yes"). Branch `ai/rotations-and-downloads`, local only, worktree `/var/tmp/mocap-rotations-downloads`, from origin/main `ff8f3d8`. Stage 2 decisions are in `SPEC.md` under "Decided"; the measurements behind them are in `_share/work/CS472_Mocap/2026-11-14-rotations-decision-briefs.md` (not in the repo).

## Change outside the repo (approved on its own)

- Install `libegl1`, `libgles2` and `libgl1` on claude-dev with `sudo apt-get install -y`, the same three packages the repo's CI installs (`.github/workflows/ci.yml:49`). Why: MediaPipe stops with `OSError: libEGL.so.1` without them (it needs `libEGL.so.1` and `libGLESv2.so.2`, checked with `ldd` on 14 November 2026), so done check 2 and website renders that use MediaPipe cannot run on claude-dev. Undo: `sudo apt-get remove` the three packages. Recorded in the build handoff (notebook `tools/claude-dev.md`, "Keep a record").

## Change list

Pipeline, stage 3 (`backend/mocap_pipeline/`):
1. `joints.py`: the rig's `Head` becomes a rotating joint at the centre of the ears (decision 1A); the top of the skull, computed as today (`joints.py:53-54`), becomes the head's end point. `RIG_END_SITES` changes accordingly. Hand and foot source points are named for the solver: MediaPipe `HEEL`, `FOOT_INDEX` (RTMPose fills these from heel and big toe, `stage1_keypoints/backends.py:131-132`), `INDEX`, `PINKY`, and nose, eyes and ears for the head.
2. `stage3_rig/skeleton.py`: rest directions and end points for the new head joint; the ankle's end point becomes the foot (heel to toe) and the wrist's the hand (wrist to knuckles), measured lengths with today's 0.4 x bone length as the fallback when the points are missing.
3. `stage3_rig/rotations.py`:
   - Limb roll (shoulders, elbows, hips, knees) with two methods behind one setting, `roll`: `"smooth"` (default: carry the previous frame's roll forward with the smallest turn that follows the bone, then pull it 15% a frame toward the natural roll) and `"per-frame"` (the natural roll alone: the smallest turn from the T-pose direction). Decisions 3 "A and B", then "1 a". Torso joints (Hip, Spine, Thorax, Neck) keep their two-direction rules.
   - Feet: the ankle's orientation from heel to toe (forward) and the shin (up); where the points are missing, copy the shin as today and count the frames.
   - Hands: with hand points, the wrist's orientation from wrist to the knuckle centre (index and pinky) and the palm's facing (index to pinky); the forearm's roll then comes from the palm instead of the guess. Without hand points (RTMPose's 26-point model), copy the forearm as today and count the frames.
   - Head: orientation from the ear line (left to right) and the nose relative to the ear centre (forward), relative to the Neck.
   - Angles: each frame, of the two equivalent angle sets, write the one closest to the previous frame's, together with today's 360-degree unwrap (decision 4A; review note: `rotations.py:224-227`).
4. `run_pipeline.py`: `run(..., roll="smooth")` and `--roll {smooth,per-frame}`; metrics record the roll method, and per side how many frames the feet and hands were measured or copied; the log says in plain words when the pose model has no hand points (spec check 3). Decision "3 a": no website control and no database field; each version's metrics say which method made it.
5. Docs the repo keeps current: `backend/mocap_pipeline/README.md` (stage 3, `--roll`), `docs/backend-outline.md` stage 3 lines, and the rotations docstring's "Known limitation".

Website server (`backend/motionboxpro/apps/motions/`):
6. `views.py`, `urls.py`: one export address, `motions/<uuid>/versions/<n>/export/?format=bvh|json|csv` (decision "4 a"), with the same ownership check as the BVH address (`OneMotionMixin`, `views.py:40-46`). It sets the file name (`Content-Disposition: attachment; filename="<motion name as a slug>-v<n>.<ext>"`). Version not finished: 404 with a reason; unknown format: 400; another user's motion: 404; signed out: refused by the existing permission. CSV is built on request from the stored `out3d`, in the layout of "3 yes". JSON is the stored `out3d`. The existing BVH address stays for the viewer.
7. `settings.py`: expose `Content-Disposition` to the browser (`CORS_EXPOSE_HEADERS`), since the website runs on another origin (`settings.py:151-153`); without it the page cannot read the file name.
8. `serializers.py`: add the version's `fps`, `frame_count` and `duration_s` (fields that already exist on the model, `models.py:139-141`; no migration) so the page can show them.
9. `tests.py` (empty today): the Django tests listed below.

Website (`frontend/src/`):
10. `features/motions/MotionPage.tsx:614-649`: the Export tab gets a format choice (BVH, JSON, CSV) and an Export button that fetches the export with credentials, saves it under the server's file name (fallback name built in the page), and shows the version's real frame rate and duration. Disabled with the reason when there is no finished version or the chosen one failed or is still processing. A visible error message (an alert region) when the download fails or the server cannot be reached. The FBX and glTF entries, the frame-rate choice and the two checkboxes are removed (decision "3 a").
11. `lib/motions.ts`: `downloadVersionExport(...)` and the three new version fields in `ApiMotionVersion`.
12. `features/viewer/motion.ts:26-41`: map the new `Head` joint to the viewport's `head`, keeping `NeckEnd` so files made before this change still play (review fact check).

The desktop viewer needs no change: it reads any BVH through three.js (`desktop/src/renderer/viewer.ts:8,55`).

## Test list

Pipeline (pytest, `backend/tests/`), written one at a time as each slice starts:
- T1 (check 6): a rotation sequence that crosses the point where the fixed rule switches angle sets is written with no channel step over 90 degrees, and every frame's rotation is unchanged (to 1e-6).
- T2 (check 5): #88's case, an arm swept through vertical in 1-degree steps, has no step over 10 degrees with `roll="smooth"`; the same for a leg swept to the hip line (#123 part 3).
- T3 (setting): with `roll="per-frame"`, a pose gives the same rotation whatever frames came before (run the pose after two different histories); with `"smooth"` the roll stays within 1 degree of the natural roll for a still pose after settling.
- T4 (check 7): on the synthetic take, thighs, shins, upper arms and forearms rebuilt from the BVH match the measured directions within 0.1 degrees, for both roll methods.
- T5 (check 1): a synthetic foot pointed down 30 degrees and lifted 20 degrees gives those angles at the ankle within 1 degree; with the heel or toe missing, the ankle copies the shin and the metrics count those frames.
- T6 (check 2): a synthetic hand bent 40 degrees at the wrist and a palm turned 90 degrees give those angles within 1 degree; the forearm's roll follows the palm.
- T7 (check 3): with only the RTMPose joints present, hands copy the forearm and the log line and the metric say so.
- T8 (check 4): a synthetic head turned 45 degrees left and nodded 20 degrees gives those angles at the head joint within 1 degree, with the neck unchanged.
- T9 (check 8, file side): the BVH has the head as a joint with an end point, and `tests/bvh_reader.py` reads it; existing BVH tests still pass.
- T10 (check 7): the whole backend suite passes, and `tests/evaluate_synthetic.py` is no worse than on main (numbers saved before and after).

Website server (Django, `manage.py test motionboxpro`, sqlite settings as in memory):
- T11 (checks 9, 10): each format downloads with the right content and the file name `walk-v2.<ext>`; the BVH equals the stored BVH; the JSON equals the stored `out3d`; the CSV has the header `t, NOSE_x, NOSE_y, NOSE_z, ...`, one row per frame and empty cells for missing joints.
- T12 (check 12): unfinished version 404 with a reason; unknown format 400; another user's motion 404; signed out refused.
- T13 (check 11): the version data includes `fps`, `frame_count` and `duration_s`.

Website (no test runner on main; `npm run typecheck` and `npm run build`, then live in stage 5):
- T14 (checks 9, 11, 12, 13): in a browser against a local Django with a finished version: choose each format, press Export, a file with the right name and content arrives; the real fps and duration show; unbuilt options are gone; the button is disabled with a reason for a failed and a running version; a stopped server gives a visible message; keyboard only works; 375 px wide works; Lighthouse accessibility check per the notebook's website rules.
- T15 (check 8, viewers): the website viewer plays a new file with the head drawn and still plays `frontend/public/samples/sample_take.bvh`; the desktop viewer's preview mode plays both.

Real take (stage 5, through `heavy-run`): the report's independent `check_bvh.py`, extended for feet, hands and head, on the three-iPhone take with RTMPose and with MediaPipe, for both roll methods. It prints each number in checks 1, 2, 4, 5, 6 and 7 beside the spec's limit.

## Order of slices

0. The system install (after its approval), then confirm MediaPipe runs on one video.
1. Angle sets (T1). Smallest, independent.
2. Limb roll and the setting (T2, T3, T4), plus `--roll`.
3. Feet (T5).
4. Hands, both pose models (T6, T7).
5. Head joint, file layout and website viewer map (T8, T9; T15 later).
6. Export address, CORS header, version fields (T11 to T13).
7. Export tab (T14 later).
8. Docs, full suites (T10), synthetic numbers.
Then stage 5 (real take and browser), stage 6 (scan), stage 7 (Gianni's trial in Blender).

## Risks, and how each would show up

- Something else depends on `Head` being an end point: test failures in `test_rotations.py` or stage 3 tests, or a headless figure in a viewer. Found so far: `rotations.py:62` (Neck rule), `skeleton.py:47`, `bvh_writer.py:55,82`, `run_pipeline.py:717`, `test_rotations.py:16`, `frontend/src/features/viewer/motion.ts:31`.
- The smooth roll starts from a bad first frame and takes a while to settle: a roll that drifts in the first second; check 5 counts and a look at the first frames.
- Noisy foot points (RTMPose's big toe stands in for MediaPipe's foot tip): jittery feet; check 1's median and spread.
- MediaPipe still fails after the install (it may want a GL context the server cannot give): the slice 0 test fails; then MediaPipe runs elsewhere (spec 4 option B or C) and Gianni is asked.
- The file name header is not readable cross-origin in a browser: the download saves under the fallback name; T14 shows it.
- Legs cannot be tested on the real take (no side kicks): only T2's synthetic sweep covers #123 part 3. Said in the stage 5 report.
- Machine load: real-take runs and full suites go through `heavy-run` (at most two heavy jobs at once). RTMPose took about 30 minutes per video on 14 November before #71 (3 times faster parallel detection) merged.

## Cost estimate

Rough, from the last builds (research-tools about $19 medium; take view arm about $52 large, which included two arms):
- Slice 0 and stage 4 build, 8 slices: $18 to $28.
- Stage 5, real-take runs (waiting costs nothing) and the browser walk: $4 to $7.
- Stage 6 scan: Sonnet at xhigh on two parts (pipeline, website), Opus and Fable checkers (standing go-ahead): $6 to $9.
- Fix commits after the scan: $3 to $6.
- Total about $31 to $50, above the $15 line, so this plan's approval is also the cost go-ahead; I report the running cost at each $25.

## Delivery

Commits on the local branch, each with a Co-Authored-By line; nothing pushed (notebook "Shared repos"). The build runs in a fresh chat from a handoff, titled "02 CS472_Mocap: rotations and downloads". Gianni reviews, pushes and opens the PR himself.

## Changes during the build

- 14 November 2026, slice 2 (my choice, within the approved "smooth" method; to raise in the stage 5 report): the smooth roll is carried forward in the parent joint's frame, not in world coordinates as the stage 2 script did. Measured on the real take's saved joints, frames over 30 degrees (left shoulder, left elbow, right shoulder, right elbow): parent frame 3, 8, 1, 4; world 1, 7, 1, 4; worst steps within 1 degree of each other. The parent frame keeps a limb's twist when the whole body turns; in world coordinates the twist trails a performer spinning half a turn a second by 34 degrees (test `test_limbs_still_relative_to_a_turning_body_keep_their_twist`).
- 14 November 2026, slice 2: `test_rotations.py:50` now names the limb joints from the new `LIMB_RULES` alongside `FRAME_RULES`; the set of joints it expects is unchanged.
- 14 November 2026, slice 3 (my choice): a foot whose heel and toe are seen but give no direction (on one point, or the foot along the shin) keeps its previous rotation like every other unsolvable joint, instead of copying the shin; only missing points copy the shin and are counted (spec "5 a" wording kept for the missing case). `test_rotations.py:50` now also expects the ankles among the held joints on its all-points-on-one-spot frames.
- 14 November 2026, slice 3: `solve_rotations` returns a fourth value, `copied` (frames where a foot, later a hand, copied its parent); the five callers unpack it. The metric is `rig.feet_and_hands` ({joint: {"measured", "copied"}}).
- 14 November 2026, slice 4 (my choice): where the palm is seen, the forearm's twist is the measured one for both roll methods (no 15% pull, which would make a real palm turn lag); the roll setting fills only the frames without hand points. `export_bvh` gains `pose_model` so the log can name the model; the metric `rig.hand_points` says whether any hand was measured.
- 14 November 2026, found while building (outside this branch's scope, for the report): `tests/test_resume.py::test_changed_video_is_detected_again` fails about 3 runs in 12 on the base commit 49e158e as well (it depends on file modification times).
- 14 November 2026, slice 5 (my choice, to raise in the stage 5 report): no correction for the nose sitting below or above the ear line when building the head's facing. On the real take (RTMPose) the nose sat a median 5.4 degrees above the line square to the neck (10th to 90th percentile -1.7 to 12.1), so the head reads level; the eyes sat 24 degrees above, so the nose is the better forward reference. To recheck with MediaPipe in stage 5.
- 14 November 2026, slice 5: the skull top (new rig joint `HeadTop`, the head's End Site) turns with the head, so its End Site points where the skull top sits on average in the head's own frame (`skeleton.end_site_in_joint_frame`), not straight up; otherwise a low nose (24 degrees on the synthetic performer) tips the crown forward. The steps from pose to BVH numbers moved into `rotations.solve_rig`, used by `export_bvh`, `evaluate_synthetic.py` and the round-trip test; the synthetic files read End Sites by their parent's name instead of `Neck_end`. The metric `rig.head` counts measured and copied head frames.
- 14 November 2026, slice 6 (my choice, within decision "4 a"): the export address is `motions/<uuid>/versions/<n>/export/<bvh|json|csv>/`, the format a path segment instead of `?format=`. REST framework reads `?format=` itself to pick a renderer: the existing BVH address answered 200 without it and 404 with `?format=bvh` (checked with a throwaway test). Still one address with a format choice. Run the Django tests with `manage.py test motionboxpro` and the envset `CS472_Mocap-26d44dd3` (has Django); the sqlite settings need `DATABASE_NAME` and empty `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_HOST`, `DATABASE_PORT` as well.
- 14 November 2026, slice 7 (my choice): the Export tab is its own component, `frontend/src/features/motions/ExportPanel.tsx`; `MotionPage.tsx` only swaps the mock-up for it and passes the version the viewer shows. `errorMessage` in `lib/django.ts` is now exported so the download reports the server's reason. A 401 or 403 reads "You are signed out. Sign in again to export."
- 14 November 2026, slice 8: synthetic evaluation (T10), saved in `_share/work/CS472_Mocap/2026-11-14-rotations-build/` (outside the repo): stage 3 forward kinematics against the rig, mean 2.8 mm and max 36.0 then 35.9 mm in two runs of the base commit, mean 2.9 mm and max 35.9 mm on the branch; against the true skeleton 3.9 mm before and after (now over 18 joints, with HeadTop). The full table's stage 2 numbers differ between two runs of the unchanged base too (scale 7.0142 then 7.0130 m per unit, for example), so stage 2 differences there are run-to-run variation; `--quick` repeats exactly and is identical on base and branch. The desktop app's own `npm test` was not run: its `node_modules` is not installed in either checkout, and the branch does not touch `desktop/`.

- 16 November 2026, after the stage 5 report: Gianni answered "3 a" (keep the nose for the head's facing, check 4 set aside as written; SPEC.md marks it) and "4 a" (the motion page being wider than a phone screen, on every tab and already on main, is a separate item, not this branch). Questions 1 (forearm twist from the palm on MediaPipe) and 2 (twist carried in world coordinates or in the parent's frame) are open: he asked whether the 15% pull is an arbitrary figure, and for option 2 to be explained.
- 26 November 2026, branch closeout: main merged in (128 commits). The website export had already reached main through PR #213 (fitted from this branch's commits, then reviewed and changed), so the branch's export files were replaced by main's; `bone_rotation`, removed from main as unused (ae236ad), stays because the twist code calls it. SPEC.md and PLAN.md moved to `docs/specs/rotations/`.
- 26 November 2026, question 2 ("3 a"): the smooth twist is now carried in world coordinates, reversing the slice 2 choice above. `test_limbs_still_relative_to_a_turning_body_keep_their_twist` is replaced, with that answer, by `test_the_arms_stay_steady_when_the_torso_reading_jitters` (neck point wobbling 2 cm: arms turn at most 2.2 degrees a frame, against 5.3 to 5.7 with the parent frame) and `test_an_arm_held_still_on_a_spinning_body_trails_then_catches_up` (trails under 40 degrees; upper arms within 3 degrees half a second after the spin, forearms within 2 degrees after a second).
- 26 November 2026, question 1 ("2 a", measure first): with the smooth roll the forearm now eases toward the palm's twist by `PALM_PULL` a frame instead of taking it at once. Measured on the MediaPipe take's saved joints (`/var/tmp/mocap-rd-real/mp-smooth/out3d.json`), world carrying, frames over 30 degrees while the bone moved under 30 (left shoulder, left elbow, right shoulder, right elbow) and worst elbow steps: 10%: 0, 0, 1, 3 (37.1, 126.4); 15%: 0, 0, 1, 3 (37.2, 126.5); 30%: 0, 5, 1, 17; 50%: 0, 8, 1, 28 (74.6 left elbow); taken at once: 0, 19, 1, 41 (157.8). Without the palm at all: the same as 10% and 15%. The right elbow's 126-degree step is the bone itself jumping (it is there without the palm too), and its 3 frames are the borderline ones of the stage 5 report (30 to 34 degrees while the bone moved 21 to 30). 15% chosen: as steady as 10% here and follows a real palm turn faster (half of it in about 4 frames rather than 7). Check 6 passes at 10% and 15%, fails at 30% and 50%. RTMPose (no hand points): check 5 0 frames and check 6 pass, as the world variant measured on 16 November.
- 26 November 2026, stage 6 scan (Sonnet at xhigh, Opus and Fable checks; reports in `_share/work/CS472_Mocap/2026-11-26-rotations-scan/`, outside the repo) and its fixes (Gianni "1 yes" to the fix plan, "1a" for dropouts):
  - The hand took every palm reading at once (MediaPipe take: right hand 46 steps over 30 degrees, up to 160). The wrist is now solved like a limb (`HAND_RULES` through `_limb_local`): direction exact, twist eased by `PALM_PULL`; palm readings under half the median width are ignored (`PALM_MIN_WIDTH`); with the smooth roll the forearm and hand keep the palm's twist through frames without a usable palm instead of drifting toward the natural roll. After: right hand 8 steps over 30, left 10 (from 25); every remaining one is the measured direction itself moving that far (the knuckle points jumping) or the forearm's known 128-degree bone jump.
  - A dropout of the hand, foot or head points copied the parent at once and snapped (right foot 168 degrees). Now it fades into the copied pose and back out over `DETAIL_FADE_FRAMES` (8). Stage 2 already fills gaps up to 10 frames, so every real dropout is 9 to 29 frames long. After: steps around dropouts at most 25 degrees, except one where the forearm itself jumped.
  - The foot's End Site missed the toe by the ankle-to-heel offset (about 9 cm): now the ankle-to-toe length, aimed at the toe in the ankle's frame.
  - The smooth roll restarted from the pose before a gap of unsolved frames; it now carries on from the held rotation.
  - `ROLL` and `ROLL_PULL` are read when called, not when the module is imported; the no-hands advice "MediaPipe measures them" is printed only when the detector lacks hand points; "measured" no longer counts held frames; the per-frame help and docs say that it takes the palm's twist at once.
  - Not changed: the smooth twist still jolts 20 to 25 degrees a frame when an upper arm sweeps through pointing straight at the other shoulder (scan finding 3, rerun by the fix check), because the natural roll it eases toward has no defined twist there. Both checkers judge that pose out of a real shoulder's reach (about 40 to 50 degrees short of it; anatomy, not measured). The near-reverse poses a body can reach, a folded elbow or knee (120 to 160 degrees, circling 1 to 6 degrees a frame), turn at most about twice the circling speed with no jolt. Left as a known limit. Three frames over 30 degrees on the MediaPipe take: both thighs at frame 650, where the pelvis reading jumped 46 degrees and the thighs stayed steady in the world (the world carry doing its job), and the right upper arm at frame 667, two frames before the take ends, where the points are noisy.
- 26 November 2026, Opus check of those fixes (`_share/work/CS472_Mocap/2026-11-26-rotations-scan/`): every finding fixed except 3 (above), and two new faults in the fixes, now fixed. (1) Keeping the palm's twist with no pull let the forearm corkscrew while the hand was unseen and the arm moved in loops (141 degrees after one loop round a 40-degree cone); without a palm the smooth roll now eases toward the last measured twist relative to the parent, turned onto the bone's current direction (test: 166.8 degrees off before, under 10 now). (2) The width limit was relative to the take's median, so a take where most readings collapsed ignored none; a 1 cm floor is added (`PALM_MIN_WIDTH_M`; test: 24.9 degrees before, under 1 now). The metrics now count frames still fading back out (`fading`) and ignored palm readings (`rig.palm_ignored_frames`), and the run says how many.
