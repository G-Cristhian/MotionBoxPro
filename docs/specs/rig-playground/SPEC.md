# SPEC: Playground tab (drop a character, watch a take move it)

Written 30 November 2026 from Gianni's answers in chat "01 CS472_Mocap: rig playground", for the 1 December 2026 presentation.

## What and why

A tab on the website where you drag a rigged character onto a 3D view and see a take's motion (.bvh) play on it. Gianni, 30 November 2026: "I think it would be cool to map the BVH to a rig in a playground tab on the website. Just drag and drop a rig to see what the motion looks like." It shows what the pipeline's output can do beyond a stick figure, without Blender.

## Who uses it

A logged-in user of the site, and people watching a demo of it.

## Decided (Gianni, 30 November 2026)

- Go ahead, built today: "1 yes".
- Our own bone matcher, no new package: "2 a".
- Logged-in users, as a top-bar tab like the others: "3 a".
- A free (CC0) sample character ships with the site, after its licence is checked: "4 a (show me what it looks like first)". Screenshots go to Gianni before anything is pushed.
- The Mixamo X Bot is not shipped (a copy of Adobe's Mixamo FAQ forbids "Any type of free distribution of character or animation raw files"); it stays a personal test file: "1a".
- All 17 scan findings fixed on this branch; a bone matching panel for the take side goes to a GitHub issue: "1 a 2 yes".
- Samples: both Quaternius superheroes, not the robot (its feet are separate control bones, so its legs bunch up): "1A", and on the look: "2 yes it looks great!"; Gianni will test further at home.

## Out of scope

- Fingers, toes and face: the pipeline's skeleton has none.
- Exporting the character with the motion (FBX or glTF out).
- Characters that need separate side files (a .gltf with its own .bin and textures).

## Done checks

1. A Playground tab sits in the top bar; the page plays a sample character with a sample take, with no files needed.
2. Dropping a rigged .glb, .gltf (one file), .vrm or .fbx character, or picking one with the file button, swaps it in and it moves with the take. Mixamo, Unreal-style (Quaternius), VRoid and Blender .L/.R names match on their own.
3. A take can be a sample, one of your finished motions, or a dropped .bvh.
4. Play, pause, frame steps, time bar, speed; the take's own skeleton beside the character, over it, or hidden; the camera can follow the character.
5. A bone matching panel shows which character bone each body part moves; any can be changed from a list, and the automatic matches restored.
6. A wrong file, a character with no skeleton, a .gltf needing side files, or a file too big gives a plain message, never a crash.
7. Keyboard: the take player's keys (K or Space, J and L, comma and period) while the player has focus; view buttons do what dragging does (WCAG 2.2, 2.5.7). Text contrast meets WCAG 2.2 AA.
8. Nothing is uploaded: files are read in the browser.
