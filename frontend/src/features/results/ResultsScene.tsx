import { useEffect, useMemo, useRef } from 'react'
import type { MutableRefObject } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { OrbitControls } from '@react-three/drei'
import { Mesh, MeshStandardMaterial, PerspectiveCamera, Quaternion, Vector3 } from 'three'
import { motionBounds, samplePositions } from '@/features/viewer/motion'
import type { Motion } from '@/features/viewer/motion'
import { frameBox, orbitAround, zoomBy } from './framing'
import type { Vec3 } from './framing'
import type { Playback } from './playback'
import type { ViewControls } from './sceneSupport'

/** The desktop preview's look (desktop/src/renderer/viewer.ts): dark background, 6 m grid, 0.5 m cells, axes. */
const BACKGROUND = '#0e1116'
const GRID_MAIN = 0x3a4250
const GRID_CELL = 0x242a33
/** The skeleton's colour until the quality colours exist: light grey, 11.5:1 against the background. */
const NEUTRAL = '#c9ced8'
const MIN_DISTANCE = 0.5
const MAX_DISTANCE = 60
const FOV = 45

/**
 * The results view's 3D scene: the take's skeleton (from out3d.bvh) on the desktop preview's floor
 * grid, drag to rotate, wheel or pinch to zoom. The clock lives in `playback`; this moves it on each
 * animation frame while playing and draws the pose at its time.
 */
export function ResultsScene({
  motion,
  playback,
  controlsRef,
}: {
  motion: Motion
  playback: Playback
  controlsRef: MutableRefObject<ViewControls | null>
}) {
  return (
    <Canvas className="results__canvas" camera={{ fov: FOV, near: 0.05, far: 200 }}>
      <color attach="background" args={[BACKGROUND]} />
      <hemisphereLight args={[0xffffff, 0x222233, 1.0]} />
      <directionalLight position={[3, 6, 4]} intensity={0.8} />
      <gridHelper args={[6, 12, GRID_MAIN, GRID_CELL]} />
      <axesHelper args={[0.5]} />
      <OrbitControls makeDefault enableDamping minDistance={MIN_DISTANCE} maxDistance={MAX_DISTANCE} />
      <ViewRig motion={motion} controlsRef={controlsRef} />
      <Skeleton motion={motion} playback={playback} />
    </Canvas>
  )
}

interface OrbitLike {
  target: Vector3
  update(): void
}

/** Frames the take when it loads and gives the view buttons their handles on the camera. */
function ViewRig({ motion, controlsRef }: { motion: Motion; controlsRef: MutableRefObject<ViewControls | null> }) {
  const camera = useThree((s) => s.camera) as PerspectiveCamera
  const controls = useThree((s) => s.controls) as unknown as OrbitLike | null
  const size = useThree((s) => s.size)
  const aspect = size.width / Math.max(size.height, 1)
  const start = useMemo(() => {
    const { min, max } = motionBounds(motion)
    // the floor at the take's feet is part of the picture too
    return frameBox([min[0], Math.min(min[1], 0), min[2]] as Vec3, max as Vec3, FOV, aspect)
    // the start view is fixed when the take loads; resizing keeps the user's view
  }, [motion])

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
    const target = (): Vec3 => (controls ? [controls.target.x, controls.target.y, controls.target.z] : start.target)
    const position = (): Vec3 => [camera.position.x, camera.position.y, camera.position.z]

    apply(start.position, start.target)
    controlsRef.current = {
      turn: (angle) => apply(orbitAround(position(), target(), angle), target()),
      zoom: (factor) => apply(zoomBy(position(), target(), factor, MIN_DISTANCE, MAX_DISTANCE), target()),
      reset: () => apply(start.position, start.target),
    }

    return () => {
      controlsRef.current = null
    }
  }, [camera, controls, start, controlsRef])

  return null
}

const UP = new Vector3(0, 1, 0)

/** The skeleton: a sphere per joint, a cylinder per bone, moved every animation frame. */
function Skeleton({ motion, playback }: { motion: Motion; playback: Playback }) {
  const jointRefs = useRef<(Mesh | null)[]>([])
  const boneRefs = useRef<(Mesh | null)[]>([])
  const frame = useMemo(() => new Float32Array(motion.joints.length * 3), [motion])
  const material = useMemo(() => new MeshStandardMaterial({ color: NEUTRAL, roughness: 0.6 }), [])
  useEffect(() => () => material.dispose(), [material])

  const a = useMemo(() => new Vector3(), [])
  const b = useMemo(() => new Vector3(), [])
  const dir = useMemo(() => new Vector3(), [])
  const quat = useMemo(() => new Quaternion(), [])

  useFrame((_, delta) => {
    // a long pause (another tab, a breakpoint) must not leap the take forward
    playback.advance(Math.min(delta, 0.1))
    samplePositions(motion, playback.get().time, frame)

    jointRefs.current.forEach((mesh, j) => {
      if (!mesh) return
      const x = frame[j * 3]
      mesh.visible = Number.isFinite(x)
      if (mesh.visible) mesh.position.set(x, frame[j * 3 + 1], frame[j * 3 + 2])
    })
    boneRefs.current.forEach((mesh, k) => {
      if (!mesh) return
      const [i, j] = motion.bones[k]
      a.set(frame[i * 3], frame[i * 3 + 1], frame[i * 3 + 2])
      b.set(frame[j * 3], frame[j * 3 + 1], frame[j * 3 + 2])
      const length = a.distanceTo(b)
      mesh.visible = Number.isFinite(length) && length > 1e-4
      if (!mesh.visible) return
      dir.subVectors(b, a).divideScalar(length)
      mesh.position.addVectors(a, b).multiplyScalar(0.5)
      mesh.quaternion.copy(quat.setFromUnitVectors(UP, dir))
      mesh.scale.set(1, length, 1)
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
          material={material}
        >
          <cylinderGeometry args={[0.016, 0.016, 1, 10]} />
        </mesh>
      ))}
      {motion.joints.map((name, j) => (
        <mesh
          key={`joint-${j}`}
          ref={(m) => {
            jointRefs.current[j] = m
          }}
          material={material}
          name={name}
        >
          <sphereGeometry args={[0.03, 16, 12]} />
        </mesh>
      ))}
    </group>
  )
}
