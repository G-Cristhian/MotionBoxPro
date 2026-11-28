# SPEC: full joint rotations and website downloads

Written 14 November 2026 from Gianni's answers in chat "01 CS472_Mocap: output formats and rotation data". Branch `ai/rotations-and-downloads` (local, from origin/main `ff8f3d8`). Background: `_share/work/CS472_Mocap/2026-11-14-output-formats-and-rotations.md` (not in the repo).

## What and why

The pipeline already writes joint rotations in its skeleton animation file (`out3d.bvh`), but they are incomplete and partly unstable, and the website gives the user no way to take any file away.

1. **Rotations.** The feet and hands copy the shin's and forearm's rotation, so feet never point or flex and hands never bend. The head is a position only, so turning the head is not captured. The upper arms and elbows spin by up to 175 degrees between frames when the arms hang at the sides (issue #88, measured on a real three-iPhone take on 14 November 2026). The angle numbers in the file jump by about 180 degrees where the real rotation barely changed (issue #123, part 2). Anything that drives a character or avatar by rotation (Blender, game engines, VTuber software) shows these faults at once.
2. **Downloads.** The website stores each finished version's BVH and joint positions but only plays them in its viewer. Its Export tab lists FBX, BVH, CSV and glTF plus three options, and none of it is wired (`frontend/src/features/motions/MotionPage.tsx:614-649`). The landing page promises "Export BVH skeletons and JSON joint data" (`LandingPage.tsx:36`).

This is the first step toward the feature "Output to any motion capture file type" and, later, "Live rendering (VTUBERS????)" (Gianni's feature list, 13 November 2026).

## Who uses it

- Someone who has processed a take on the website and wants the motion in Blender, a game engine or a spreadsheet.
- Later: the glTF, FBX and VTuber outputs, which all need these rotations to be right first.

## Decided (Gianni, 14 November 2026)

- The original question: "How do we get rotation data? I didn't realize we were missing that, and that was a core part of our build."
- Plan the rotation fix and the website downloads together: "1 C".
- Post the real-footage evidence on issue #88: "2 yes" (posted, issuecomment-6884963165).
- Size: Large, every build-workflow stage: "1 yes".
- Downloads this round: BVH, JSON and CSV; glTF and FBX in a later round, once the rotations are fixed: "2 a".
- Export tab: remove the options that are not built (frame rate, "Bake the rotation offsets", "Include parts marked needs review", and the FBX and glTF entries); keep only the format choice: "3 a".
- Rotation scope: real rotations for feet and hands in their existing slots in the file, the head as one new rotating joint, a smooth arm twist that fixes #88, and the angle-jump fix from #123 part 2: "4 a". Not the sideways lean of the lower back and neck.
- Hands with RTMPose (its 26-point model has no hand points): hands keep copying the forearm, and the run says so in its log and metrics: "5 a".
- Delivery: a local branch that Gianni reviews and pushes himself (notebook, "Shared repos").
- Spec approved: "1 yes", 14 November 2026.
- Legs are included in the twist fix (#123 part 3), since they share the code: "2 yes".
- CSV layout: one row per frame; the first column is the time in seconds from the clap, then x, y and z in metres for each of the same 33 joints as the JSON (for example `NOSE_x, NOSE_y, NOSE_z`), with empty cells where no camera saw a joint: "3 yes".
- Stage 2 decisions (briefs in `_share/work/CS472_Mocap/2026-11-14-rotations-decision-briefs.md`, checked by an independent review): the head joint pivots at the centre of the ears, with the top of the skull as its end point ("1a"); limb roll has two methods behind a setting, carry-forward ("smooth") as the default and the natural roll ("per-frame") as the alternative ("3 A and B. Make it a toggle switch", then "1 a"); angle jumps are removed by writing, each frame, the equivalent angle set closest to the previous one, with a per-joint angle order revisited only if check 6 lists many near-lock frames ("2 a"); the roll setting lives in the pipeline's options and each version's metrics, with no website control this round ("3 a"); downloads come from one export address with a format choice, the server sets the file name, and the CSV is built on request ("2a", refined after the review to "4 a").
- MediaPipe on claude-dev: install the missing graphics library (`libEGL.so.1`) as a system change approved on its own, so check 2 runs on the real take here: "4 a".
- 26 November 2026, the two questions left by the stage 5 report: forearm twist from the palm, measure first ("2 a"; measured, `PALM_PULL` 15%, see PLAN.md); the smooth twist carried in world coordinates, not the parent joint's frame ("3 a"). On the second, Gianni added: "it sounds like this might be a feature to turn on or off, or even a smoothening effect that gets applied only to certain sections" (left for a later round, not this branch).
- 26 November 2026, delivery: the branch goes up as a pull request in the branch closeout ("1 yes" to pushing committed work as pull requests); this replaces "a local branch that Gianni reviews and pushes himself".

## Out of scope

- glTF and FBX downloads (next round).
- VRM animation and the VMC live protocol.
- Fingers and face.
- Sideways lean of the lower back and neck (the report measured it as flattened by up to 17 and 40 degrees).
- RTMPose's 133-point whole-body model for hands.
- Processing at the native frame rate instead of 30 fps (issue #15).
- Derived joints going blank when one source is missing (issue #123, part 1).
- Download buttons in the desktop tester and the local API (both already write or serve the files).

## Done checks (each passes or fails by looking, or by a number the check script prints)

"The real take" means the three iPhone 16 Pro Max videos used in the report, run with RTMPose and with MediaPipe where MediaPipe can run. Numbers come from the report's independent check script (`check_bvh.py`, which rebuilds positions from the file without the repo's code), extended for the new joints.

Rotations:
1. **Feet.** In the website viewer, the feet point where the toes point, and they flex when the performer rises on the toes or lifts a heel. Number: the rebuilt heel-to-toe direction is within a median of 5 degrees of the measured one on the real take.
2. **Hands (MediaPipe).** The hands bend at the wrist and the palm faces the way it was filmed. Number: the rebuilt wrist-to-knuckle direction is within a median of 5 degrees of the measured one.
3. **Hands (RTMPose).** The hands follow the forearm as today, and the run's log and metrics say in plain words that this model has no hand points.
4. **Head.** The head turns left and right with the face, independently of the shoulders, and nods. Number: the rebuilt head facing is within a median of 10 degrees of the facing measured from the nose, eyes and ears.
   **Set aside** (Gianni, 16 November 2026: "3 a"): the head faces along the nose; measured from the nose and eyes, which sit higher, the facing differs by a steady 12.8 degrees (RTMPose) and 14.4 degrees (MediaPipe) median, while the left-right turn matches within 0.6 and 0.5 degrees. The head is judged in Blender in stage 7.
5. **No arm spin.** On the real take, no shoulder or elbow turns more than 30 degrees between two frames unless the arm itself moved that much (it was 175 degrees). The #88 test case (an arm passing through vertical) turns smoothly, with no step over 10 degrees. The same holds for the legs, which share the code (#123 part 3); see open question 1.
6. **No angle-number jumps.** On the real take, no angle in the file jumps by more than 90 degrees between frames where the real rotation changed by less than 30 degrees (there were 3 to 36 per joint). Any frame that cannot meet this because the joint is exactly at a gimbal-lock angle is listed by the check, not hidden.
7. **Nothing else got worse.** Thighs, shins, upper arms and forearms still come back within 0.1 degrees of the measured directions. The repo's backend, desktop and website tests pass. The synthetic evaluation (`tests/evaluate_synthetic.py`) is no worse than on main.
8. **Viewers.** The website viewer and the desktop tester's viewer play the new file, with the head drawn, and still play BVH files made before this change.

Downloads:
9. On a finished version of a motion, the Export tab shows a format choice (BVH, JSON, CSV) and an Export button. Pressing it downloads a file named after the motion and version, for example `walk-v2.bvh`.
10. The BVH download is exactly the file the viewer plays. The JSON download is the joint positions the pipeline wrote. The CSV opens in Excel or Google Sheets with a header row and one row per frame (layout in open question 2).
11. The tab shows the version's real frame rate and duration (today it always says "60 fps"). FBX, glTF and the three unbuilt options are gone.
12. Problem states show a clear message instead of nothing happening: the version is still processing or failed (button disabled, with the reason), the download fails or the server cannot be reached, the user is signed out. Another user's motion cannot be downloaded.
13. The format choice and the button work from the keyboard, meet WCAG 2.2 AA, and stay usable at phone width.
14. The landing page's promise ("Export BVH skeletons and JSON joint data") is true for the website.

Gianni's trial (stage 7): the downloaded BVH imports into Blender on his PC, and the feet, hands and head move. Claude cannot run this check: Blender is not installed on claude-dev.

## Open questions

None. The three questions of the first draft were answered on 14 November 2026 (see "Decided").
