import { useEffect, useMemo, useRef } from 'react'
import type { MutableRefObject } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { OrbitControls } from '@react-three/drei'
import { Box3, PerspectiveCamera, SkeletonHelper, Vector3 } from 'three'
import { sceneBackground } from '@/features/results/appearance'
import type { SceneTheme } from '@/features/results/appearance'
import { frameBox, orbitAround, zoomBy } from '@/features/results/framing'
import type { Vec3 } from '@/features/results/framing'
import type { Playback } from '@/features/results/playback'
import type { ViewControls } from '@/features/results/sceneSupport'
import type { LoadedRig } from './loadRig'
import type { Retarget } from './retarget'
import type { Take } from './take'

/** Where the take's own skeleton is drawn: not at all, beside the character, or over it. */
export type SkeletonView = 'hidden' | 'beside' | 'over'

// the results view's floor grid, so the two 3D views look alike
const GRID = { dark: { main: 0x3a4250, cell: 0x242a33 }, light: { main: 0xb3b9c6, cell: 0xd9dde5 } } as const
// the take's skeleton lines: bright on the dark view, deep on the light one (both over 3:1 against it)
const SKELETON_COLOUR = { dark: 0x7fd4ff, light: 0x1f4fbf } as const
const FOV = 40
const MIN_DISTANCE = 0.3
const MAX_DISTANCE = 60

/**
 * The playground's 3D view: the character on the floor grid, moved by the take every animation frame,
 * and optionally the take's own skeleton beside it or over it. Drag to turn, wheel or pinch to zoom; the
 * view buttons do the same from the keyboard.
 */
export function PlaygroundScene({
  rig,
  take,
  retarget,
  playback,
  speed,
  skeleton,
  follow,
  theme,
  controlsRef,
}: {
  rig: LoadedRig | null
  take: Take | null
  /** null while the character cannot be moved (nothing to match yet) */
  retarget: Retarget | null
  playback: Playback | null
  /** 1 is real time */
  speed: number
  skeleton: SkeletonView
  /** the camera keeps the character in view as it walks */
  follow: boolean
  theme: SceneTheme
  controlsRef: MutableRefObject<ViewControls | null>
}) {
  return (
    <Canvas className="results__canvas" camera={{ fov: FOV, near: 0.03, far: 200 }} shadows={false}>
      <color attach="background" args={[sceneBackground(theme)]} />
      <hemisphereLight args={[0xffffff, 0x445566, 1.6]} />
      <directionalLight position={[2, 5, 4]} intensity={1.8} />
      <directionalLight position={[-3, 3, -4]} intensity={0.6} />
      <gridHelper key={theme} args={[8, 16, GRID[theme].main, GRID[theme].cell]} />
      <OrbitControls makeDefault enableDamping minDistance={MIN_DISTANCE} maxDistance={MAX_DISTANCE} />
      {rig && <primitive object={rig.root} />}
      {take && skeleton !== 'hidden' && <TakeSkeleton take={take} rig={rig} retarget={retarget} view={skeleton} theme={theme} />}
      <Driver take={take} retarget={retarget} playback={playback} speed={speed} follow={follow} rig={rig} />
      <Framing rig={rig} take={take} skeleton={skeleton} controlsRef={controlsRef} />
    </Canvas>
  )
}

/** Moves the clock, poses the take at its time, and poses the character from it, once per animation frame. */
function Driver({
  take,
  retarget,
  playback,
  speed,
  follow,
  rig,
}: {
  take: Take | null
  retarget: Retarget | null
  playback: Playback | null
  speed: number
  follow: boolean
  rig: LoadedRig | null
}) {
  const camera = useThree((s) => s.camera)
  const controls = useThree((s) => s.controls) as unknown as { target: Vector3; update(): void } | null
  const last = useRef<Vector3 | null>(null)
  const hips = retarget?.hipsBone ?? null
  useEffect(() => {
    last.current = null
  }, [rig, take])

  useFrame((_, delta) => {
    if (!take || !playback) return
    // a long pause (a background tab) must not jump the take on by minutes
    playback.advance(Math.min(delta, 0.1) * speed)
    take.setTime(playback.get().time)
    retarget?.apply()
    if (follow && hips && controls) {
      const now = new Vector3().setFromMatrixPosition(hips.matrixWorld)
      now.y = 0
      if (last.current) {
        const move = now.clone().sub(last.current)
        camera.position.add(move)
        controls.target.add(move)
        controls.update()
      }
      last.current = now
    } else {
      last.current = null
    }
  })
  return null
}

/** The take's own skeleton as lines, at the character's size, beside it or over it. */
function TakeSkeleton({
  take,
  rig,
  retarget,
  view,
  theme,
}: {
  take: Take
  rig: LoadedRig | null
  retarget: Retarget | null
  view: SkeletonView
  theme: SceneTheme
}) {
  const helper = useMemo(() => new SkeletonHelper(take.holder), [take])
  useEffect(() => () => helper.dispose(), [helper])
  useEffect(() => {
    const material = helper.material as unknown as { color: { setHex(h: number): void }; vertexColors: boolean; depthTest: boolean; needsUpdate: boolean; linewidth: number }
    material.vertexColors = false
    material.color.setHex(SKELETON_COLOUR[theme])
    // over the character it must show through the body
    material.depthTest = view !== 'over'
    material.needsUpdate = true
    helper.renderOrder = view === 'over' ? 10 : 0
  }, [helper, theme, view])

  // size and place the take: the character's size, starting beside it (or on it), facing its way
  useEffect(() => {
    const scale = retarget?.scale ?? (rig ? rig.height / 170 : 0.01)
    const holder = take.holder
    holder.scale.setScalar(scale)
    if (retarget) holder.quaternion.copy(retarget.facing)
    else holder.quaternion.identity()
    // the spot on the take's floor under its first frame's hips (in the take's own up, so a Z-up file works)
    const start = take.extent.origin.clone().multiplyScalar(scale).applyQuaternion(holder.quaternion)
    const width = rig ? new Box3().setFromObject(rig.root, true).getSize(new Vector3()).x : 0.6
    const side = view === 'beside' ? Math.max(width, 0.5) + 0.3 : 0
    holder.position.set(side - start.x, -start.y, -start.z)
    holder.updateMatrixWorld(true)
  }, [take, rig, retarget, view])

  return (
    <>
      <primitive object={take.holder} />
      <primitive object={helper} />
    </>
  )
}

/** Frames the character when it (or the take) changes, and gives the view buttons their handles. */
function Framing({
  rig,
  take,
  skeleton,
  controlsRef,
}: {
  rig: LoadedRig | null
  take: Take | null
  skeleton: SkeletonView
  controlsRef: MutableRefObject<ViewControls | null>
}) {
  const camera = useThree((s) => s.camera) as PerspectiveCamera
  const controls = useThree((s) => s.controls) as unknown as { target: Vector3; update(): void } | null

  useEffect(() => {
    const box = new Box3()
    if (rig) box.setFromObject(rig.root, true)
    if (box.isEmpty()) box.set(new Vector3(-0.4, 0, -0.4), new Vector3(0.4, 1.8, 0.4))
    // room for the skeleton beside the character
    if (take && skeleton === 'beside') box.max.x += box.max.x - box.min.x + 0.3
    box.min.y = Math.min(box.min.y, 0)
    const min = box.min.toArray() as Vec3
    const max = box.max.toArray() as Vec3
    const apply = (position: Vec3, target: Vec3) => {
      camera.position.set(...position)
      if (controls) {
        controls.target.set(...target)
        controls.update()
      } else {
        camera.lookAt(...target)
      }
    }
    const start = () => frameBox(min, max, FOV, camera.aspect || 1)
    const target = (): Vec3 => (controls ? [controls.target.x, controls.target.y, controls.target.z] : start().target)
    const position = (): Vec3 => [camera.position.x, camera.position.y, camera.position.z]
    const first = start()
    apply(first.position, first.target)
    controlsRef.current = {
      turn: (angle) => apply(orbitAround(position(), target(), angle), target()),
      zoom: (factor) => apply(zoomBy(position(), target(), factor, MIN_DISTANCE, MAX_DISTANCE), target()),
      reset: () => {
        const s = start()
        apply(s.position, s.target)
      },
    }
    return () => {
      controlsRef.current = null
    }
    // framed when the character or take changes, not on every skeleton toggle after that
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera, controls, rig, take, controlsRef])
  return null
}
