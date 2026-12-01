import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent, KeyboardEvent } from 'react'
import type { Object3D } from 'three'
import { useSettings } from '@/app/SettingsProvider'
import { ApiError } from '@/lib/django'
import { getMotion, listMotions, loadVersionBvhText } from '@/lib/motions'
import { Transport } from '@/features/results/Transport'
import { ViewButtons } from '@/features/results/ViewButtons'
import { createPlayback } from '@/features/results/playback'
import type { Playback } from '@/features/results/playback'
import { playbackKey } from '@/features/results/playbackKeys'
import type { KeyTarget } from '@/features/results/playbackKeys'
import { hasWebGL, SceneErrorBoundary } from '@/features/results/sceneSupport'
import type { ViewControls } from '@/features/results/sceneSupport'
import { matchBones, missingRequired, SLOT_LABEL, SLOTS } from './boneMap'
import type { BoneMap, Slot } from './boneMap'
import { disposeRig, extensionOf, isRigFile, loadRig, MAX_RIG_BYTES, RigError } from './loadRig'
import type { LoadedRig } from './loadRig'
import { createRetarget, snapshotPose } from './retarget'
import type { PoseSnapshot, Retarget } from './retarget'
import { MAX_BVH_BYTES, parseTake, TakeError } from './take'
import type { Take } from './take'
import type { SkeletonView } from './PlaygroundScene'
import '@/features/results/results.css'
import './playground.css'

const PlaygroundScene = lazy(() => import('./PlaygroundScene').then((m) => ({ default: m.PlaygroundScene })))

const BASE = import.meta.env.BASE_URL

/** Characters that ship with the site (public/samples/characters, credits in CREDITS.md there). */
const SAMPLE_CHARACTERS = [
  { id: 'sample:superhero-female', label: 'Superhero, female', file: 'superhero-female.glb' },
  { id: 'sample:superhero-male', label: 'Superhero, male', file: 'superhero-male.glb' },
] as const

/** Takes that ship with the site (public/samples). */
const SAMPLE_TAKES = [
  // first, so it plays on arrival: a real take from the pipeline moves far more than the synthetic walk
  { id: 'sample:take', label: 'Sample: recorded take', file: 'sample_take.bvh' },
  { id: 'sample:walk', label: 'Sample: walking (synthetic)', file: 'synthetic_walk.bvh' },
] as const

const SPEEDS = [0.25, 0.5, 1, 1.5, 2] as const

type Loadable<T> = { kind: 'idle' } | { kind: 'loading'; what: string } | { kind: 'ready'; value: T } | { kind: 'failed'; message: string }

interface YourTake {
  id: string
  name: string
}

function keyTarget(target: EventTarget): KeyTarget | null {
  // a checkbox, like a button, ticks itself on Space ("Follow the character" must stay switchable by keyboard)
  if (target instanceof HTMLButtonElement || (target instanceof HTMLInputElement && target.type === 'checkbox')) return 'button'
  if (target instanceof HTMLInputElement && target.type === 'range') return 'range'
  // a drop-down or a text box keeps its own keys (letters pick options there)
  if (target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) return null
  if (target instanceof HTMLInputElement && target.type !== 'checkbox') return null
  return 'other'
}

function readError(err: unknown): string {
  // our own messages, and the server's (already in plain words); never a library's internal error text
  if (err instanceof RigError || err instanceof TakeError || err instanceof ApiError) return err.message
  return 'Something went wrong while opening the file. Try again, or try another file.'
}

/** Puts both skeletons back at rest and joins them; null when the character lacks what a take needs. */
function connect(take: Take, rig: LoadedRig, rest: PoseSnapshot, map: BoneMap<Object3D>): Retarget | null {
  take.rest.restore()
  take.holder.updateMatrixWorld(true)
  rest.restore()
  rig.root.updateMatrixWorld(true)
  // a character that cannot move stands at rest under the message, not frozen mid-step
  if (missingRequired(map).length) return null
  return createRetarget({
    sourceRoot: take.root,
    sourceBones: take.map,
    sourceExtent: take.extent,
    targetRoot: rig.root,
    targetBones: map,
    targetGroundY: rig.groundY,
  })
}

/**
 * The playground: drop a character (rigged .glb, .gltf, .vrm or .fbx) and watch a take move it. The take
 * is a sample, one of your finished motions, or a dropped .bvh. Nothing is uploaded; files are read in the
 * browser (docs/specs/rig-playground/SPEC.md).
 */
export function PlaygroundPage() {
  const { theme } = useSettings()
  const webgl = useMemo(hasWebGL, [])
  const controlsRef = useRef<ViewControls | null>(null)

  const [rigState, setRigState] = useState<Loadable<{ rig: LoadedRig; rest: PoseSnapshot; source: string }>>({ kind: 'idle' })
  const [takeState, setTakeState] = useState<Loadable<{ take: Take; source: string }>>({ kind: 'idle' })
  // the last character and take that opened, kept while a new one loads or fails
  const [rig, setRig] = useState<{ rig: LoadedRig; rest: PoseSnapshot; source: string } | null>(null)
  const [take, setTake] = useState<{ take: Take; source: string } | null>(null)
  const [rigProblem, setRigProblem] = useState<string | null>(null)
  const [takeProblem, setTakeProblem] = useState<string | null>(null)
  const [overrides, setOverrides] = useState<Partial<Record<Slot, string | null>>>({})
  const [speed, setSpeed] = useState(1)
  const [skeletonView, setSkeletonView] = useState<SkeletonView>('beside')
  const [follow, setFollow] = useState(true)
  const [dragging, setDragging] = useState(false)
  const [sceneCrashed, setSceneCrashed] = useState(false)
  const [yourTakes, setYourTakes] = useState<Loadable<YourTake[]>>({ kind: 'loading', what: 'your takes' })
  const [announce, setAnnounce] = useState('')
  const rigRequest = useRef(0)
  const takeRequest = useRef(0)

  // ---- opening characters ----
  const openRig = useCallback(async (fileName: string, name: string, source: string, read: () => Promise<ArrayBuffer>) => {
    const request = ++rigRequest.current
    setRigState({ kind: 'loading', what: name })
    setRigProblem(null)
    setAnnounce(`Opening ${name}…`)
    try {
      const data = await read()
      const loaded = await loadRig(fileName, data, name)
      // a newer choice overtook this one: it is never shown, so its graphics memory is freed now
      if (request !== rigRequest.current) return disposeRig(loaded.root)
      const value = { rig: loaded, rest: snapshotPose(loaded.bones), source }
      setRig(value)
      setOverrides({})
      setRigState({ kind: 'ready', value })
    } catch (err) {
      if (request !== rigRequest.current) return
      const message = readError(err)
      setRigProblem(message)
      setRigState({ kind: 'failed', message })
    }
  }, [])

  const openSampleRig = useCallback(
    (id: string) => {
      const sample = SAMPLE_CHARACTERS.find((s) => s.id === id)
      if (!sample) return
      void openRig(sample.file, sample.label, id, async () => {
        const response = await fetch(`${BASE}samples/characters/${sample.file}`)
        if (!response.ok) throw new RigError(`The sample character could not be downloaded (${response.status}). Check the connection and pick it again.`)
        return response.arrayBuffer()
      })
    },
    [openRig],
  )

  // ---- opening takes ----
  const openTake = useCallback(async (name: string, source: string, read: () => Promise<string>) => {
    const request = ++takeRequest.current
    setTakeState({ kind: 'loading', what: name })
    setTakeProblem(null)
    setAnnounce(`Opening ${name}…`)
    try {
      const text = await read()
      const parsed = parseTake(name, text)
      if (request !== takeRequest.current) return parsed.dispose()
      const value = { take: parsed, source }
      setTake((old) => {
        old?.take.dispose()
        return value
      })
      setTakeState({ kind: 'ready', value })
    } catch (err) {
      if (request !== takeRequest.current) return
      const message = readError(err)
      setTakeProblem(message)
      setTakeState({ kind: 'failed', message })
    }
  }, [])

  const openSampleTake = useCallback(
    (id: string) => {
      const sample = SAMPLE_TAKES.find((s) => s.id === id)
      if (!sample) return
      void openTake(sample.label.replace('Sample: ', 'Sample take: '), id, async () => {
        const response = await fetch(`${BASE}samples/${sample.file}`)
        if (!response.ok) throw new TakeError(`The sample take could not be downloaded (${response.status}). Check the connection and pick it again.`)
        return response.text()
      })
    },
    [openTake],
  )

  const openYourTake = useCallback(
    (motion: YourTake) => {
      void openTake(motion.name, `motion:${motion.id}`, async () => {
        const full = await getMotion(motion.id)
        const done = full.versions.filter((v) => v.status === 'done').sort((a, b) => b.number - a.number)
        if (!done.length) throw new TakeError(`${motion.name} has no finished version to play yet.`)
        return loadVersionBvhText(motion.id, done[0].number)
      })
    },
    [openTake],
  )

  // the starting pair: a sample character doing the sample walk
  useEffect(() => {
    openSampleRig(SAMPLE_CHARACTERS[0].id)
    openSampleTake(SAMPLE_TAKES[0].id)
  }, [openSampleRig, openSampleTake])

  // your finished motions, for the take list
  useEffect(() => {
    let live = true
    listMotions()
      .then((motions) => {
        if (live) setYourTakes({ kind: 'ready', value: motions.filter((m) => m.status === 'done').map((m) => ({ id: m.id, name: m.name })) })
      })
      .catch((err: unknown) => {
        if (live) setYourTakes({ kind: 'failed', message: readError(err) })
      })
    return () => {
      live = false
    }
  }, [])

  // ---- files from the computer ----
  const openFiles = useCallback(
    (files: FileList | File[]) => {
      const list = Array.from(files)
      if (!list.length) return
      const character = list.find((f) => isRigFile(f.name))
      const bvh = list.find((f) => extensionOf(f.name) === '.bvh')
      if (character) {
        // checked before reading: a huge file would otherwise be read whole into memory first
        if (character.size > MAX_RIG_BYTES) setRigProblem(`${character.name} is ${Math.round(character.size / 1048576)} MB. The playground opens characters up to 150 MB.`)
        else void openRig(character.name, character.name, `file:${character.name}`, () => character.arrayBuffer())
      }
      if (bvh) {
        if (bvh.size > MAX_BVH_BYTES) setTakeProblem(`${bvh.name} is ${Math.round(bvh.size / 1048576)} MB. The playground opens takes up to 200 MB.`)
        else void openTake(bvh.name, `file:${bvh.name}`, () => bvh.text())
      }
      if (!character && !bvh) {
        setRigProblem(`${list[0].name} is not a file the playground opens. Drop a character (.glb, .gltf, .vrm or .fbx) or a take (.bvh).`)
      }
    },
    [openRig, openTake],
  )

  // a file dropped anywhere on the page opens (the side panels are a natural place to drop it), and the browser
  // never leaves the page to show the file itself
  const openFilesRef = useRef(openFiles)
  openFilesRef.current = openFiles
  useEffect(() => {
    const over = (e: globalThis.DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    }
    const drop = (e: globalThis.DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      setDragging(false)
      openFilesRef.current(e.dataTransfer.files)
    }
    window.addEventListener('dragover', over)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragover', over)
      window.removeEventListener('drop', drop)
    }
  }, [])

  const onDragOver = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setDragging(true)
  }
  const onDragLeave = (e: DragEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
  }
  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) openFiles(e.target.files)
    // the same file can be picked again after a change on disk
    e.target.value = ''
  }

  // ---- freeing replaced characters ----
  // Each character is freed once it is no longer the one shown, or the page closes. The check runs a moment
  // later, so React's development double run of effects (StrictMode) never frees the character on screen.
  const shownRig = useRef<LoadedRig | null>(null)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    const current = rig?.rig ?? null
    shownRig.current = current
    return () => {
      if (!current) return
      setTimeout(() => {
        if (shownRig.current !== current || !mounted.current) disposeRig(current.root)
      }, 0)
    }
  }, [rig])

  // ---- matching and playing ----
  const autoMap = useMemo<BoneMap<Object3D>>(() => (rig ? rig.rig.named ?? matchBones(rig.rig.bones) : {}), [rig])
  const map = useMemo<BoneMap<Object3D>>(() => {
    if (!rig) return {}
    const out: BoneMap<Object3D> = { ...autoMap }
    for (const slot of SLOTS) {
      const choice = overrides[slot]
      if (choice === undefined) continue
      if (choice === null) delete out[slot]
      else {
        const bone = rig.rig.bones.find((b) => b.uuid === choice)
        if (bone) out[slot] = bone
      }
    }
    return out
  }, [rig, autoMap, overrides])

  const retarget = useMemo(() => (take && rig ? connect(take.take, rig.rig, rig.rest, map) : null), [take, rig, map])
  const missing = rig ? missingRequired(map) : []
  const matched = SLOTS.filter((s) => map[s]).length

  const playback = useMemo<Playback | null>(() => (take ? createPlayback({ frames: take.take.frames, fps: take.take.fps }) : null), [take])
  // a new take starts playing at once; the user can pause it
  useEffect(() => {
    playback?.play()
  }, [playback])

  useEffect(() => {
    if (rigState.kind === 'ready') {
      const r = rigState.value.rig
      setAnnounce(`${r.name} opened. ${SLOTS.filter((s) => (r.named ?? matchBones(r.bones))[s]).length} of ${SLOTS.length} body parts matched.`)
    }
    // a failure is read out by its alert, so it is not repeated here; the "Opening" text is cleared
    else if (rigState.kind === 'failed') setAnnounce('')
  }, [rigState])
  useEffect(() => {
    if (takeState.kind === 'ready') setAnnounce(`${takeState.value.take.name} is playing.`)
    else if (takeState.kind === 'failed') setAnnounce('')
  }, [takeState])

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!playback) return
    const target = keyTarget(e.target)
    if (!target) return
    const action = playbackKey(e, target)
    if (!action) return
    e.preventDefault()
    if (action.kind === 'swallow') return
    if (action.kind === 'toggle') playback.toggle()
    else if (action.kind === 'jump') playback.jump(action.seconds)
    else playback.step(action.frames)
  }

  const rigChoice = rig?.source ?? ''
  const takeChoice = take?.source ?? ''
  const loadingText =
    rigState.kind === 'loading' ? `Opening ${rigState.what}…` : takeState.kind === 'loading' ? `Opening ${takeState.what}…` : null

  return (
    <div className="results playground">
      <h1 className="results__title">Playground</h1>
      <p className="page-sub playground__intro">
        Drop a character onto the view and watch a take move it. Rigged <span className="mono">.glb</span>, <span className="mono">.gltf</span>,{' '}
        <span className="mono">.vrm</span> and <span className="mono">.fbx</span> characters work (Mixamo, Ready Player Me, VRoid). Your files
        stay on this computer; nothing is uploaded.
      </p>

      <div className="results__layout playground__layout">
        <div className="results__viewer" onKeyDown={onKeyDown}>
          <div
            className={`results__scene playground__scene${dragging ? ' playground__scene--drag' : ''}`}
            onDragEnter={onDragOver}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
          >
            {!webgl ? (
              <div className="results__scene-message" role="alert">
                <p>This browser cannot draw 3D (WebGL is off or not supported), so the playground cannot show a character here.</p>
                <p>Try Chrome, Edge or Firefox with hardware acceleration on.</p>
              </div>
            ) : (
              <SceneErrorBoundary key={sceneCrashed ? 'crashed' : 'ok'} onCrash={() => setSceneCrashed(true)}>
                <Suspense
                  fallback={
                    <div className="results__scene-message" role="status">
                      Loading the 3D view…
                    </div>
                  }
                >
                  <div
                    className="results__canvaswrap"
                    tabIndex={0}
                    role="img"
                    aria-label={
                      rig && take
                        ? `3D view: ${rig.rig.name} moving to ${take.take.name}. Drag to turn, wheel or pinch to zoom, or use the view buttons. Space plays and pauses.`
                        : '3D view of the floor. A character appears here once one has opened.'
                    }
                  >
                    <PlaygroundScene
                      rig={rig?.rig ?? null}
                      take={take?.take ?? null}
                      retarget={retarget}
                      playback={playback}
                      speed={speed}
                      skeleton={skeletonView}
                      follow={follow}
                      theme={theme}
                      controlsRef={controlsRef}
                    />
                  </div>
                </Suspense>
              </SceneErrorBoundary>
            )}
            {webgl && !sceneCrashed && <ViewButtons controlsRef={controlsRef} />}
            {loadingText && (
              <div className="playground__busy" aria-hidden="true">
                {loadingText}
              </div>
            )}
            {dragging && (
              <div className="playground__dropzone" aria-hidden="true">
                <p>Drop a character (.glb, .gltf, .vrm, .fbx) or a take (.bvh)</p>
              </div>
            )}
          </div>
          {playback ? <Transport playback={playback} /> : <p className="playground__hint">The take's controls appear once a take has opened.</p>}
          <div className="playground__options">
            <label className="playground__option">
              Speed
              <select className="select playground__select" value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
                {SPEEDS.map((s) => (
                  <option key={s} value={s}>
                    {s === 1 ? 'Normal' : `${s}×`}
                  </option>
                ))}
              </select>
            </label>
            <label className="playground__option">
              Take's skeleton
              <select className="select playground__select" value={skeletonView} onChange={(e) => setSkeletonView(e.target.value as SkeletonView)}>
                <option value="beside">Beside the character</option>
                <option value="over">Over the character</option>
                <option value="hidden">Hidden</option>
              </select>
            </label>
            <label className="check playground__option">
              <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
              Follow the character
            </label>
          </div>
          <p className="sr-only" role="status" aria-live="polite">
            {announce}
          </p>
        </div>

        <aside className="playground__side" aria-label="Character and take">
          <section className="playground__panel" aria-labelledby="pg-character">
            <h2 id="pg-character" className="playground__h2">
              Character
            </h2>
            <label className="field playground__field">
              <span className="field__label">Sample characters</span>
              <select
                className="select"
                value={SAMPLE_CHARACTERS.some((s) => s.id === rigChoice) ? rigChoice : ''}
                onChange={(e) => openSampleRig(e.target.value)}
              >
                {!SAMPLE_CHARACTERS.some((s) => s.id === rigChoice) && <option value="">{rig ? `Your file: ${rig.rig.name}` : 'Choose…'}</option>}
                {SAMPLE_CHARACTERS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="btn btn--ghost btn--sm playground__pick">
              Open a character file…
              <input className="sr-only" type="file" accept=".glb,.gltf,.vrm,.fbx" onChange={onPick} />
            </label>
            {rig && (
              <p className="playground__meta">
                {rig.rig.name}: {rig.rig.height.toFixed(2)} m tall, {rig.rig.bones.length} bones
                {rig.rig.named ? ', bones named by its VRM file' : ''}.
                {rig.rig.rescaled ? " Its file's units looked off, so it was resized to 1.7 m." : ''}
              </p>
            )}
            {rigProblem && (
              <div className="results__notice results__notice--problem playground__notice" role="alert">
                <p>{rigProblem}</p>
              </div>
            )}
          </section>

          <section className="playground__panel" aria-labelledby="pg-take">
            <h2 id="pg-take" className="playground__h2">
              Take
            </h2>
            <label className="field playground__field">
              <span className="field__label">Play this take</span>
              <select
                className="select"
                value={takeChoice.startsWith('file:') ? '' : takeChoice}
                onChange={(e) => {
                  const value = e.target.value
                  if (value.startsWith('sample:')) openSampleTake(value)
                  else if (value.startsWith('motion:') && yourTakes.kind === 'ready') {
                    const motion = yourTakes.value.find((m) => `motion:${m.id}` === value)
                    if (motion) openYourTake(motion)
                  }
                }}
              >
                {takeChoice.startsWith('file:') && <option value="">Your file: {take?.take.name}</option>}
                <optgroup label="Samples">
                  {SAMPLE_TAKES.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </optgroup>
                {yourTakes.kind === 'ready' && yourTakes.value.length > 0 && (
                  <optgroup label="Your motions">
                    {yourTakes.value.map((m) => (
                      <option key={m.id} value={`motion:${m.id}`}>
                        {m.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
            <p className="playground__meta">
              {yourTakes.kind === 'loading' && 'Looking for your finished motions…'}
              {yourTakes.kind === 'ready' && yourTakes.value.length === 0 && 'Your motions appear here once one has finished rendering.'}
              {yourTakes.kind === 'failed' && `Your motions could not be listed: ${yourTakes.message}`}
            </p>
            <label className="btn btn--ghost btn--sm playground__pick">
              Open a .bvh file…
              <input className="sr-only" type="file" accept=".bvh" onChange={onPick} />
            </label>
            {take && (
              <p className="playground__meta">
                {take.take.name}: {(take.take.frames / take.take.fps).toFixed(1)} s at {Math.round(take.take.fps)} fps.
              </p>
            )}
            {takeProblem && (
              <div className="results__notice results__notice--problem playground__notice" role="alert">
                <p>{takeProblem}</p>
              </div>
            )}
          </section>

          {rig && (
            <section className="playground__panel" aria-labelledby="pg-bones">
              <details className="playground__bones" open={missing.length > 0 || undefined}>
                <summary>
                  <h2 id="pg-bones" className="playground__h2 playground__h2--inline">
                    Bone matching
                  </h2>{' '}
                  <span className="playground__count">
                    {matched} of {SLOTS.length} body parts found
                  </span>
                </summary>
                {missing.length > 0 && (
                  <div className="results__notice results__notice--problem playground__notice" role="alert">
                    <p>
                      The character cannot move yet: pick its {missing.map((s) => SLOT_LABEL[s].toLowerCase()).join(', ')} below.
                    </p>
                  </div>
                )}
                <p className="playground__meta">
                  Each body part of the take moves the character bone picked here. Fingers and toes stay still: the take has none.
                </p>
                <table className="playground__table">
                  <thead>
                    <tr>
                      <th scope="col">Body part</th>
                      <th scope="col">Character's bone</th>
                    </tr>
                  </thead>
                  <tbody>
                    {SLOTS.map((slot) => (
                      <tr key={slot}>
                        <th scope="row">
                          <label htmlFor={`pg-slot-${slot}`}>{SLOT_LABEL[slot]}</label>
                        </th>
                        <td>
                          <select
                            id={`pg-slot-${slot}`}
                            className="select playground__select"
                            value={map[slot]?.uuid ?? ''}
                            onChange={(e) => setOverrides((o) => ({ ...o, [slot]: e.target.value || null }))}
                          >
                            <option value="">(none)</option>
                            {rig.rig.bones.map((b, i) => (
                              <option key={b.uuid} value={b.uuid}>
                                {b.name || `Bone ${i + 1}`}
                              </option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {Object.keys(overrides).length > 0 && (
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => setOverrides({})}>
                    Go back to the automatic matches
                  </button>
                )}
              </details>
            </section>
          )}

          <p className="playground__credit">
            Sample characters: Universal Base Characters by Quaternius, CC0 (free to use).
          </p>
        </aside>
      </div>
    </div>
  )
}
