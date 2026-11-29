# Desktop port, second wave: spec addendum

Adds to `SPEC.md` in this folder (the first wave, merged in #237 and #238). Everything decided there still holds. Status: approved 2026-11-28 ("1a 2 yes"). Built; see PLAN-wave2.md "Changes during the build".

## What and why

The first wave put the desktop tester's results tools on the website. The second wave brings over its render settings and its ways of judging a take, so a team member at the competition on 1 December can fix a take that renders badly (a quiet clap, a webcam, the wrong reference camera) without the command line, and compare renders of one take side by side.

The processing pipeline already accepts every one of these settings; the website today sends only the videos, the height and the pose model, and always calibrates from scratch.

## Who uses it

Team members and judges on the website, logged in, with a motion of two to four recordings. They do not use the command line, so nothing on screen names a command-line option.

## In scope (Gianni, 2026-11-28: "1 c")

1. **Delete.** Today nothing on the site can be deleted: there is no delete button anywhere, and only recordings have a delete route on the server, which no page uses (yet the storage-full message tells the user to "Delete a recording to make room"). Gianni wants the user to be able to delete anything. At least: failed and cancelled renders can be deleted, and once a motion has no renders left its recordings unlock as they do today (decided for #128, 2026-11-02). How much further it goes is open question 8.
2. **Plain log wording.** The live log and failure messages no longer tell website users to "rerun with --resume", "give --sync" or "add --recalibrate"; they say what to do on the website instead.
3. **Render settings.** In a "More settings" section under the pose model, closed until opened: the smoother (Savitzky-Golay or Butterworth), how loud the clap or chirp must be ("Normal", "Quiet", "Very quiet", under a field named for the chosen sound; Gianni, 2026-11-29: "chirp should be named "chirp" not quiet chirp"), typed clap times per camera (one box per camera in seconds; by default every box is empty and the clap is searched for in each video's sound, which the form says beside the boxes; a button fills the boxes from the video check's found times), the field of view of each camera that has no iPhone lens data, the sync signal (clap or chirp), and the calibration (make a new one, or reuse one). Each render remembers its settings and shows them with its results. The next render's form starts from the last render's settings.
4. **Rerun with the other smoother.** A button on a finished render starts a new render with the same settings and the other smoother.
5. **Camera order.** While a motion has no renders, its cameras can be put in order; the first is the reference camera and is labelled so.
6. **Chirp sync.** The motion page has a play button for the sync sound, and a download of the sound file (the half-second sweep the pipeline listens for), to be played once from one speaker while every camera records. With "chirp" chosen, the video check and the render look for it instead of a clap.
7. **Reuse a calibration.** A render can reuse the calibration of any of the user's earlier finished renders with the same number of cameras and the same video sizes camera by camera, instead of making its own, with a warning that the cameras must not have moved since.
8. **Compare runs (#240).** With two or more finished renders of a motion, a table on the motion page above the results shows one row per render: pose model, smoother, the at-a-glance numbers (worst calibration error, mean triangulation error, bone length spread, joints missing, upright frames) each graded as on the results, and the time taken. Clicking a row opens that render's results.
9. **Timeline marks (#241).** The quality timeline marks stretches where a joint had no position, or where one camera disagreed with the others by more than the bad line (10 px), each with a short sentence (which joint or camera, from when to when, how bad). Clicking a mark jumps playback there and picks that joint (and camera, in the 2D view).

Build order is the list order, so that if time runs out it is the last items (compare runs, timeline marks) that wait.

## Out of scope

A quick rerun that reuses the saved stages of an earlier render (the rerun in item 4 is a full render, about 3.5 minutes for two 25-second videos); starting several renders at once from a settings grid (the desktop's settings matrix); per-section smoothing; FBX and glTF export; manual editing; live streaming changes; a Rig tab.

## Decided (Gianni's words, dated)

- 2026-11-28: "1 c" (all nine items above before 1 December).
- 2026-11-28: "3 yes the cost is fine no matter what we pick".
- 2026-11-28, layout: "1a 2a 3a and make sure to include a note that default is to search for clap times. 4a 5a 6a 7a but can you delete even renders that did pass? I feel like the user should be able to delete anything." (settings closed under "More settings"; three plain clap loudness choices; clap time boxes, empty by default meaning search the sound, filled from the video check on a button; calibrations reusable across motions with matching cameras and a warning; play button plus download for the sync sound; compare table on the motion page; failed and cancelled renders deletable, and more per question 8.)
- 2026-11-02 (#128): "add a way to delete failed versions (a server route and a Delete button on failed versions). Once no versions remain, the existing rule unlocks the recordings by itself."
- From `SPEC.md`, standing: colours sky blue, yellow, vermillion; good under 3 px, so-so 3 to 10, bad over 10; no Rig tab; results inside the motion page.

## Open questions

Questions 1 to 7 of the first draft are answered (see Decided).

8. (Answered 2026-11-28, "1a".) How far deleting goes: A, everything a user owns: any render that is not running (a running one is cancelled first), a motion with its renders, a recording (refused, with the motions named, while a motion with renders uses it), and a project (its motions stay); each asks for confirmation first (recommended). B, renders only, any that is not running. C, failed and cancelled renders only.

## Done checks (each passes or fails by looking)

Fixes
1. A failed or cancelled render shows a Delete button; after confirming, it is gone from the list. When it was the motion's only render, the recordings can be changed again. A running render has no Delete button. (Finished renders, motions, recordings and projects follow question 8.)
2. A render whose log or failure message would have named a command-line option (`--resume`, `--sync`, `--recalibrate`, `--height-m`, `--clap-threshold`) shows website words instead; no message on the site contains "--".

Settings
3. Before rendering, "More settings" (closed at first) offers the smoother, clap loudness, clap times per camera, field of view (only for cameras without iPhone lens data), sync signal and calibration. Rendering with the Butterworth smoother and a quieter clap produces a render whose results list those settings.
4. A take whose clap is too quiet at "Normal" renders once "Quiet" or "Very quiet" is chosen (or the video check finds the clap with it).
5. With every clap time box empty (the default, and the form says so), the clap is found from the sound as today. Typed clap times are used: the render's log says the clap times were given, and the results' sync numbers match the typed times.
6. The next render's form opens with the last render's settings.
7. On a finished render, "Rerun with Butterworth" (or "with Savitzky-Golay") starts a new render whose settings differ only in the smoother.

Camera order
8. On a motion with no renders, a camera can be moved up or down with the mouse and the keyboard; the first is labelled "reference". The next render uses that order (the 2D view and the at-a-glance camera names follow it). With a render present, the order is locked like the recordings.

Chirp
9. The motion page plays the sync sound and offers it as a download. With "chirp" chosen, the video check reports where the chirp starts in each video, and the render syncs on it.

Calibration
10. Choosing an earlier render's calibration makes a render whose log says the calibration was reused, and whose calibration numbers equal the earlier render's. A render whose cameras do not match (count or video sizes) is not offered.

Compare and marks
11. With two or more finished renders, the compare table shows one row each with the listed numbers and grades; clicking a row opens that render.
12. A take with a lost joint shows a mark over that stretch on the quality timeline with its sentence; clicking it moves playback there and picks the joint. With three or more cameras, a camera that disagrees by more than 10 px gets its own mark, and clicking it also picks the camera in the 2D view; with two cameras the mark says the two disagreed, since the pipeline cannot tell which one is off.

Keeps working
13. Everything in `SPEC.md`'s done checks still passes; a render started with no settings changed gives the same results as before this wave.
