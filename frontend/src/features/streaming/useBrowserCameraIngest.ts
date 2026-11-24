import { useCallback, useEffect, useRef, useState } from 'react'
import { API_URL } from '@/lib/api'

export interface BrowserVideoDevice {
  deviceId: string
  label: string
  inUse?: boolean
}

interface ActiveStream {
  camId: string
  deviceId: string
  label: string
  stream: MediaStream
  video: HTMLVideoElement
  canvas: HTMLCanvasElement
  ws: WebSocket
  animId: number
}

export function useBrowserCameraIngest(sessionId = 'main') {
  const [devices, setDevices] = useState<BrowserVideoDevice[]>([])
  const [permissionGranted, setPermissionGranted] = useState(false)
  const [localStreams, setLocalStreams] = useState<Record<string, MediaStream>>({})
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

  // Scan and enumerate all browser video devices
  const scanDevices = useCallback(async (): Promise<BrowserVideoDevice[]> => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return []
    }

    try {
      let rawList = await navigator.mediaDevices.enumerateDevices()
      let videoList = rawList.filter((d) => d.kind === 'videoinput')

      // If labels are empty, the browser has not yet been granted camera permission
      if (videoList.some((d) => !d.label)) {
        try {
          const testStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
          setPermissionGranted(true)
          testStream.getTracks().forEach((t) => t.stop())
          rawList = await navigator.mediaDevices.enumerateDevices()
          videoList = rawList.filter((d) => d.kind === 'videoinput')
        } catch {
          // Permission denied or cancelled by user
        }
      } else {
        setPermissionGranted(true)
      }

      const activeDeviceIds = Array.from(activeStreamsRef.current.values()).map((s) => s.deviceId)
      const formatted: BrowserVideoDevice[] = videoList.map((d, i) => ({
        deviceId: d.deviceId,
        label: d.label || `Webcam ${i + 1}`,
        inUse: activeDeviceIds.includes(d.deviceId),
      }))

      setDevices(formatted)
      return formatted
    } catch (e) {
      console.warn('Could not enumerate browser video devices:', e)
      return []
    }
  }, [])

  // Stop a single browser stream by its camera ID
  const stopStream = useCallback((camId: string) => {
    const entry = activeStreamsRef.current.get(camId)
    if (entry) {
      if (entry.animId) cancelAnimationFrame(entry.animId)
      entry.stream.getTracks().forEach((t) => t.stop())
      if (entry.ws.readyState === WebSocket.OPEN || entry.ws.readyState === WebSocket.CONNECTING) {
        entry.ws.close()
      }
      activeStreamsRef.current.delete(camId)
      setActiveCamIds(Array.from(activeStreamsRef.current.keys()))
      setLocalStreams((prev) => {
        const next = { ...prev }
        delete next[camId]
        return next
      })
      setDevices((prev) =>
        prev.map((d) => (d.deviceId === entry.deviceId ? { ...d, inUse: false } : d)),
      )
      void fetch(`${API_URL}/api/live/cameras/remove`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cam_id: camId }),
      }).catch(() => {})
    }
  }, [])

  // Stop stream by device ID
  const stopStreamByDeviceId = useCallback((deviceId: string) => {
    for (const [camId, entry] of activeStreamsRef.current.entries()) {
      if (entry.deviceId === deviceId) {
        stopStream(camId)
        break
      }
    }
  }, [stopStream])

  // Start capturing and streaming a specific browser video device
  const startStream = useCallback(
    async (camId: string, deviceId: string, label: string) => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        return {
          success: false,
          error: 'Browser camera capture requires HTTPS or localhost.',
        }
      }

      // If already streaming this camId, stop first
      if (activeStreamsRef.current.has(camId)) {
        stopStream(camId)
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            deviceId: { exact: deviceId },
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30 },
          },
          audio: false,
        })

        const video = document.createElement('video')
        video.autoplay = true
        video.muted = true
        video.playsInline = true
        video.srcObject = stream

        // Wait until video has dimensions
        await new Promise<void>((resolve) => {
          if (video.videoWidth > 0 && video.videoHeight > 0) {
            resolve()
          } else {
            video.onloadedmetadata = () => {
              void video.play().catch(() => {})
              resolve()
            }
          }
        })
        await video.play().catch(() => {})

        const canvas = document.createElement('canvas')
        const wsUrl = `${wsBaseUrl}/${camId}?name=${encodeURIComponent(label)}`
        const ws = new WebSocket(wsUrl)

        ws.onclose = () => {
          stopStream(camId)
        }
        ws.onerror = () => {
          stopStream(camId)
        }
        stream.getVideoTracks().forEach((track) => {
          track.onended = () => {
            stopStream(camId)
          }
        })

        let animId = 0
        let lastSend = 0
        let sending = false
        const interval = 1000 / 30

        ws.onopen = () => {
          ws.send(JSON.stringify({ action: 'set_name', name: label }))
          const loop = () => {
            const now = performance.now()
            if (!sending && now - lastSend >= interval && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 65536) {
              const vw = video.videoWidth || 640
              const vh = video.videoHeight || 480
              if (vw > 0 && vh > 0) {
                canvas.width = vw
                canvas.height = vh
                const ctx = canvas.getContext('2d')
                if (ctx) {
                  ctx.drawImage(video, 0, 0, vw, vh)
                  sending = true
                  canvas.toBlob(
                    (blob) => {
                      sending = false
                      if (blob && ws.readyState === WebSocket.OPEN) {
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
            animId = requestAnimationFrame(loop)
          }
          animId = requestAnimationFrame(loop)
        }

        const entry: ActiveStream = {
          camId,
          deviceId,
          label,
          stream,
          video,
          canvas,
          ws,
          animId,
        }

        activeStreamsRef.current.set(camId, entry)
        setActiveCamIds(Array.from(activeStreamsRef.current.keys()))
        setLocalStreams((prev) => ({ ...prev, [camId]: stream }))
        setDevices((prev) =>
          prev.map((d) => (d.deviceId === deviceId ? { ...d, inUse: true } : d)),
        )
      } catch (e) {
        console.error(`Failed to start browser stream for ${camId}:`, e)
        throw e
      }
    },
    [wsBaseUrl, stopStream],
  )

  // Start multiple devices concurrently
  const startMultipleDevices = useCallback(
    async (selectedList: Array<{ deviceId: string; label: string }>) => {
      const results: Array<{ deviceId: string; camId: string; success: boolean; error?: string }> = []
      const reservedIds = new Set(activeStreamsRef.current.keys())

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
          let nextIdx = 0
          while (reservedIds.has(`cam_${nextIdx}`)) {
            nextIdx++
          }
          camId = `cam_${nextIdx}`
        }
        reservedIds.add(camId)
        try {
          await startStream(camId, item.deviceId, item.label)
          results.push({ deviceId: item.deviceId, camId, success: true })
        } catch (e) {
          results.push({
            deviceId: item.deviceId,
            camId,
            success: false,
            error: e instanceof Error ? e.message : 'Failed to start device stream',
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

  // Stop all streams on unmount
  useEffect(() => {
    return () => {
      activeStreamsRef.current.forEach((entry) => {
        if (entry.animId) cancelAnimationFrame(entry.animId)
        entry.stream.getTracks().forEach((t) => t.stop())
        if (entry.ws.readyState === WebSocket.OPEN || entry.ws.readyState === WebSocket.CONNECTING) {
          entry.ws.close()
        }
      })
      activeStreamsRef.current.clear()
    }
  }, [])

  return {
    devices,
    permissionGranted,
    activeCamIds,
    localStreams,
    scanDevices,
    startStream,
    stopStream,
    stopStreamByDeviceId,
    startMultipleDevices,
    isStreamingDevice,
  }
}
