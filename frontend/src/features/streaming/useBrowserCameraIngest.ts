import { useCallback, useEffect, useRef, useState } from 'react'
import { API_URL } from '@/lib/api'
import { allocateBrowserCamId, cameraErrorText } from './streamingHelpers'

export interface BrowserVideoDevice {
  deviceId: string
  label: string
  inUse?: boolean
}

export interface LocalBrowserCamera {
  camId: string
  deviceId: string
  label: string
  stream: MediaStream
  wsConnected: boolean
  error?: string | null
}

interface ActiveStream {
  camId: string
  deviceId: string
  label: string
  stream: MediaStream
  video: HTMLVideoElement
  canvas: HTMLCanvasElement
  ws: WebSocket | null
  animId: number
  reconnectTimer: number | null
  reconnectAttempt: number
  stopped: boolean
  wsConnected: boolean
  error: string | null
}

const HIDDEN_VIDEO_CONTAINER_ID = 'mocap-browser-ingest-videos'

function getHiddenVideoContainer(): HTMLElement | null {
  if (typeof document === 'undefined' || !document.body) return null
  let container = document.getElementById(HIDDEN_VIDEO_CONTAINER_ID)
  if (!container) {
    container = document.createElement('div')
    container.id = HIDDEN_VIDEO_CONTAINER_ID
    container.setAttribute('aria-hidden', 'true')
    Object.assign(container.style, {
      position: 'fixed',
      left: '-9999px',
      top: '0',
      width: '1px',
      height: '1px',
      overflow: 'hidden',
      opacity: '0.001',
      pointerEvents: 'none',
    })
    document.body.appendChild(container)
  }
  return container
}

function waitForVideoReady(video: HTMLVideoElement, timeoutMs = 4000): Promise<void> {
  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      video.removeEventListener('loadedmetadata', onReady)
      video.removeEventListener('loadeddata', onReady)
      video.removeEventListener('canplay', onReady)
      resolve()
    }
    const onReady = () => {
      void video.play().catch(() => {})
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        finish()
      }
    }
    const timer = window.setTimeout(finish, timeoutMs)
    video.addEventListener('loadedmetadata', onReady)
    video.addEventListener('loadeddata', onReady)
    video.addEventListener('canplay', onReady)
  })
}

export function useBrowserCameraIngest(sessionId = 'main') {
  const [devices, setDevices] = useState<BrowserVideoDevice[]>([])
  const [permissionGranted, setPermissionGranted] = useState(false)
  const [localStreams, setLocalStreams] = useState<Record<string, MediaStream>>({})
  const [localCameras, setLocalCameras] = useState<Record<string, LocalBrowserCamera>>({})
  const [scanError, setScanError] = useState<string | null>(null)
  const [ingestError, setIngestError] = useState<string | null>(null)
  const activeStreamsRef = useRef<Map<string, ActiveStream>>(new Map())
  const [activeCamIds, setActiveCamIds] = useState<string[]>([])

  // Derive WebSocket Ingestion base URL
  const wsBaseUrl = (() => {
    try {
      const url = new URL(API_URL)
      const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${protocol}//${url.host}/ws/live/ingest/${sessionId}`
    } catch {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${protocol}//${window.location.host}/ws/live/ingest/${sessionId}`
    }
  })()

  const syncLocalState = useCallback(() => {
    const entries = Array.from(activeStreamsRef.current.entries())
    setActiveCamIds(entries.map(([id]) => id))

    const nextStreams: Record<string, MediaStream> = {}
    const nextCameras: Record<string, LocalBrowserCamera> = {}
    let firstError: string | null = null

    for (const [cid, entry] of entries) {
      nextStreams[cid] = entry.stream
      nextCameras[cid] = {
        camId: entry.camId,
        deviceId: entry.deviceId,
        label: entry.label,
        stream: entry.stream,
        wsConnected: entry.wsConnected,
        error: entry.error,
      }
      if (!firstError && entry.error) {
        firstError = entry.error
      }
    }

    setLocalStreams(nextStreams)
    setLocalCameras(nextCameras)
    setIngestError(firstError)
  }, [])

  // Scan and enumerate all browser video devices
  const scanDevices = useCallback(async (): Promise<BrowserVideoDevice[]> => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      setScanError('Browser camera access requires HTTPS or localhost.')
      return []
    }

    setScanError(null)
    try {
      let rawList = await navigator.mediaDevices.enumerateDevices()
      let videoList = rawList.filter((d) => d.kind === 'videoinput')

      let granted =
        videoList.length > 0 && videoList.every((d) => Boolean(d.label) && Boolean(d.deviceId))

      // If labels/deviceIds are missing (or hidden before permission), prompt for camera access
      if (!granted) {
        if (!navigator.mediaDevices.getUserMedia) {
          setPermissionGranted(false)
          setScanError('Browser camera capture requires HTTPS or localhost.')
          return []
        }
        try {
          const testStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
          granted = true
          testStream.getTracks().forEach((t) => t.stop())
          rawList = await navigator.mediaDevices.enumerateDevices()
          videoList = rawList.filter((d) => d.kind === 'videoinput')
        } catch (err) {
          // no camera at all is not a permission problem: say so, so the list says "No webcams found", not "Allow access"
          granted = err instanceof Error && (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError')
          if (granted) videoList = []
          setScanError(cameraErrorText(err, 'The camera could not be opened. Try again.'))
        }
      }

      setPermissionGranted(granted)
      const usableList = granted
        ? videoList.filter((d) => Boolean(d.deviceId))
        : []
      const finalList = usableList.length > 0 ? usableList : (granted ? videoList : [])

      const activeDeviceIds = Array.from(activeStreamsRef.current.values()).map((s) => s.deviceId)
      const formatted: BrowserVideoDevice[] = finalList.map((d, i) => ({
        deviceId: d.deviceId,
        label: d.label || `Webcam ${i + 1}`,
        inUse: activeDeviceIds.includes(d.deviceId),
      }))

      setDevices(formatted)
      return formatted
    } catch (e) {
      console.warn('Could not enumerate browser video devices:', e)
      setScanError(cameraErrorText(e, 'The list of cameras could not be read. Reload the page and try again.'))
      return []
    }
  }, [])

  // Stop a single browser stream by its camera ID
  const stopStream = useCallback(
    (camId: string, notifyBackend = true) => {
      const entry = activeStreamsRef.current.get(camId)
      if (!entry) return

      entry.stopped = true
      if (entry.reconnectTimer !== null) {
        window.clearTimeout(entry.reconnectTimer)
        entry.reconnectTimer = null
      }
      if (entry.animId) {
        cancelAnimationFrame(entry.animId)
        entry.animId = 0
      }

      if (entry.ws) {
        entry.ws.onopen = null
        entry.ws.onclose = null
        entry.ws.onerror = null
        if (
          entry.ws.readyState === WebSocket.OPEN ||
          entry.ws.readyState === WebSocket.CONNECTING
        ) {
          entry.ws.close()
        }
        entry.ws = null
      }

      entry.stream.getTracks().forEach((t) => {
        t.onended = null
        t.stop()
      })
      entry.video.srcObject = null
      entry.video.remove()

      activeStreamsRef.current.delete(camId)
      syncLocalState()
      setDevices((prev) =>
        prev.map((d) => (d.deviceId === entry.deviceId ? { ...d, inUse: false } : d)),
      )

      if (notifyBackend) {
        void fetch(`${API_URL}/api/live/cameras/remove`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cam_id: camId }),
        }).catch(() => {})
      }
    },
    [syncLocalState],
  )

  // Stop stream by device ID
  const stopStreamByDeviceId = useCallback(
    (deviceId: string) => {
      for (const [camId, entry] of activeStreamsRef.current.entries()) {
        if (entry.deviceId === deviceId) {
          stopStream(camId)
          break
        }
      }
    },
    [stopStream],
  )

  // Connect and maintain the WebSocket frame sender for an active local stream
  const connectIngestWs = useCallback(
    (entry: ActiveStream) => {
      if (entry.stopped) return

      const wsUrl = `${wsBaseUrl}/${entry.camId}?name=${encodeURIComponent(entry.label)}`
      const ws = new WebSocket(wsUrl)
      entry.ws = ws

      let lastSend = 0
      let sending = false
      const interval = 1000 / 30

      ws.onopen = () => {
        if (entry.stopped || entry.ws !== ws) {
          ws.close()
          return
        }
        entry.reconnectAttempt = 0
        entry.wsConnected = true
        entry.error = null
        syncLocalState()

        ws.send(JSON.stringify({ action: 'set_name', name: entry.label }))

        const loop = () => {
          if (entry.stopped || entry.ws !== ws || ws.readyState !== WebSocket.OPEN) {
            return
          }
          const now = performance.now()
          if (
            !sending &&
            now - lastSend >= interval &&
            ws.bufferedAmount < 262144 &&
            entry.video.readyState >= 2
          ) {
            const vw = entry.video.videoWidth
            const vh = entry.video.videoHeight
            if (vw > 0 && vh > 0) {
              entry.canvas.width = vw
              entry.canvas.height = vh
              const ctx = entry.canvas.getContext('2d')
              if (ctx) {
                ctx.drawImage(entry.video, 0, 0, vw, vh)
                sending = true
                entry.canvas.toBlob(
                  (blob) => {
                    sending = false
                    if (
                      !entry.stopped &&
                      entry.ws === ws &&
                      blob &&
                      ws.readyState === WebSocket.OPEN
                    ) {
                      ws.send(blob)
                      lastSend = performance.now()
                    }
                  },
                  'image/jpeg',
                  0.72,
                )
              }
            }
          }
          entry.animId = requestAnimationFrame(loop)
        }
        entry.animId = requestAnimationFrame(loop)
      }

      ws.onerror = () => {
        if (entry.stopped || entry.ws !== ws) return
        entry.wsConnected = false
        entry.error = 'Unable to reach live tracking server for pose detection.'
        syncLocalState()
      }

      ws.onclose = (event) => {
        if (entry.animId) {
          cancelAnimationFrame(entry.animId)
          entry.animId = 0
        }
        if (entry.stopped || entry.ws !== ws) return

        entry.wsConnected = false
        entry.ws = null

        if (event.code === 1008) {
          entry.error = event.reason || 'Tracking server rejected camera stream.'
          syncLocalState()
          return
        }

        const delayMs = Math.min(8000, 1000 * Math.pow(2, entry.reconnectAttempt))
        entry.reconnectAttempt += 1
        entry.error = 'Tracking server disconnected. Reconnecting…'
        syncLocalState()

        entry.reconnectTimer = window.setTimeout(() => {
          entry.reconnectTimer = null
          connectIngestWs(entry)
        }, delayMs)
      }
    },
    [wsBaseUrl, syncLocalState],
  )

  // Start capturing and streaming a specific browser video device
  const startStream = useCallback(
    async (camId: string, deviceId: string, label: string) => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('Browser camera capture requires HTTPS or localhost.')
      }

      // If already streaming this camId, stop first
      if (activeStreamsRef.current.has(camId)) {
        stopStream(camId)
      }

      const videoConstraints: MediaTrackConstraints = {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      }
      if (deviceId) {
        videoConstraints.deviceId = { exact: deviceId }
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      })

      const video = document.createElement('video')
      video.autoplay = true
      video.muted = true
      video.playsInline = true
      video.srcObject = stream

      // Attach offscreen in DOM so browsers keep decoding frames even when 2D tiles unmount (3D view)
      const hiddenHost = getHiddenVideoContainer()
      if (hiddenHost) {
        hiddenHost.appendChild(video)
      }

      await waitForVideoReady(video)
      await video.play().catch(() => {})

      const canvas = document.createElement('canvas')
      const entry: ActiveStream = {
        camId,
        deviceId,
        label,
        stream,
        video,
        canvas,
        ws: null,
        animId: 0,
        reconnectTimer: null,
        reconnectAttempt: 0,
        stopped: false,
        wsConnected: false,
        error: null,
      }

      stream.getVideoTracks().forEach((track) => {
        track.onended = () => {
          stopStream(camId)
        }
      })

      activeStreamsRef.current.set(camId, entry)
      syncLocalState()
      setDevices((prev) =>
        prev.map((d) => (d.deviceId === deviceId ? { ...d, inUse: true } : d)),
      )

      connectIngestWs(entry)
    },
    [stopStream, syncLocalState, connectIngestWs],
  )

  // Start multiple devices concurrently
  const startMultipleDevices = useCallback(
    async (
      selectedList: Array<{ deviceId: string; label: string }>,
      existingCamIds: string[] = [],
    ) => {
      const results: Array<{ deviceId: string; camId: string; success: boolean; error?: string }> = []
      const reservedIds = new Set<string>([
        ...activeStreamsRef.current.keys(),
        ...existingCamIds,
      ])

      for (let i = 0; i < selectedList.length; i++) {
        const item = selectedList[i]
        // Check if device already has an active stream
        let existingCamId: string | undefined
        for (const [cid, s] of activeStreamsRef.current.entries()) {
          if (s.deviceId === item.deviceId) {
            existingCamId = cid
            break
          }
        }

        let camId = existingCamId
        if (!camId) {
          camId = allocateBrowserCamId(reservedIds)
        } else {
          reservedIds.add(camId)
        }

        try {
          await startStream(camId, item.deviceId, item.label)
          results.push({ deviceId: item.deviceId, camId, success: true })
        } catch (e) {
          results.push({
            deviceId: item.deviceId,
            camId,
            success: false,
            error: cameraErrorText(e, 'The camera could not be started. Try again.'),
          })
        }
      }

      await scanDevices()
      return results
    },
    [startStream, scanDevices],
  )

  // Check if a deviceId is currently streaming
  const isStreamingDevice = useCallback((deviceId: string) => {
    for (const s of activeStreamsRef.current.values()) {
      if (s.deviceId === deviceId) return true
    }
    return false
  }, [])

  const clearIngestError = useCallback(() => {
    setIngestError(null)
  }, [])

  // Stop all streams on unmount
  useEffect(() => {
    return () => {
      activeStreamsRef.current.forEach((entry) => {
        entry.stopped = true
        if (entry.reconnectTimer !== null) {
          window.clearTimeout(entry.reconnectTimer)
          entry.reconnectTimer = null
        }
        if (entry.animId) {
          cancelAnimationFrame(entry.animId)
          entry.animId = 0
        }
        if (entry.ws) {
          entry.ws.onopen = null
          entry.ws.onclose = null
          entry.ws.onerror = null
          if (
            entry.ws.readyState === WebSocket.OPEN ||
            entry.ws.readyState === WebSocket.CONNECTING
          ) {
            entry.ws.close()
          }
          entry.ws = null
        }
        entry.stream.getTracks().forEach((t) => {
          t.onended = null
          t.stop()
        })
        entry.video.srcObject = null
        entry.video.remove()
      })
      activeStreamsRef.current.clear()
    }
  }, [])

  return {
    devices,
    permissionGranted,
    activeCamIds,
    localStreams,
    localCameras,
    scanError,
    ingestError,
    clearIngestError,
    scanDevices,
    startStream,
    stopStream,
    stopStreamByDeviceId,
    startMultipleDevices,
    isStreamingDevice,
  }
}
