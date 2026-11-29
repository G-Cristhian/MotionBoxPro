# SPEC: desktop tester features on the website, first wave

Written 2026-11-28 in chat "03 CS472_Mocap: competition website", from the draft of 2026-11-25 (chats 01 and 02) and Gianni's answers to it. Size: Large (notebook `tools/build-workflow.md`, all stages). Nothing here says how it will be built; that is `PLAN.md` beside this file. The results view this builds on has its own spec in `docs/specs/take-results/SPEC.md` (10 November 2026).

## What and why

The desktop tester (an app on one computer) lets a teammate check a take's videos, watch the pipeline work, stop it, read what it printed and judge the result with quality numbers. The website renders the same takes but shows only "Rendering…" and then the skeleton. So a website user cannot tell a good take from a bad one, or why a render is slow or failed. The first wave brings over what is needed to **judge a take on the website** before the 1 December 2026 competition.

Gianni, 2026-11-25: "I want to work on the desktop tester port next." First wave chosen the same day: "2a" (everything for judging a take).

## Who uses it

Someone who has uploaded two to four phone videos of one performance and rendered them on the website: a teammate, or a judge at the competition trying the site.

## In scope (first wave)

1. **Check the videos before rendering:** the desktop's pre-flight check, run by the server on a motion's recordings when a button is pressed.
2. **Render progress:** the stage the render is in, and per camera how far detection has got.
3. **Cancel a render** that is waiting or running.
4. **The run's log** in a panel at the bottom of the motion page.
5. **A results view for a finished version, inside the motion page:** skeleton with limbs coloured by quality, cameras where they stood, the quality timeline, the whole-take table, the desktop's "at a glance" numbers, and a **per-camera 2D view** showing which points each camera tracked and how sure the pose model was.

## Out of scope (second wave, later)

Smoother choice and "rerun with the other smoother", clap loudness threshold, typed clap times, field of view, camera order before rendering, reusing a calibration, chirp sync, the "runs of this take" comparison table. Also out: FBX and glTF export, manual editing, live streaming changes, a Rig tab, smoothing that can be turned on or off per section (Gianni's idea of 2026-11-26, recorded on the rotations work).

## Decided (Gianni's words, dated)

- 2026-11-25, first wave: "2a" (the judging set above).
- 2026-11-25, how accuracy is shown: "they shouldn't be shown on the 3D, but on the 2D, you would see which points were tracked and their accuracy. I think." Then, reminded of the 10 November choice to colour the 3D limbs: "Maybe we can do both instead." Confirmed as "5, A": both the 3D limb colours and the per-camera 2D points.
- 2026-11-25, where to start: "For one, A": from the 10 November results view (branch `ai/take-preview-quality-file`), brought up to date with main.
- 2026-11-25, the video check: "when you press a button, that way you can upload all the videos you like first and then you can check if they're good."
- 2026-11-25, the log: "For 2A": a panel at the bottom of the page, closed until opened, for every version, filling in live while the render runs.
- 2026-11-26, where results open: "For the results layout do B, inside the motion page." (mock-up `2026-11-25-results-mockup-B.png`.)
- 2026-11-26, the per-joint panel: "why isn't it a timeline like in the desktop tester with spikes for bad joints? The timeline made more sense to me." Then "1a": a spike graph of the worst joint's error over the take under the time bar, which opens into a row per joint (mock-ups `2026-11-26-quality-timeline-mockup-A-closed.png` and `-A-open.png`).
- 2026-11-25: no Rig tab on the motion page (D-062, D-103; "For three, yes, A, delete it").
- Standing from the 10 November results view spec, not reopened:
  - limb colour comes from reprojection error per joint per frame ("1A"): good under 3 px, so-so 3 to 10 px, bad over 10 px ("3 approved as listed"); a joint no camera saw, filled in by the pipeline, is its own state;
  - colours sky blue `#56B4E9`, yellow `#F0E442` and vermillion `#D55E00` ("3 sky blue");
  - left and right told apart by dot shape ("B tentatively. We will probably change the design later."), so the look stays cheap to change;
  - playback keys K or Space, J and L (10 s), Comma and Period (one frame), active only while the viewer or timeline has focus ("Keys ok");
  - per-frame quality stored as a file beside each version, no new database field for it ("2 B", "Keep the database field on hold indefinitely").

- 2026-11-28, spec approved: "1 yes".

## Done checks (each one passes or fails by looking)

Video check
1. On a motion with at least two recordings, pressing "Check videos" shows, for each video, its resolution, frame rate, length, whether it carries iPhone lens data, and whether the clap was found and when. It also shows the warnings across cameras (frame rates, sizes or lengths that differ) and an overall verdict. It answers in under about 30 seconds for two 30-second phone videos.
2. A video whose clap cannot be found says so in plain words, with what to do next, before anyone waits for a render.

Progress, cancel and log
3. While a render runs, the motion page shows which stage it is in (detecting, syncing, calibrating, triangulating, writing). During detection it shows each camera's progress (frame x of y), updated at least every few seconds, without reloading the page.
4. A camera that fails during detection is named, with the reason.
5. Cancel stops a waiting or running render within a few seconds. The server stops working on it (no render process left running), the version says it was cancelled, and the motion can be rendered again.
6. A log panel at the bottom of the motion page, closed until opened, shows the run's log for any version: filling in while it runs, complete once it has finished, failed or been cancelled. It never shows the server's folder names.

Results view, inside the motion page (mock-up B)
7. Opening a finished version on its motion page shows its skeleton on a floor grid, playing, in place of the plain viewer. Dragging rotates, the wheel zooms, and play, pause and a time bar work.
8. Every camera appears in the scene where it stood, pointing the way it faced, with its name. A camera whose calibration was poor (3 px or more) stands out from the others.
9. The limbs change colour during playback as their joints' quality changes. Moments where no camera saw a joint and the pipeline filled it in look clearly different from moments with poor data. Joint dots tell left from right. A legend says what every colour means, with the numbers.
10. Under the time bar, a spike graph shows the worst joint's error over the whole take, with the 3 px and 10 px lines marked. Clicking it jumps playback there. Opening it shows a row per joint in the same colours, so it is clear which joint went bad and when; clicking a row jumps to that joint and moment.
11. Under the timeline, the whole-take table lists every joint with its share of good, so-so, bad and filled-in frames, with links that jump to its largest error and its longest gap.
12. Beside the results, the "at a glance" numbers show for the version, each marked good or bad by the desktop's thresholds: worst camera's calibration error, mean triangulation error, bone length spread, joints missing, upright frames for height.
13. For each camera, its video plays in step with the skeleton, with the points that camera's pose model tracked drawn on it. Each point is coloured by how sure the model was, and points the model did not find are shown as missing.
14. Colour is never the only signal: hovering or focusing a limb, a timeline cell or a point shows its number. The view works from the keyboard and meets WCAG 2.2 AA.
15. Each problem state shows a clear message instead of a blank or broken view: still rendering, failed, cancelled, server not reachable, camera data missing (skeleton still shown), quality data missing (neutral skeleton), 2D points missing (video still plays), a video the browser cannot play.
16. A version rendered before this change still opens: skeleton, cameras if known, and a message saying what it lacks.
17. The motion page stays usable on a phone-width screen, and playback stays smooth on a take of at least one minute.
18. Deleting a version or a motion also removes the files kept for it.

## Open questions

None for the spec. The questions about how to build it are in `PLAN.md`.
