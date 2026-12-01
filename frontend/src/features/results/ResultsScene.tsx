import { useEffect, useMemo, useRef } from 'react'
import type { MutableRefObject } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Html, OrbitControls } from '@react-three/drei'
import {
  BufferGeometry,
  CircleGeometry,
  CylinderGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  MeshBasicMaterial,
  RingGeometry,
  LineBasicMaterial,
  LineDashedMaterial,
  Mesh,
  PerspectiveCamera,
  Quaternion,
  Vector3,
} from 'three'
import { motionBounds, samplePositions } from '@/features/viewer/motion'
import type { Motion } from '@/features/viewer/motion'
import { cameraMark, cameraNote, cameraPyramid, sceneBox } from './cameras'
import type { ViewCamera } from './cameras'
import { frameBox, orbitAround, zoomBy } from './framing'
import type { Vec3 } from './framing'
import { cameraColours, QUALITY_LOOK, qualityLook, sceneBackground, sideOf, SIDE_STYLE } from './appearance'
import type { SceneTheme } from './appearance'
import type { Marker } from './appearance'
import { frameAt } from './playback'
import { labelOrder, stackLabels } from './labelStack'
import type { LabelBox } from './labelStack'
import type { Playback } from './playback'
import { Q } from './quality'
import type { QualityClass, QualityTable } from './quality'
import type { SceneTarget } from './panel'
import type { ViewControls } from './sceneSupport'

/** The desktop preview's look (desktop/src/renderer/viewer.ts): 6 m grid, 0.5 m cells, axes; dark or light with the theme. */
const GRID = { dark: { main: 0x3a4250, cell: 0x242a33 }, light: { main: 0xb3b9c6, cell: 0xd9dde5 } } as const
// Cameras: grey; a camera to check: vermillion, dashed, with its number in words (appearance.ts cameraColours)
/** How far the view pyramid reaches in front of each camera, metres. */
const PYRAMID_DEPTH = 0.5
const MIN_DISTANCE = 0.5
const MAX_DISTANCE = 60
const FOV = 45

/** Where a person stands before a take has loaded, metres, so the first view frames a person-sized space. */
const EMPTY_BOUNDS = { min: [-0.6, 0, -0.6], max: [0.6, 1.8, 0.6] }

/**
 * The motion page's one 3D scene: the take's skeleton (from out3d.bvh) on the desktop preview's floor
 * grid, drag to rotate, wheel or pinch to zoom. The clock lives in `playback`; this moves it on each
 * animation frame while playing and draws the pose at its time. Before a render has finished there is
 * no take (`motion` null): the same scene shows the empty floor, and the skeleton loads into it later
 * (Gianni, 2026-11-29: "It should load into the scene not replace it").
 */
export function ResultsScene({
  motion,
  playback,
  controlsRef,
  cameras,
  calibrationGoodPx,
  table,
  selectedJoint,
  onPoint,
  theme,
}: {
  /** the site's theme now: the scene is light or dark with it */
  theme: SceneTheme
  /** null until a finished take has loaded */
  motion: Motion | null
  playback: Playback | null
  controlsRef: MutableRefObject<ViewControls | null>
  /** where each camera stood; null when there are none to draw */
  cameras: ViewCamera[] | null
  calibrationGoodPx: number
  /** quality class of every joint and bone on every frame; null shows the neutral colour */
  table: QualityTable | null
  /** the joint picked in the panel, drawn larger; null for none */
  selectedJoint: number | null
  /** the joint or bone under the pointer, or null when it leaves */
  onPoint: (target: SceneTarget | null) => void
}) {
  return (
    // flat: no tone mapping, so every colour on screen is exactly its hex in appearance.ts and the
    // legend (react-three-fiber otherwise applies ACES filmic tone mapping to every material)
    <Canvas className="results__canvas" flat camera={{ fov: FOV, near: 0.05, far: 200 }}>
      <color attach="background" args={[sceneBackground(theme)]} />
      <hemisphereLight args={[0xffffff, 0x222233, 1.0]} />
      <directionalLight position={[3, 6, 4]} intensity={0.8} />
      <gridHelper key={theme} args={[6, 12, GRID[theme].main, GRID[theme].cell]} />
      {/* the small x, y, z marker: darker red, green and blue on the light background, where the library's pure
          green up line nearly vanished (scan 3 check) */}
      <axesHelper
        key={`axes-${theme}`}
        args={[0.5]}
        ref={(axes) => {
          if (axes && theme === 'light') axes.setColors('#c62828', '#1b7f3a', '#1f4fbf')
        }}
      />
      <OrbitControls makeDefault enableDamping minDistance={MIN_DISTANCE} maxDistance={MAX_DISTANCE} />
      <ViewRig motion={motion} cameras={cameras} controlsRef={controlsRef} />
      {motion && playback && (
        <Skeleton motion={motion} playback={playback} table={table} selectedJoint={selectedJoint} onPoint={onPoint} theme={theme} />
      )}
      {cameras && <CameraMarkers cameras={cameras} goodPx={calibrationGoodPx} theme={theme} />}
    </Canvas>
  )
}

interface OrbitLike {
  target: Vector3
  update(): void
}

/** Frames the take when it loads and gives the view buttons their handles on the camera. */
function ViewRig({
  motion,
  cameras,
  controlsRef,
}: {
  motion: Motion | null
  cameras: ViewCamera[] | null
  controlsRef: MutableRefObject<ViewControls | null>
}) {
  const camera = useThree((s) => s.camera) as PerspectiveCamera
  const controls = useThree((s) => s.controls) as unknown as OrbitLike | null
  // the skeleton over the whole take, every camera, and the floor under them
  const box = useMemo(() => {
    const { min, max } = sceneBox(motion ? motionBounds(motion) : EMPTY_BOUNDS, cameras)
    return { min: [min[0], Math.min(min[1], 0), min[2]] as Vec3, max: max as Vec3 }
  }, [motion, cameras])
  // the take the start view was last applied for: applied once per take, so a later answer from
  // the cameras call (a Try again) does not throw away the user's view (round 3, 3.7)
  // undefined: nothing framed yet; null: the empty floor was framed
  const framedFor = useRef<Motion | null | undefined>(undefined)

  useEffect(() => {
    const apply = (position: Vec3, target: Vec3) => {
      camera.position.set(...position)
      if (controls) {
        controls.target.set(...target)
        controls.update()
      } else {
        camera.lookAt(...target)
      }
    }
    // framed for the view's shape now, so Reset view still fits after the window changes (3.7)
    const startView = () => frameBox(box.min, box.max, FOV, camera.aspect || 1)
    const target = (): Vec3 => (controls ? [controls.target.x, controls.target.y, controls.target.z] : startView().target)
    const position = (): Vec3 => [camera.position.x, camera.position.y, camera.position.z]

    // framed once for the empty floor and once for the first take; after that another version keeps the
    // angle the user chose (the scene stays mounted across versions, scan 1 F4). Reset view still frames it
    if (framedFor.current === undefined || (framedFor.current === null && motion !== null)) {
      const start = startView()
      apply(start.position, start.target)
      // only counts once the orbit controls exist, since they keep their own target
      if (controls) framedFor.current = motion
    }
    controlsRef.current = {
      turn: (angle) => apply(orbitAround(position(), target(), angle), target()),
      zoom: (factor) => apply(zoomBy(position(), target(), factor, MIN_DISTANCE, MAX_DISTANCE), target()),
      reset: () => {
        const start = startView()
        apply(start.position, start.target)
      },
    }

    return () => {
      controlsRef.current = null
    }
  }, [camera, controls, box, motion, controlsRef])

  return null
}

const UP = new Vector3(0, 1, 0)
const CLASSES = [Q.Unknown, Q.Good, Q.SoSo, Q.Bad, Q.Filled, Q.Untracked] as const
/** Joint dot radius, metres. */
const DOT = 0.032

/** The flat shape for each side marker (appearance.ts SIDE_STYLE), and a larger dark one behind it as an outline. */
function markerGeometry(marker: Marker, outline: boolean): BufferGeometry {
  const k = outline ? 1.4 : 1
  if (marker === 'ring') return new RingGeometry(DOT * (outline ? 0.38 : 0.55), DOT * k, 28)
  if (marker === 'diamond') return new CircleGeometry(DOT * 1.2 * k, 4)
  return new CircleGeometry(DOT * k, 28)
}

/**
 * The skeleton: a cylinder per bone and a flat, camera-facing marker per joint, coloured on every
 * frame from the quality table (appearance.ts decides how each class looks). Without a table every
 * part is "quality unknown", a neutral grey (SPEC done check 10).
 */
function Skeleton({
  motion,
  playback,
  table,
  selectedJoint,
  onPoint,
  theme,
}: {
  theme: SceneTheme
  motion: Motion
  playback: Playback
  table: QualityTable | null
  selectedJoint: number | null
  onPoint: (target: SceneTarget | null) => void
}) {
  const point = (target: SceneTarget) => (e: { stopPropagation: () => void }) => {
    e.stopPropagation()
    document.body.style.cursor = 'help'
    onPoint(target)
  }
  const leave = () => {
    document.body.style.cursor = ''
    onPoint(null)
  }
  useEffect(() => () => {
    document.body.style.cursor = ''
  }, [])
  const jointRefs = useRef<(Group | null)[]>([])
  const boneRefs = useRef<(Mesh | null)[]>([])
  const frame = useMemo(() => new Float32Array(motion.joints.length * 3), [motion])
  const camera = useThree((st) => st.camera)

  // one material per class, shared and swapped by reference (no material made during playback)
  const boneMaterials = useMemo(
    () =>
      Object.fromEntries(
        CLASSES.map((q) => {
          const look = qualityLook(q, theme)
          // unlit (and the Canvas is flat), so a bone shows exactly the legend's colour
          return [q, new MeshBasicMaterial({ color: look.colour, transparent: look.opacity < 1, opacity: look.opacity })]
        }),
      ) as Record<QualityClass, MeshBasicMaterial>,
    [theme],
  )
  const dotMaterials = useMemo(
    () =>
      Object.fromEntries(
        CLASSES.map((q) => {
          const look = qualityLook(q, theme)
          return [q, new MeshBasicMaterial({ color: look.colour, transparent: look.opacity < 1, opacity: look.opacity, side: DoubleSide })]
        }),
      ) as Record<QualityClass, MeshBasicMaterial>,
    [theme],
  )
  const outlineMaterial = useMemo(() => new MeshBasicMaterial({ color: sceneBackground(theme), side: DoubleSide }), [theme])
  const markers = useMemo(() => motion.joints.map((name) => SIDE_STYLE[sideOf(name)]), [motion])
  const geometries = useMemo(() => {
    const kinds: Marker[] = ['filled', 'ring', 'diamond']
    return Object.fromEntries(kinds.map((m) => [m, { fill: markerGeometry(m, false), outline: markerGeometry(m, true) }])) as Record<
      Marker,
      { fill: BufferGeometry; outline: BufferGeometry }
    >
  }, [])
  const boneGeometry = useMemo(() => new CylinderGeometry(1, 1, 1, 10), [])
  // materials are remade when the theme changes, so they are freed on their own; the shapes stay
  useEffect(
    () => () => {
      Object.values(boneMaterials).forEach((m) => m.dispose())
      Object.values(dotMaterials).forEach((m) => m.dispose())
      outlineMaterial.dispose()
    },
    [boneMaterials, dotMaterials, outlineMaterial],
  )
  useEffect(
    () => () => {
      Object.values(geometries).forEach((g) => {
        g.fill.dispose()
        g.outline.dispose()
      })
      boneGeometry.dispose()
    },
    [geometries, boneGeometry],
  )

  const a = useMemo(() => new Vector3(), [])
  const b = useMemo(() => new Vector3(), [])
  const dir = useMemo(() => new Vector3(), [])
  const quat = useMemo(() => new Quaternion(), [])

  useFrame(() => {
    // the page's loop moves the clock (playbackLoop.ts); the scene only draws the pose at its time
    const { time } = playback.get()
    samplePositions(motion, time, frame)
    const f = frameAt(time, playback.fps, playback.frames)

    jointRefs.current.forEach((group, j) => {
      if (!group) return
      const x = frame[j * 3]
      group.visible = Number.isFinite(x)
      if (!group.visible) return
      group.position.set(x, frame[j * 3 + 1], frame[j * 3 + 2])
      // flat markers always face the viewer
      group.quaternion.copy(camera.quaternion)
      group.scale.setScalar(j === selectedJoint ? 2 : 1)
      const fill = group.children[1] as Mesh
      fill.material = dotMaterials[table ? table.jointClass(f, j) : Q.Unknown]
    })
    boneRefs.current.forEach((mesh, k) => {
      if (!mesh) return
      const [i, j] = motion.bones[k]
      a.set(frame[i * 3], frame[i * 3 + 1], frame[i * 3 + 2])
      b.set(frame[j * 3], frame[j * 3 + 1], frame[j * 3 + 2])
      const length = a.distanceTo(b)
      mesh.visible = Number.isFinite(length) && length > 1e-4
      if (!mesh.visible) return
      const cls = table ? table.boneClass(f, k) : Q.Unknown
      const radius = QUALITY_LOOK[cls].boneRadius
      dir.subVectors(b, a).divideScalar(length)
      mesh.position.addVectors(a, b).multiplyScalar(0.5)
      mesh.quaternion.copy(quat.setFromUnitVectors(UP, dir))
      mesh.scale.set(radius, length, radius)
      mesh.material = boneMaterials[cls]
    })
  })

  return (
    <group>
      {motion.bones.map((_, k) => (
        <mesh
          key={`bone-${k}`}
          ref={(m) => {
            boneRefs.current[k] = m
          }}
          geometry={boneGeometry}
          material={boneMaterials[Q.Unknown]}
          onPointerOver={point({ kind: 'bone', index: k })}
          onPointerOut={leave}
        />
      ))}
      {motion.joints.map((name, j) => (
        <group
          key={`joint-${j}`}
          ref={(g) => {
            jointRefs.current[j] = g
          }}
          name={name}
        >
          {/* dark outline just behind the marker, so it reads on any colour */}
          <mesh geometry={geometries[markers[j]].outline} material={outlineMaterial} position={[0, 0, -0.004]} />
          <mesh
            geometry={geometries[markers[j]].fill}
            material={dotMaterials[Q.Unknown]}
            onPointerOver={point({ kind: 'joint', index: j })}
            onPointerOut={leave}
          />
        </group>
      ))}
    </group>
  )
}

/** A camera label on screen and the point in the scene it hangs from. */
interface PlacedLabel {
  el: HTMLDivElement
  anchor: Vec3
}

/**
 * Every camera, with their labels kept apart: two cameras standing close drew their labels on top of each other,
 * so each frame the labels that would overlap are stacked, the lowest staying in place, and stacked labels keep
 * their places from frame to frame while they still overlap (labelStack.ts).
 */
function CameraMarkers({ cameras, goodPx, theme }: { cameras: ViewCamera[]; goodPx: number; theme: SceneTheme }) {
  const labels = useRef(new Map<number, PlacedLabel>())
  const point = useMemo(() => new Vector3(), [])

  // last frame's placing order, by camera number, so stacked labels keep their places (labelOrder)
  const previousOrder = useRef<number[]>([])

  useFrame(({ camera, size }) => {
    const shown: { el: HTMLDivElement; box: LabelBox }[] = []
    // camera order, so labels at the same height settle the same way every frame
    for (const camIndex of [...labels.current.keys()].sort((a, b) => a - b)) {
      const { el, anchor } = labels.current.get(camIndex)!
      point.set(anchor[0], anchor[1], anchor[2]).project(camera)
      // behind the viewer: the library hides it, so it takes no room
      if (point.z > 1) continue
      const width = el.offsetWidth
      const height = el.offsetHeight
      const x = ((point.x + 1) / 2) * size.width
      const y = ((1 - point.y) / 2) * size.height
      // the label is centred on its point, then raised by 60% of its height (.results__camlabel)
      shown.push({ el, box: { left: x - width / 2, top: y - 1.1 * height, width, height, id: camIndex } })
    }
    const boxes = shown.map((s) => s.box)
    const order = labelOrder(boxes, 4, previousOrder.current)
    previousOrder.current = order.map((i) => boxes[i].id ?? i)
    // a label stops at the top of the view rather than going off it
    const up = stackLabels(boxes, 4, 0, order)
    shown.forEach(({ el }, i) => {
      const value = `${Math.round(up[i])}px`
      // only touch the page when a label really moves
      if (el.style.getPropertyValue('--stack-up') !== value) el.style.setProperty('--stack-up', value)
    })
  })

  return (
    <>
      {cameras.map((camera) => (
        <CameraMarker
          key={camera.index}
          camera={camera}
          goodPx={goodPx}
          theme={theme}
          onLabel={(el, anchor) => {
            if (el) labels.current.set(camera.index, { el, anchor })
            else labels.current.delete(camera.index)
          }}
        />
      ))}
    </>
  )
}

/** One camera: its view pyramid (dashed and vermillion when its calibration needs checking) and its name. */
function CameraMarker({
  camera,
  goodPx,
  theme,
  onLabel,
}: {
  camera: ViewCamera
  goodPx: number
  theme: SceneTheme
  /** the label's element and the point it hangs from, so CameraMarkers can keep labels apart */
  onLabel: (el: HTMLDivElement | null, anchor: Vec3) => void
}) {
  const colours = cameraColours(theme)
  const mark = cameraMark(camera)
  const check = mark === 'check'
  const pyramid = useMemo(() => cameraPyramid(camera, PYRAMID_DEPTH), [camera])
  const geometry = useMemo(() => {
    const g = new BufferGeometry()
    g.setAttribute('position', new Float32BufferAttribute(pyramid.segments.flat(2), 3))
    return g
  }, [pyramid])
  const material = useMemo(
    () =>
      check
        ? new LineDashedMaterial({ color: colours.check, dashSize: 0.05, gapSize: 0.03 })
        : new LineBasicMaterial({ color: colours.ok }),
    [check, colours.check, colours.ok],
  )
  useEffect(() => () => geometry.dispose(), [geometry])
  useEffect(() => () => material.dispose(), [material])

  return (
    <group>
      <lineSegments
        geometry={geometry}
        material={material}
        onUpdate={(line) => {
          if (check) line.computeLineDistances()
        }}
      />
      <mesh position={camera.position}>
        <boxGeometry args={[0.06, 0.06, 0.06]} />
        <meshBasicMaterial color={check ? colours.check : colours.ok} />
      </mesh>
      <Html position={pyramid.upTick} center zIndexRange={[10, 0]} style={{ pointerEvents: 'none' }}>
        <div
          ref={(el) => onLabel(el, pyramid.upTick)}
          className={`results__camlabel${check ? ' results__camlabel--check' : ''}`}
        >
          {check && <span aria-hidden="true">⚠ </span>}
          {/* on a phone only "Camera 1" shows; the camera list below has the rest */}
          <span>
            {camera.label.split(' · ')[0]}
            {camera.label.includes(' · ') && (
              <span className="results__camlabel-long"> · {camera.label.split(' · ').slice(1).join(' · ')}</span>
            )}
          </span>
          {check && <span className="results__camlabel-note">{cameraNote(camera, goodPx)}</span>}
          {/* never measured is not the same as good, so it says so */}
          {mark === 'unknown' && <span className="results__camlabel-note">calibration error not recorded</span>}
        </div>
      </Html>
    </group>
  )
}
