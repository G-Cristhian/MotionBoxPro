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
  const wakeLockRef = useRef<WakeLockSentinel | null>(null)
  const intentionalStopRef = useRef(false)
  const streamingRef = useRef(false)
  const reconnectTimerRef = useRef<number | null>(null)
  const reconnectAttemptRef = useRef(0)

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment')
  const [hasCamera, setHasCamera] = useState(false)
  const [streaming, setStreaming] = useState(false)
  const [status, setStatus] = useState<'idle' | 'connecting' | 'streaming' | 'error'>('idle')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [fps, setFps] = useState(0)
  const [dimmed, setDimmed] = useState(false)
  const [resolution, setResolution] = useState<'720p' | '480p'>('720p')

  streamingRef.current = streaming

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
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setHasCamera(false)
      setStreaming(false)
      setStatus('error')
      setErrorMessage('Camera access requires HTTPS (or localhost). Open this page over HTTPS.')
      return
    }

    try {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop())
        streamRef.current = null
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
      setHasCamera(true)
      setErrorMessage(null)
      if (!streamingRef.current) {
        setStatus('idle')
      }
    } catch (e) {
      setHasCamera(false)
      setStreaming(false)
      setErrorMessage(e instanceof Error ? e.message : 'Could not access mobile camera')
      setStatus('error')
    }
  }

  // Switch front/back camera
  const toggleFacingMode = () => {
    setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))
  }

  useEffect(() => {
    void startCamera()
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop())
        streamRef.current = null
      }
    }
  }, [facingMode, resolution])

  // Screen Wake Lock while streaming
  useEffect(() => {
    if (!streaming || !hasCamera) {
      if (wakeLockRef.current) {
        void wakeLockRef.current.release().catch(() => {})
        wakeLockRef.current = null
      }
      return
    }

    const requestWakeLock = async () => {
      try {
        if ('wakeLock' in navigator && navigator.wakeLock) {
          wakeLockRef.current = await navigator.wakeLock.request('screen')
        }
      } catch {
        // Wake lock unsupported or denied
      }
    }

    const onVisibility = () => {
      if (document.visibilityState === 'visible' && streamingRef.current) {
        void requestWakeLock()
      }
    }

    void requestWakeLock()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      if (wakeLockRef.current) {
        void wakeLockRef.current.release().catch(() => {})
        wakeLockRef.current = null
      }
    }
  }, [streaming, hasCamera])

  // Streaming WebSocket loop with clean stop & real backoff reconnect
  useEffect(() => {
    const clearTimersAndLoop = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current)
        animFrameRef.current = null
      }
    }

    if (!streaming || !hasCamera || !streamRef.current) {
      intentionalStopRef.current = true
      clearTimersAndLoop()
      if (wsRef.current) {
        const ws = wsRef.current
        wsRef.current = null
        ws.onclose = null
        ws.onerror = null
        ws.close()
      }
      setFps(0)
      if (hasCamera) {
        setStatus('idle')
        setErrorMessage(null)
      }
      return
    }

    intentionalStopRef.current = false
    let disposed = false

    const connectWs = () => {
      if (disposed || !streamingRef.current) return

      setStatus('connecting')
      const ws = new WebSocket(wsUrl)
      wsRef.current = ws

      let frameCount = 0
      let lastFpsCalc = performance.now()
      let lastSendTime = 0
      let sending = false
      const targetInterval = 1000 / 30 // ~30 fps

      ws.onopen = () => {
        if (disposed || intentionalStopRef.current) {
          ws.close()
          return
        }
        reconnectAttemptRef.current = 0
        setStatus('streaming')
        setErrorMessage(null)

        const captureAndSend = () => {
          if (disposed || !streamingRef.current || ws.readyState !== WebSocket.OPEN) return

          const now = performance.now()
          if (!sending && now - lastSendTime >= targetInterval && ws.bufferedAmount < 65536) {
            const video = videoRef.current
            const canvas = canvasRef.current

            if (video && canvas && video.videoWidth > 0 && video.videoHeight > 0) {
              canvas.width = video.videoWidth
              canvas.height = video.videoHeight
              const ctx = canvas.getContext('2d')
              if (ctx) {
                ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
                sending = true
                lastSendTime = now
                canvas.toBlob(
                  (blob) => {
                    sending = false
                    if (blob && ws.readyState === WebSocket.OPEN) {
                      ws.send(blob)
                      frameCount++
                    }
                  },
                  'image/jpeg',
                  0.72,
                )
              }
            }
          }

          if (now - lastFpsCalc >= 1000) {
            setFps(Math.round((frameCount * 1000) / (now - lastFpsCalc)))
            frameCount = 0
            lastFpsCalc = now
          }

          animFrameRef.current = requestAnimationFrame(captureAndSend)
        }

        animFrameRef.current = requestAnimationFrame(captureAndSend)
      }

      ws.onerror = () => {
        if (disposed || intentionalStopRef.current) return
        setErrorMessage('Could not connect to live streaming host')
      }

      ws.onclose = (event) => {
        if (animFrameRef.current !== null) {
          cancelAnimationFrame(animFrameRef.current)
          animFrameRef.current = null
        }
        if (disposed || intentionalStopRef.current || !streamingRef.current) {
          return
        }
        if (event.code === 1008 && event.reason) {
          setStreaming(false)
          setStatus('error')
          setErrorMessage(event.reason)
          return
        }
        const delayMs = Math.min(8000, 1000 * Math.pow(2, reconnectAttemptRef.current))
        reconnectAttemptRef.current += 1
        setStatus('connecting')
        setErrorMessage('Stream connection lost. Reconnecting…')
        reconnectTimerRef.current = window.setTimeout(connectWs, delayMs)
      }
    }

    connectWs()

    return () => {
      disposed = true
      intentionalStopRef.current = true
      clearTimersAndLoop()
      if (wsRef.current) {
        const ws = wsRef.current
        wsRef.current = null
        ws.onclose = null
        ws.onerror = null
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close()
        }
      }
    }
  }, [streaming, hasCamera, wsUrl])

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
          disabled={!hasCamera && !streaming}
          onClick={() => {
            if (!hasCamera && !streaming) return
            setStreaming((s) => !s)
          }}
        >
          {streaming ? 'Stop Streaming' : 'Start Streaming to Studio'}
        </button>
      </footer>
    </div>
  )
}
