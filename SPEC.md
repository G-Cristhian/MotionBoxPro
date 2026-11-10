# SPEC: take results view on the website

Written 10 November 2026 from Gianni's answers; he cleared it for the architecture plans ("Ready for drafting", 10 November 2026). Both build arms start from this file.

## What and why

After the pipeline processes a take, the website should show a results view like the desktop tester's preview: the skeleton playing in 3D, plus where each camera stood and how well each joint was captured, moment by moment. Today the website's viewer shows the motion but neither the cameras nor how trustworthy each joint is, so a user cannot tell a good take from a bad one by looking.

A note on the word "accuracy": with real footage there is no true answer to compare against, so the view shows how well the cameras agreed about each joint. The repo already uses this approach for its quality numbers (`backend/mocap_pipeline/metrics.py`, top comment).

## Who uses it

Someone who has uploaded a take (one video per phone) and wants to know whether it is good enough to use, and if not, which camera or which body part let it down.

## Decided (Gianni, 9 to 10 November 2026)

- The slice is the preview window: "Specifically the preview window of the desktop gui. I want that to work and look good."
- What is missing today: "It doesn't show the positions of the cameras, or the accuracy of the captured limbs/joints. I want the color of the limbs in preview to change, and possibly another panel that's a breakdown of accuracy per joint per frame so it's easy to see the differences."
- Where: a new results view for each take (answer "B").
- Extras: joint dots with left and right told apart, camera positions in the scene, bad joints marked, and otherwise match the desktop preview ("A b c e basically").
- The skeleton is drawn from the skeleton animation file, `out3d.bvh` (answer "a").
- Limb colour comes from how far each joint is off, in pixels, when the 3D joint is projected back into each camera's picture (reprojection error), per joint per frame; a joint no camera saw (filled in by the pipeline) is its own state. Answer "1A", 10 November 2026.
- Colour cut-offs: good under 3 px, so-so 3 to 10 px, bad over 10 px. "3 approved as listed", 10 November 2026.
- Left and right: option B, quality colours everywhere and side shown by dot shape (filled dots left, rings right, diamonds for the centre line). "B tentatively. We will probably change the design later." 10 November 2026. So the look must stay cheap to change.
- Playback keys, active only while the viewer or panel has focus: K or Space play and pause; J and L jump back and forward 10 seconds; Comma and Period step one frame back and forward; arrow keys move between cells in the quality panel, and on the time bar jump 5 seconds. "Keys are good", then the corrected set "Keys ok", 10 November 2026 (J and L mean a 10-second jump on YouTube, so they do not step frames; see the notebook's shortcut-conventions, Media playback).
- Quality colours: good is sky blue `#56B4E9`, so-so is yellow `#F0E442`, bad is vermillion `#D55E00` (the colour-blind-safe Okabe-Ito hues; blue rather than green so that good and bad also differ in lightness, 1.68:1 instead of 1.13:1). "3 sky blue", 10 November 2026.
- Database: no new database field and no migration for now. "2 hold off", 10 November 2026. Build every part that does not need one; for the per-frame quality data, build the pipeline side and the website side against a sample file, and stop before storing it in Django. Report what is left.
- Two build arms, each from its own plan: "1. Both", 10 November 2026.
- Checks during the build: two Opus agents and one Fable agent per check step; maybe one Opus and one Fable later "if our results prove it". "I think the diversity of models is more important."

- Follow-up, after comparing the two builds (chat "03 CS472_Mocap: take view, compare the two arms", 10 November 2026):
  - "Keep the database field on hold indefinitely".
  - Arm O (the Opus-plan build, branch `ai/take-preview-build-opus`) goes forward, and arm F's whole-take table is added to it: "1 A".
  - Per-frame quality is stored as a file beside each version's outputs, with no schema change: "2 B". This replaces "stop before storing it in Django" above, for the per-frame data only; still no new field and no migration.
  - Checks from now on: one Opus and one Fable checker on each scan: "3 A" (notebook `tools/cost-and-models.md`, "Two checkers, one of them Fable", applied 10 November 2026).

## Out of scope (later steps, in Gianni's order)

1. Saying in words which cameras and which joints were bad. This view shows it; the written verdict comes next.
2. Advice on where to move a camera. (The repo already has `backend/mocap_pipeline/placement/`, to be read when that step starts.)
3. Recording, uploading and editing takes; the motion page's existing viewer.

## Done checks (each one passes or fails by looking)

1. Opening a finished take's results view shows its skeleton standing on a floor grid and playing. Dragging rotates the view, the wheel zooms, and play, pause and a time bar work, as in the desktop preview.
2. Every camera of the take appears in the scene where it stood, pointing the way it faced, with its name. On a take whose layout is known (the synthetic test scene, or a real take with a photo of the setup), the positions match.
3. A camera whose calibration was poor stands out from the others, using the repo's existing threshold (`docs/procedures/processing-a-take.md`: under 3 px is good).
4. The limbs change colour during playback as the quality of their joints changes. Moments where no camera saw a joint and the pipeline filled it in look clearly different from moments with poor data.
5. Joint dots tell left from right.
6. A legend says what every colour means, with the numbers behind it.
7. A panel shows every joint against time, coloured the same way as the limbs. A line marks the current moment and moves with playback, and clicking anywhere on the panel jumps the 3D view to that joint and moment.
8. Colour is never the only signal: hovering or focusing a cell or a limb shows its number, and the colours stay distinguishable under a colour-blindness simulator.
9. The view works from the keyboard (play, pause, step, move through the panel), with shortcuts that follow the notebook's shortcut conventions, and meets WCAG 2.2 AA.
10. Each problem state shows a clear message instead of a blank or broken view: the take is still processing, the take failed, the server cannot be reached, the camera data is missing (skeleton still shown), the quality data is missing (skeleton shown in a neutral colour).
11. The view stays usable on a phone-width screen.
12. Playback stays smooth (no visible stutter) on a take of at least one minute.

### Done checks for the follow-up (quality file and whole-take table)

13. A take rendered through the website after this change shows checks 4 and 7 (limb colours and the panel) with no development setting: the per-frame quality comes from the server.
14. Under the panel, a whole-take table lists every joint with its share of good, so-so, bad and filled-in frames, and links that jump to that joint's largest error and its longest gap.
15. A version rendered before this change, or whose quality file is missing, still opens: neutral skeleton, cameras, and a message saying why there are no colours (check 10). If the whole-take summary exists, the table still shows.
16. Deleting a version or a motion also removes its quality file.

## Open questions (answers go under "Decided")

- Q4. Where the results view is reached from in the website. Default until he says otherwise: its own address per take, linked from wherever finished takes are listed.
