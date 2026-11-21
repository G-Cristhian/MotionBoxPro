import { useMemo, useRef } from 'react'
import { Canvas } from '@react-three/fiber'
import { Grid, OrbitControls } from '@react-three/drei'
import { Color, Mesh, Vector3, Quaternion } from 'three'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'

interface Joint3D {
  name: string
  x: number
  y: number
  z: number
  score?: number
}

interface Props {
  pose3D: {
    source: string
    joints: Joint3D[] | Record<string, [number, number, number]> | null
  } | null
  calibrated?: boolean
  className?: string
}

const POSE_PAIRS: [string, string][] = [
  ['LEFT_SHOULDER', 'RIGHT_SHOULDER'],
  ['LEFT_HIP', 'RIGHT_HIP'],
  ['LEFT_SHOULDER', 'LEFT_HIP'],
  ['RIGHT_SHOULDER', 'RIGHT_HIP'],
  ['LEFT_SHOULDER', 'LEFT_ELBOW'],
  ['LEFT_ELBOW', 'LEFT_WRIST'],
  ['RIGHT_SHOULDER', 'RIGHT_ELBOW'],
  ['RIGHT_ELBOW', 'RIGHT_WRIST'],
  ['LEFT_HIP', 'LEFT_KNEE'],
  ['LEFT_KNEE', 'LEFT_ANKLE'],
  ['RIGHT_HIP', 'RIGHT_KNEE'],
  ['RIGHT_KNEE', 'RIGHT_ANKLE'],
  ['NOSE', 'LEFT_SHOULDER'],
  ['NOSE', 'RIGHT_SHOULDER'],
]

function tokenColor(name: string, fallback: string): Color {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    return new Color(v || fallback)
  } catch {
    return new Color(fallback)
  }
}

function BoneMesh({ start, end, color }: { start: Vector3; end: Vector3; color: Color }) {
  const meshRef = useRef<Mesh>(null)

  const { position, quaternion, length } = useMemo(() => {
    const dir = new Vector3().subVectors(end, start)
    const len = dir.length()
    const pos = new Vector3().addVectors(start, end).multiplyScalar(0.5)

    const up = new Vector3(0, 1, 0)
    const quat = new Quaternion()
    if (len > 0.0001) {
      dir.normalize()
      quat.setFromUnitVectors(up, dir)
    }

    return { position: pos, quaternion: quat, length: len }
  }, [start, end])

  if (length < 0.001) return null

  return (
    <mesh ref={meshRef} position={position} quaternion={quaternion}>
      <cylinderGeometry args={[0.016, 0.016, length, 12]} />
      <meshStandardMaterial color={color} roughness={0.4} metalness={0.2} />
    </mesh>
  )
}

function SkeletonScene({
  jointsMap,
  jointColor,
  boneColor,
}: {
  jointsMap: Map<string, Vector3>
  jointColor: Color
  boneColor: Color
}) {
  return (
    <group>
      {/* Joints */}
      {Array.from(jointsMap.entries()).map(([name, pos]) => (
        <mesh key={name} position={pos}>
          <sphereGeometry args={[0.03, 16, 16]} />
          <meshStandardMaterial color={jointColor} roughness={0.3} metalness={0.1} />
        </mesh>
      ))}

      {/* Bones */}
      {POSE_PAIRS.map(([a, b]) => {
        const p1 = jointsMap.get(a)
        const p2 = jointsMap.get(b)
        if (!p1 || !p2) return null
        return <BoneMesh key={`${a}-${b}`} start={p1} end={p2} color={boneColor} />
      })}
    </group>
  )
}

export function LiveSpatialViewport({ pose3D, calibrated, className = '' }: Props) {
  const controlsRef = useRef<OrbitControlsImpl>(null)

  const jointColor = useMemo(() => tokenColor('--pink', '#e31c79'), [])
  const boneColor = useMemo(() => tokenColor('--purple', '#6d4aff'), [])

  // Parse joints into Vector3 Map
  const jointsMap = useMemo(() => {
    const map = new Map<string, Vector3>()
    if (!pose3D || !pose3D.joints) return map

    if (Array.isArray(pose3D.joints)) {
      for (const j of pose3D.joints) {
        if (j && typeof j.x === 'number') {
          // Adjust coordinates to Three.js standard (Y up, Z out)
          map.set(j.name, new Vector3(j.x, -j.y + 1.2, -j.z))
        }
      }
    } else if (typeof pose3D.joints === 'object') {
      for (const [name, pt] of Object.entries(pose3D.joints)) {
        if (Array.isArray(pt) && pt.length >= 3) {
          map.set(name, new Vector3(pt[0], -pt[1] + 1.2, -pt[2]))
        }
      }
    }
    return map
  }, [pose3D])

  const resetView = () => {
    if (controlsRef.current) {
      controlsRef.current.reset()
    }
  }

  const hasJoints = jointsMap.size > 0

  return (
    <div
      className={className}
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        minHeight: 380,
        background: 'var(--viewport, #0a0a0c)',
        borderRadius: 'var(--r-lg)',
        overflow: 'hidden',
      }}
    >
      <Canvas camera={{ position: [0, 1.4, 2.8], fov: 48 }}>
        <ambientLight intensity={0.8} />
        <directionalLight position={[3, 5, 4]} intensity={1.2} />
        <directionalLight position={[-3, 3, -2]} intensity={0.6} />

        {/* Floor Grid */}
        <Grid
          position={[0, 0, 0]}
          args={[8, 8]}
          cellSize={0.25}
          cellThickness={0.8}
          cellColor="#333344"
          sectionSize={1}
          sectionThickness={1.2}
          sectionColor="#6d4aff"
          fadeDistance={12}
        />

        {hasJoints && (
          <SkeletonScene jointsMap={jointsMap} jointColor={jointColor} boneColor={boneColor} />
        )}

        <OrbitControls ref={controlsRef} target={[0, 0.9, 0]} makeDefault />
      </Canvas>

      {/* Floating Info Overlay */}
      <div
        style={{
          position: 'absolute',
          top: 14,
          left: 14,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          pointerEvents: 'none',
        }}
      >
        <span
          className="mono"
          style={{
            background: 'rgba(255, 255, 255, 0.12)',
            backdropFilter: 'blur(8px)',
            color: '#fff',
            fontSize: 12,
            padding: '4px 10px',
            borderRadius: 6,
            fontWeight: 700,
          }}
        >
          {calibrated ? 'TRIANGULATED 3D' : pose3D?.source ? `ESTIMATION: ${pose3D.source}` : '3D SPATIAL VIEW'}
        </span>
      </div>

      <div
        style={{
          position: 'absolute',
          bottom: 14,
          right: 14,
          display: 'flex',
          gap: 8,
        }}
      >
        <button
          type="button"
          className="btn btn--sm btn--white"
          style={{ opacity: 0.9 }}
          onClick={resetView}
        >
          Reset Camera
        </button>
      </div>

      {!hasJoints && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            color: 'rgba(255, 255, 255, 0.65)',
            fontSize: 14,
            pointerEvents: 'none',
          }}
        >
          Waiting for skeleton tracking signal...
        </div>
      )}
    </div>
  )
}
