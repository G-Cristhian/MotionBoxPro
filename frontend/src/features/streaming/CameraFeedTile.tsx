import { useEffect, useRef } from 'react'
import { CloseIcon } from '@/components/ui/Icons'

interface Landmark2D {
  x: number
  y: number
  z?: number
  visibility?: number
}

export interface CameraSnapshot {
  cam_id: string
  name: string
  source: string
  status: string
  error?: string | null
  fps: number
  latency_ms: number
  engine?: string
  width: number
  height: number
  landmarks_2d?: Landmark2D[] | null
  image?: string | null
  jpeg_base64?: string | null
  localStream?: MediaStream | null
}

interface Props {
  camera: CameraSnapshot
  recording: boolean
  elapsedText: string
  onRemove: (camId: string) => void
}

const CONNECTIONS: [number, number][] = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [24, 26], [25, 27], [26, 28],
  [27, 29], [28, 30], [29, 31], [30, 32],
  [27, 31], [28, 32],
  [15, 17], [15, 19], [15, 21], [17, 19],
  [16, 18], [16, 20], [16, 22], [18, 20],
  [0, 1], [1, 2], [2, 3], [3, 7],
  [0, 4], [4, 5], [5, 6], [6, 8],
  [9, 10],
]

export function CameraFeedTile({ camera, recording, elapsedText, onRemove }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const imgRef = useRef<HTMLImageElement>(new Image())

  const hasLocalStream = Boolean(camera.localStream)
  const imageSource = camera.image || camera.jpeg_base64

  // Attach local MediaStream to video element if available
  useEffect(() => {
    if (videoRef.current && camera.localStream) {
      if (videoRef.current.srcObject !== camera.localStream) {
        videoRef.current.srcObject = camera.localStream
        videoRef.current.play().catch(() => {})
      }
    }
  }, [camera.localStream])

  // Render canvas frame and/or 2D skeleton overlay
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const drawSkeleton = (w: number, h: number) => {
      const lms = camera.landmarks_2d
      if (!lms || lms.length === 0) return

      // Bones (Glowing Blue)
      ctx.lineWidth = 3
      ctx.strokeStyle = '#5b8cff'
      ctx.lineCap = 'round'
      ctx.globalAlpha = 0.9

      for (const [i1, i2] of CONNECTIONS) {
        const p1 = lms[i1]
        const p2 = lms[i2]
        if (
          p1 &&
          p2 &&
          (p1.visibility === undefined || p1.visibility > 0.45) &&
          (p2.visibility === undefined || p2.visibility > 0.45)
        ) {
          ctx.beginPath()
          ctx.moveTo(p1.x * w, p1.y * h)
          ctx.lineTo(p2.x * w, p2.y * h)
          ctx.stroke()
        }
      }

      // Joints (Accent Pink)
      ctx.globalAlpha = 1.0
      ctx.fillStyle = '#e31c79'
      for (let i = 0; i < lms.length; i++) {
        const p = lms[i]
        if (p && (p.visibility === undefined || p.visibility > 0.45)) {
          ctx.beginPath()
          ctx.arc(p.x * w, p.y * h, 3.5, 0, Math.PI * 2)
          ctx.fill()
        }
      }
    }

    if (hasLocalStream) {
      // Local hardware video is playing underneath in <video> element.
      // Transparent overlay canvas only paints the skeleton.
      canvas.width = canvas.clientWidth || 640
      canvas.height = canvas.clientHeight || 480
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      drawSkeleton(canvas.width, canvas.height)
      return
    }

    // Remote camera feed (JPEG base64 from server)
    if (!imageSource) {
      ctx.fillStyle = '#0a0a0c'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = 'rgba(255, 255, 255, 0.45)'
      ctx.font = '13px sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText('Waiting for camera feed…', canvas.width / 2, canvas.height / 2)
      return
    }

    const img = imgRef.current
    img.onload = () => {
      canvas.width = img.naturalWidth || 640
      canvas.height = img.naturalHeight || 480

      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      drawSkeleton(canvas.width, canvas.height)
    }

    img.src = `data:image/jpeg;base64,${imageSource}`
  }, [hasLocalStream, imageSource, camera.landmarks_2d])

  return (
    <div
      className={`camtile ${camera.status !== 'running' ? 'camtile--offline' : ''}`}
      style={{ position: 'relative', overflow: 'hidden' }}
    >
      <div className="camtile__label" style={{ zIndex: 4 }}>
        <span
          className={`camtile__dot ${
            camera.status === 'running' ? '' : 'camtile__dot--off'
          }`}
        />
        <span>{camera.name || camera.cam_id}</span>
      </div>

      <div
        style={{
          position: 'absolute',
          top: 14,
          right: recording ? 100 : 44,
          display: 'flex',
          gap: 6,
          zIndex: 4,
        }}
      >
        <span
          className="mono"
          style={{
            background: 'rgba(0, 0, 0, 0.65)',
            color: '#fff',
            fontSize: 11,
            padding: '2px 8px',
            borderRadius: 5,
            fontWeight: 700,
          }}
        >
          {hasLocalStream ? 'Local Direct · ' : ''}
          {camera.fps || 30} FPS · {camera.latency_ms || 0}ms
        </span>
      </div>

      {recording && camera.status === 'running' && (
        <span className="camtile__rec" style={{ zIndex: 4 }}>
          REC {elapsedText}
        </span>
      )}

      <button
        type="button"
        className="iconbtn"
        style={{
          position: 'absolute',
          top: 12,
          right: 12,
          background: 'rgba(0,0,0,0.5)',
          color: '#fff',
          borderRadius: 6,
          padding: 4,
          zIndex: 5,
        }}
        onClick={() => onRemove(camera.cam_id)}
        aria-label={`Remove camera ${camera.cam_id}`}
      >
        <CloseIcon size={14} />
      </button>

      {hasLocalStream && (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            background: '#0a0a0c',
            zIndex: 1,
          }}
        />
      )}

      <canvas
        ref={canvasRef}
        style={{
          position: 'relative',
          width: '100%',
          height: '100%',
          objectFit: 'contain',
          display: 'block',
          zIndex: 2,
          pointerEvents: 'none',
        }}
      />
    </div>
  )
}
