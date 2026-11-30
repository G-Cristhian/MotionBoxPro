import { useEffect, useRef } from 'react'
import { CloseIcon } from '@/components/ui/Icons'
import { getContainRect } from './streamingHelpers'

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

function drawSkeleton(
  ctx: CanvasRenderingContext2D,
  lms: Landmark2D[] | null | undefined,
  rect: { x: number; y: number; w: number; h: number },
) {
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
      (p1.visibility === undefined || p1.visibility >= 0.3) &&
      (p2.visibility === undefined || p2.visibility >= 0.3)
    ) {
      ctx.beginPath()
      ctx.moveTo(rect.x + p1.x * rect.w, rect.y + p1.y * rect.h)
      ctx.lineTo(rect.x + p2.x * rect.w, rect.y + p2.y * rect.h)
      ctx.stroke()
    }
  }

  // Joints (Accent Pink)
  ctx.globalAlpha = 1.0
  ctx.fillStyle = '#e31c79'
  for (let i = 0; i < lms.length; i++) {
    const p = lms[i]
    if (p && (p.visibility === undefined || p.visibility >= 0.3)) {
      ctx.beginPath()
      ctx.arc(rect.x + p.x * rect.w, rect.y + p.y * rect.h, 3.8, 0, Math.PI * 2)
      ctx.fill()
    }
  }
}

export function CameraFeedTile({ camera, recording, elapsedText, onRemove }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const imgRef = useRef<HTMLImageElement>(new Image())
  const landmarksRef = useRef<Landmark2D[] | null | undefined>(camera.landmarks_2d)
  landmarksRef.current = camera.landmarks_2d

  const hasLocalStream = Boolean(camera.localStream)
  const imageSource = camera.image || camera.jpeg_base64

  // Attach local MediaStream to video element if available
  useEffect(() => {
    const video = videoRef.current
    if (!video || !camera.localStream) return

    if (video.srcObject !== camera.localStream) {
      video.srcObject = camera.localStream
      void video.play().catch(() => {})
    }

    return () => {
      if (video.srcObject) {
        video.srcObject = null
      }
    }
  }, [camera.localStream])

  // Render canvas frame and/or 2D skeleton overlay
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let disposed = false

    if (hasLocalStream) {
      const paintOverlay = () => {
        if (disposed) return
        const cw = canvas.clientWidth || 640
        const ch = canvas.clientHeight || 480
        if (canvas.width !== cw || canvas.height !== ch) {
          canvas.width = cw
          canvas.height = ch
        }
        ctx.clearRect(0, 0, canvas.width, canvas.height)

        const video = videoRef.current
        const vw = video?.videoWidth || camera.width || 1280
        const vh = video?.videoHeight || camera.height || 720
        const rect = getContainRect(canvas.width, canvas.height, vw, vh)
        drawSkeleton(ctx, landmarksRef.current, rect)
      }

      paintOverlay()

      const video = videoRef.current
      video?.addEventListener('loadedmetadata', paintOverlay)
      video?.addEventListener('resize', paintOverlay)

      let observer: ResizeObserver | null = null
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(() => paintOverlay())
        observer.observe(canvas)
      }

      return () => {
        disposed = true
        video?.removeEventListener('loadedmetadata', paintOverlay)
        video?.removeEventListener('resize', paintOverlay)
        observer?.disconnect()
      }
    }

    // Remote camera feed (JPEG base64 from server)
    if (!imageSource) {
      canvas.width = canvas.clientWidth || 640
      canvas.height = canvas.clientHeight || 480
      ctx.fillStyle = '#0a0a0c'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = camera.status === 'error' ? '#ff7eb3' : 'rgba(255, 255, 255, 0.55)'
      ctx.font = '13px sans-serif'
      ctx.textAlign = 'center'
      const msg =
        camera.status === 'error' || camera.status === 'offline'
          ? camera.error || 'Camera disconnected'
          : 'Waiting for camera feed…'
      ctx.fillText(msg, canvas.width / 2, canvas.height / 2)
      return
    }

    const img = imgRef.current
    const paintRemote = () => {
      if (disposed) return
      canvas.width = img.naturalWidth || camera.width || 640
      canvas.height = img.naturalHeight || camera.height || 480
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      drawSkeleton(ctx, landmarksRef.current, {
        x: 0,
        y: 0,
        w: canvas.width,
        h: canvas.height,
      })
    }

    const nextSrc = `data:image/jpeg;base64,${imageSource}`
    if (img.src === nextSrc && img.complete && img.naturalWidth > 0) {
      paintRemote()
    } else {
      img.onload = paintRemote
      img.src = nextSrc
    }

    return () => {
      disposed = true
      if (img.onload === paintRemote) {
        img.onload = null
      }
    }
  }, [hasLocalStream, imageSource, camera.landmarks_2d, camera.width, camera.height, camera.status, camera.error])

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

      {camera.error && hasLocalStream && (
        <div
          style={{
            position: 'absolute',
            bottom: 10,
            left: 10,
            right: 10,
            background: 'rgba(180, 20, 80, 0.85)',
            color: '#fff',
            fontSize: 11.5,
            padding: '4px 10px',
            borderRadius: 6,
            zIndex: 4,
            textAlign: 'center',
          }}
        >
          {camera.error}
        </div>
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
          objectFit: hasLocalStream ? undefined : 'contain',
          display: 'block',
          zIndex: 2,
          pointerEvents: 'none',
        }}
      />
    </div>
  )
}
