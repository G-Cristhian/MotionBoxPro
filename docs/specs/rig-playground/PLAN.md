# PLAN: Playground tab

## Changes

- `frontend/src/features/playground/boneMap.ts`: matches body parts to bones by name, then by shape; reads a VRM file's own bone list.
- `frontend/src/features/playground/retarget.ts`: copies each part's turn from rest, after facing, straightening (A-pose to the take's T-pose) and scale.
- `frontend/src/features/playground/take.ts`: a .bvh as a playable take (keyframes sampled directly, see Changes during the build).
- `frontend/src/features/playground/loadRig.ts`: opens .glb, .gltf, .vrm, .fbx; Draco and meshopt compressed files; puts the character at rest on the floor.
- `frontend/src/features/playground/PlaygroundPage.tsx`, `PlaygroundScene.tsx`, `playground.css`: the page.
- `frontend/src/app/routes.tsx`, `components/layout/TopNav.tsx`, `components/layout/shortcuts.ts`: the route (loaded on demand), the tab, the keys in the help list.
- `frontend/public/draco/`: the Draco decoder from three.js, so compressed files open offline.
- `frontend/public/samples/characters/`: the sample characters and `CREDITS.md`.

## Tests

- `test/boneMap.test.ts`: the pipeline's own names, Mixamo, Unreal/Quaternius, VRoid, a rig whose legs hang from a body bone, a skeleton with nothing recognisable, VRM 1.0 and 0.x bone lists.
- `test/retarget.test.ts`: floor and start, scale, A-pose straightened, a turned bone turns the same part, whole-body turn, a character facing -Z, hips moving and standing on the floor, the clip playing, a detached foot carried with its shin, a paused take re-posing after a rest reset.
- `test/shortcuts.test.ts`: the playground lists the take player's keys.
- Browser run with screenshots of each done check (sample characters, a dropped Mixamo file, the bone panel, a wrong file, phone width).

## Risks

- Characters with unusual rigs (control bones, IK targets) may look odd: the robot sample shows it. The bone panel is the way out.
- Very large characters may play slowly on a laptop.

## Changes during the build

- 30 November 2026: the take is no longer played through three's AnimationMixer. A mixer writes a bone only when its value changed since its last write, so after the skeleton was put back at rest to match a new character, a paused take stayed in its rest pose. Keyframes are now sampled and written directly (test: "a paused take re-poses after its skeleton was put back at rest").
- 30 November 2026: the recorded sample take plays first; the synthetic walk barely moves the legs.
- 30 November 2026, after the scan (Sonnet at xhigh, checked by Opus and Fable; reports in the session work folder), all 17 findings fixed, each with a test that fails on the code before the fix:
  - Characters under a turned or scaled Armature no longer come in lying down: the bind pose is rebuilt against each bone's real parent instead of three's Skeleton.pose() (test/loadRig.test.ts).
  - A-pose characters' hands follow their straightened forearms; feet and head keep their rest.
  - Rigify's two-segment limbs start at the first segment; two-neck rigs (UE5, CMU) keep both necks out of the spine.
  - Z-up takes stand on the floor (floor and start measured along the take's own up); ":" joint names find their floor (keyframes sampled directly, no AnimationMixer); "nan" takes and cut-short files get plain messages.
  - Names as three's loaders rename them ("mixamorig1Hips", "thighl"), CMU ASF names (lfemur) and unknown prefix words ("Character1_") match.
  - The character is lifted by its ankle height so shoes stay on the floor.
  - Page: replaced characters free their graphics memory; Space ticks the follow checkbox; the size limit is checked before reading; "Opening ..." is announced and failures only once; files dropped anywhere on the page open; clearing a required bone leaves the character at rest.
- 30 November 2026, from the Opus check of the fix commit: a leg of two same-named bones (Blender's extrude names, Leg.L then Leg.L.001) is thigh then shin again, not hips then thigh (the Rigify run rule now needs a thigh above the run); sample download failures keep their own message; the screen-reader status no longer keeps saying "Opening" after a failure.
