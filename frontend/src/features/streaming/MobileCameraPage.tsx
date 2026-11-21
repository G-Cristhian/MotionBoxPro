import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { API_URL } from '@/lib/api'
import './mobileCamera.css'

export function MobileCameraPage() {
  const [params] = useSearchParams()
  const camId = params.get('cam_id') || 'phone_cam'
  const sessionId = params.get('session') || 'main'

  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const animFrameRef = useRef<number | null>(null)

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment')
  const [streaming, setStreaming] = useState(false)
  const [status, setStatus] = useState<'idle' | 'connecting' | 'streaming' | 'error'>('idle')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [fps, setFps] = useState(0)
  const [dimmed, setDimmed] = useState(false)
  const [resolution, setResolution] = useState<'720p' | '480p'>('720p')

  // Derive WebSocket ingest URL
  const wsUrl = (() => {
    try {
      const url = new URL(API_URL)
      const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${protocol}//${url.host}/ws/live/ingest/${sessionId}/${camId}`
    } catch {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${protocol}//${window.location.host}/ws/live/ingest/${sessionId}/${camId}`
    }
  })()

  // Start phone camera
  const startCamera = async () => {
    try {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop())
      }

      const targetDim = resolution === '720p' ? { w: 1280, h: 720 } : { w: 640, h: 480 }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: targetDim.w },
          height: { ideal: targetDim.h },
          frameRate: { ideal: 30 },
        },
        audio: false,
      })

      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play()
      }
      setErrorMessage(null)
    } catch (e) {
      setErrorMessage(e instanceof Error ? e.message : 'Could not access mobile camera')
      setStatus('error')
    }
  }

  // Switch front/back camera
  const toggleFacingMode = () => {
    setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))
  }

  useEffect(() => {
    startCamera()
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop())
      }
    }
  }, [facingMode, resolution])

  // Streaming WebSocket loop
  useEffect(() => {
    if (!streaming) {
      if (wsRef.current) {
        wsRef.current.close()
        wsRef.current = null
      }
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current)
      }
      setStatus('idle')
      return
    }

    setStatus('connecting')
    const ws = new WebSocket(wsUrl)
    wsRef.current = ws

    let frameCount = 0
    let lastFpsCalc = performance.now()
    let lastSendTime = 0
    const targetInterval = 1000 / 30 // ~30 fps

    ws.onopen = () => {
      setStatus('streaming')
      setErrorMessage(null)

      const captureAndSend = () => {
        if (!streaming || ws.readyState !== WebSocket.OPEN) return

        const now = performance.now()
        if (now - lastSendTime >= targetInterval) {
          const video = videoRef.current
          const canvas = canvasRef.current

          if (video && canvas && video.videoWidth > 0 && video.videoHeight > 0) {
            canvas.width = video.videoWidth
            canvas.height = video.videoHeight
            const ctx = canvas.getContext('2d')
            if (ctx) {
              ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
              canvas.toBlob(
                (blob) => {
                  if (blob && ws.readyState === WebSocket.OPEN) {
                    ws.send(blob)
                    frameCount++
                  }
                },
                'image/jpeg',
                0.72,
              )
              lastSendTime = now
            }
          }

          if (now - lastFpsCalc >= 1000) {
            setFps(Math.round((frameCount * 1000) / (now - lastFpsCalc)))
            frameCount = 0
            lastFpsCalc = now
          }
        }

        animFrameRef.current = requestAnimationFrame(captureAndSend)
      }

      animFrameRef.current = requestAnimationFrame(captureAndSend)
    }

    ws.onerror = () => {
      setStatus('error')
      setErrorMessage('Could not connect to live streaming host')
    }

    ws.onclose = () => {
      if (streaming) {
        setStatus('error')
        setErrorMessage('Stream connection lost. Reconnecting...')
      }
    }

    return () => {
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current)
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close()
      }
    }
  }, [streaming, wsUrl])

  return (
    <div className={`mobile-cam ${dimmed ? 'mobile-cam--dimmed' : ''}`}>
      <header className="mobile-cam__nav">
        <div className="mobile-cam__brand">
          <strong>MotionBoxPro</strong>
          <span className="mobile-cam__tag">{camId}</span>
        </div>
        <div className="mobile-cam__status">
          <span
            className={`dot ${
              status === 'streaming'
                ? 'dot--live'
                : status === 'connecting'
                  ? 'dot--warn'
                  : 'dot--off'
            }`}
          />
          <span className="mono">
            {status === 'streaming'
              ? `LIVE ${fps} FPS`
              : status === 'connecting'
                ? 'CONNECTING'
                : status === 'error'
                  ? 'OFFLINE'
                  : 'READY'}
          </span>
        </div>
      </header>

      <main className="mobile-cam__viewport">
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className={`mobile-cam__video ${facingMode === 'user' ? 'mobile-cam__video--flip' : ''}`}
        />
        <canvas ref={canvasRef} style={{ display: 'none' }} />

        {errorMessage && (
          <div className="mobile-cam__error" role="alert">
            {errorMessage}
          </div>
        )}

        {dimmed && (
          <button
            type="button"
            className="mobile-cam__undim-btn"
            onClick={() => setDimmed(false)}
          >
            Tap to wake screen (saving battery)
          </button>
        )}
      </main>

      <footer className="mobile-cam__controls">
        <div className="mobile-cam__row">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={toggleFacingMode}
            aria-label="Flip camera"
          >
            Flip ({facingMode === 'environment' ? 'Back' : 'Front'})
          </button>

          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setResolution((r) => (r === '720p' ? '480p' : '720p'))}
            aria-label="Toggle resolution"
          >
            {resolution}
          </button>

          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setDimmed((d) => !d)}
            aria-label="Battery saver mode"
          >
            {dimmed ? 'Wake' : 'Dim'}
          </button>
        </div>

        <button
          type="button"
          className={`btn btn--block ${streaming ? 'btn--pink' : 'btn--primary'}`}
          style={{ height: 52, fontSize: 17 }}
          onClick={() => setStreaming((s) => !s)}
        >
          {streaming ? 'Stop Streaming' : 'Start Streaming to Studio'}
        </button>
      </footer>
    </div>
  )
}
