# Hybrid Mocap — frontend

The web app, grown from a React prototype of the screens in `refs/Hybrid-Mocap-Screens.pdf` (the Home
and Motion Library screens were dropped). `src/lib/data.ts` keeps only a mock camera list, used by the recording
page's unbuilt "new recording" view. Login, projects, motions, their versions
and recordings come from the Django API (`src/lib/auth.ts`, `projects.ts`, `motions.ts`,
`recordings.ts`), at `VITE_DJANGO_URL` or http://localhost:8000. The live-stream pages
talk to the FastAPI server (`src/lib/api.ts`), at `VITE_API_URL` or http://localhost:8000.

## Run it

```bash
cd frontend
npm install
npm run dev      # http://localhost:5173
```

Every page but the landing and sign-in ones needs the Django backend running first
([mac-setup.md](../docs/procedures/mac-setup.md) step 5). `/streaming` and `/stream/cam` also need
`backend/api.py`, on another port than Django's, with `VITE_API_URL` pointing at it. On Windows, in PowerShell
([windows-setup.md](../docs/procedures/windows-setup.md) step 5):

```
cd $HOME\CS472_Mocap\frontend
npm.cmd install
npm.cmd run dev
```

Other scripts: `npm run build` (production bundle into `dist/`), `npm run preview` (serve the
build), `npm run typecheck`. On Windows, type `npm.cmd` in place of `npm`.

## Screens

| Route | Deck page | What it covers |
| --- | --- | --- |
| `/` | — | Landing page for visitors; a logged-in user skips it. |
| `/login`, `/register`, `/forgot-password`, `/reset-password/:uid/:token` | — | Auth pages, against the Django accounts API. |
| `/streaming` | 4 | Live capture through the FastAPI server: setup, camera monitor grid or 3D view, a fewer-than-two-cameras alert. `Cameras` tab lists the connected cameras. |
| `/stream/cam` | — | The phone camera page the QR code opens; it streams the phone's camera to the FastAPI server. |
| `/sync-sound` | — | The sync sound's Play and Download without signing in, for a helper's phone used as the speaker (issue #259). |
| `/projects` | 5 | Leads to `/motions`: projects live inside the Motions page. |
| `/projects/:projectId` | — | The Motions page with that project picked: its description, Edit project, New motion, Delete project. |
| `/motions/:motionId` | 6 | Motion workspace: its cameras and performer, the render panel, versions, the 3D view, transport bar, and the Export panel. |
| `/motions` | — | Every motion, with the projects listed on the left (Motion Library, each project, New project). |
| `/recordings` | — | The user's recordings, with **Upload recording**. `/recordings/:recordingId` plays one. `/recordings/new` and `/record` redirect to `/recordings` (recording in the browser isn't built). |
| `/profile` | — | The user's plan (Silver or Gold), its limits and the storage used; switch plan. |
| `/settings/:section` | 8 | Settings: `accessibility`, the screen in the deck. Any other section opens it too. |

Every route except `/`, `/stream/cam`, `/sync-sound` and the auth pages needs a logged-in user. Anything not routed falls through to a friendly not-found page.

## 3D viewer (motion workspace)

The viewport on `/motions/:motionId` is a three.js scene (`src/features/viewer/`, via @react-three/fiber and drei):

- Plays the pipeline's skeleton animation (`.bvh`, read with three's BVHLoader) or its raw 3D joints
  (`out3d.json`, 33 MediaPipe landmarks), over a floor grid. Drag to orbit, scroll to zoom.
- Shows the chosen version's `.bvh` once that version has rendered, and its status until then.
  **Open .bvh / .json** (bottom right of the viewport) or drag a file onto it to play another take,
  e.g. `backend/output/out3d.bvh`, `backend/output/out3d.json`, or the test file
  `public/samples/sample_take.bvh` (made by `backend/mocap_pipeline` from simulated cameras).
- The transport bar plays, pauses and scrubs the file, and is off until a skeleton has loaded. Joints in a
  limb (`LIMBS`, `src/features/motions/limbs.ts`) share one colour, the picked limb is pink, and clicking a
  joint picks its limb. Accuracy per limb isn't measured yet, so the colours say nothing about quality.
- Joint colours live in `JOINT_COLORS` (`src/features/viewer/viewerState.ts`); joints outside every
  limb are grey. The old 2D `SkeletonViewport.tsx` is still in the tree but nothing imports it.
- Needs WebGL; without it the viewport shows a message instead of the scene.

## What is interactive

- Every nav link, card, breadcrumb and back link routes for real.
- **Streaming** — add and remove cameras (browser, server USB, phone by QR code, stream address), record
  and process a take, switch Quad / Split / Single layouts or the 3D view, dismiss the alert.
- **Motion workspace** — pick a version, click a joint in the viewport to highlight its limb,
  scrub and play the transport, add a recording, set the motion's performer (one for every camera) or a height, and download a
  finished version from the Export panel as BVH (centimetres), JSON or CSV (metres).
- **Settings → Accessibility**: theme (System, Light or Dark), text size, interface animation, sounds and
  one-letter shortcuts on or off are applied live to every screen and kept in `localStorage` as they change.
  “Freeze the 3D viewport” changes how the workspace viewport starts.
- **New project** creates a project through the Django API and opens it.

## Layout of the code

```
src/
  app/          router, app shell, auth guard, auth + settings + studio state providers
  components/   TopNav, shared UI (buttons live in CSS, cards, icons, modal)
  features/     one folder per screen: landing, auth, projects, motions, library (recordings list),
                recordings, streaming, settings; home holds the not-found page
  lib/          API clients: Django (auth, projects, motions, recordings, performers), api.ts
  lib/data.ts   a mock camera list (the unbuilt new-recording view)
  styles/       tokens.css (colours, radii, accessibility variables) + global.css
  types/        shared types
```

Colours, radii and the accessibility variables all live in `src/styles/tokens.css` — change the
brand there, not in the feature files. The app name is MotionBoxPro. It appears in the nav
(`src/components/layout/TopNav.tsx`), the auth pages, and the page title in `index.html`. The logo
mark is `LogoMark` in `src/components/ui/Icons.tsx`. The same design is saved as `public/logo.svg`
and `public/favicon.svg`.

## Not built yet

Recording from the browser on the recordings page; manual editing of a version; per-camera 2D views and
live streaming from the motion page (the live studio is `/streaming`); accuracy per limb; the keyboard
shortcuts the help menu lists.
