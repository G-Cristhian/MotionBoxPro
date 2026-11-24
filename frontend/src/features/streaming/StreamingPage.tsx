import { useEffect, useRef, useState, useCallback } from 'react'
import { useAuth } from '@/app/AuthProvider'
import { displayName } from '@/lib/auth'
import { API_URL } from '@/lib/api'
import { rangeFill } from '@/lib/rangeFill'
import {
  AlertIcon,
  CheckIcon,
  CloseIcon,
  DeviceIcon,
  InfoIcon,
  PlusIcon,
} from '@/components/ui/Icons'

import { CameraFeedTile } from './CameraFeedTile'
import { LiveSpatialViewport } from './LiveSpatialViewport'
import { AddCameraModal } from './AddCameraModal'
import { CameraSyncModal } from './CameraSyncModal'
import { useClapDetector } from './useClapDetector'
import { useBrowserCameraIngest } from './useBrowserCameraIngest'
import './streaming.css'

type ViewportMode = 'grid' | '3d' | 'split' | 'pip'
type GridSubLayout = 'quad' | 'split' | 'single'

interface Landmark2D {
  x: number
  y: number
  z?: number
  visibility?: number
}

interface CameraSnapshot {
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

function formatElapsed(seconds: number) {
  const m = Math.floor(seconds / 60)
    .toString()
    .padStart(2, '0')
  const s = (seconds % 60).toString().padStart(2, '0')
  return `${m}:${s}`
}

export function StreamingPage() {
  const { user: account } = useAuth()
  const [tab, setTab] = useState<'capture' | 'cameras' | 'tips'>('capture')
  const [viewportMode, setViewportMode] = useState<ViewportMode>('split')
  const [gridSubLayout, setGridSubLayout] = useState<GridSubLayout>('split')

  // Live WebSocket state
  const [cameras, setCameras] = useState<Record<string, CameraSnapshot>>({})
  const [pose3D, setPose3D] = useState<{
    source: string
    joints: any
  } | null>(null)
  const [calibrated, setCalibrated] = useState(false)
  const [tposeStatus, setTposeStatus] = useState<any>(null)
  const [detectedDevices, setDetectedDevices] = useState<any[]>([])
  const [wsConnected, setWsConnected] = useState(false)

  // Capture controls
  const [performer, setPerformer] = useState('self')
  const [modelEngine, setModelEngine] = useState('mediapipe')
  const [smoothing, setSmoothing] = useState(1.8)
  const [clapEnabled, setClapEnabled] = useState(true)

  // Recording state
  const [recording, setRecording] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [completedTake, setCompletedTake] = useState<{
    take_id: string
    duration_s: number
    cameras: string[]
  } | null>(null)

  // Modals
  const [addCameraOpen, setAddCameraOpen] = useState(false)
  const [syncModalOpen, setSyncModalOpen] = useState(false)
  const [alertDismissed, setAlertDismissed] = useState(false)

  // Browser multi-camera streaming ingestion
  const browserIngest = useBrowserCameraIngest('main')

  const wsRef = useRef<WebSocket | null>(null)

  // Derive WebSocket URL
  const wsUrl = (() => {
    try {
      const url = new URL(API_URL)
      const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${protocol}//${url.host}/ws/live`
    } catch {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${protocol}//${window.location.host}/ws/live`
    }
  })()

  // Connect studio WebSocket
  useEffect(() => {
    let reconnectTimeout: number
    const connect = () => {
      const ws = new WebSocket(wsUrl)
      wsRef.current = ws

      ws.onopen = () => {
        setWsConnected(true)
        ws.send(JSON.stringify({ action: 'list_devices' }))
      }

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data)
          if (data.type === 'init' || data.type === 'devices') {
            if (data.devices) setDetectedDevices(data.devices)
            if (data.model_type) setModelEngine(data.model_type)
            if (data.calibrated !== undefined) setCalibrated(data.calibrated)
            if (data.tpose) setTposeStatus(data.tpose)
          } else if (data.type === 'stream_update') {
            if (data.cameras) setCameras(data.cameras)
            if (data.pose_3d !== undefined) setPose3D(data.pose_3d)
            if (data.calibrated !== undefined) setCalibrated(data.calibrated)
            if (data.tpose) setTposeStatus(data.tpose)
            if (data.recording?.is_recording !== undefined) {
              setRecording(data.recording.is_recording)
            }
          } else if (data.type === 'camera_removed') {
            if (data.cam_id) {
              setCameras((prev) => {
                const next = { ...prev }
                delete next[data.cam_id]
                return next
              })
            }
          } else if (data.type === 'recording_started') {
            setRecording(true)
            setElapsed(0)
            setCompletedTake(null)
          } else if (data.type === 'recording_stopped') {
            setRecording(false)
            setCompletedTake({
              take_id: data.take_id,
              duration_s: data.duration_s || 0,
              cameras: data.cameras || Object.keys(cameras),
            })
          }
        } catch {
          // ignore malformed message
        }
      }

      ws.onclose = () => {
        setWsConnected(false)
        reconnectTimeout = window.setTimeout(connect, 2000)
      }
    }

    connect()
    return () => {
      clearTimeout(reconnectTimeout)
      wsRef.current?.close()
    }
  }, [wsUrl])

  // Recording timer
  useEffect(() => {
    if (!recording) return
    const id = window.setInterval(() => setElapsed((e) => e + 1), 1000)
    return () => window.clearInterval(id)
  }, [recording])

  // Find primary landmarks for visual clap detection
  const primaryLandmarks = Object.values(cameras).find((c) => c.landmarks_2d && c.landmarks_2d.length > 0)?.landmarks_2d

  // Start / Stop recording actions
  const startRecording = useCallback(async () => {
    try {
      await fetch(`${API_URL}/api/live/recording/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
    } catch (e) {
      console.error('Failed to start recording:', e)
    }
  }, [])

  const stopRecording = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/live/recording/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auto_process: false }),
      })
      const data = await res.json()
      if (data.ok) {
        setCompletedTake({
          take_id: data.take_id,
          duration_s: data.duration_s,
          cameras: data.cameras,
        })
      }
    } catch (e) {
      console.error('Failed to stop recording:', e)
    }
  }, [])

  const toggleRecording = useCallback(() => {
    if (recording) {
      void stopRecording()
    } else {
      void startRecording()
    }
  }, [recording, startRecording, stopRecording])

  // Hybrid Clap Detector hook
  const { audioArmed, audioLevel } = useClapDetector({
    enabled: clapEnabled,
    onClap: toggleRecording,
    landmarks2D: primaryLandmarks,
  })

  // Keyboard shortcut: Press R to start/stop take
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      if (e.key === 'r' || e.key === 'R') {
        e.preventDefault()
        toggleRecording()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [toggleRecording])

  // Add Camera handler
  const handleAddCamera = async (camId: string, source: string | number, name: string) => {
    await fetch(`${API_URL}/api/live/cameras/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cam_id: camId, source, name }),
    })
    wsRef.current?.send(JSON.stringify({ action: 'list_devices' }))
  }

  // Remove Camera handler
  const handleRemoveCamera = async (camId: string) => {
    browserIngest.stopStream(camId)
    try {
      await fetch(`${API_URL}/api/live/cameras/remove`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cam_id: camId }),
      })
    } catch (e) {
      console.error('Failed to remove camera on server:', e)
    }
    setCameras((prev) => {
      const next = { ...prev }
      delete next[camId]
      return next
    })
  }

  // Engine switch handler
  const handleSwitchEngine = async (engine: string) => {
    setModelEngine(engine)
    await fetch(`${API_URL}/api/live/model/engine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model_type: engine }),
    })
  }

  // T-Pose recalibration handler
  const handleTriggerTPose = async () => {
    await fetch(`${API_URL}/api/live/tpose/force`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
  }

  // Process take handoff to pipeline
  const handleProcessTake = async (
    offsets: Record<string, number>,
    heightM: number,
    smoother: string,
  ) => {
    if (!completedTake) return
    const clapTimes: Record<string, number> = {}
    for (const cid of completedTake.cameras) {
      clapTimes[cid] = (offsets[cid] || 0) / 30.0
    }

    await fetch(`${API_URL}/api/live/recording/process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        take_id: completedTake.take_id,
        performer_height_m: heightM,
        smoother,
        clap_times: clapTimes,
      }),
    })
  }

  // Merge backend broadcast cameras with active local browser camera streams
  const mergedCameras: Record<string, CameraSnapshot> = { ...cameras }
  for (const [camId, stream] of Object.entries(browserIngest.localStreams)) {
    if (!mergedCameras[camId]) {
      const dev = browserIngest.devices.find((d) => d.inUse)
      mergedCameras[camId] = {
        cam_id: camId,
        name: dev?.label || `Browser (${camId})`,
        source: 'browser',
        status: 'running',
        fps: 30,
        latency_ms: 0,
        width: 1280,
        height: 720,
        landmarks_2d: null,
        image: null,
        localStream: stream,
      }
    } else {
      mergedCameras[camId] = {
        ...mergedCameras[camId],
        localStream: stream,
      }
    }
  }

  const cameraList = Object.values(mergedCameras)
  const activeCount = cameraList.filter((c) => c.status === 'running').length
  const hasMultipleCameras = activeCount >= 2

  return (
    <div className="record">
      {/* Sidebar Controls */}
      <aside className="record__side">
        <div className="record__tabs" role="tablist" aria-label="Studio Setup Tabs">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'capture'}
            onClick={() => setTab('capture')}
          >
            Capture
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'cameras'}
            onClick={() => setTab('cameras')}
          >
            Cameras ({activeCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tips'}
            onClick={() => setTab('tips')}
          >
            Setup Guide
          </button>
        </div>

        {tab === 'capture' && (
          <>
            <div className="record__form">
              <label className="field">
                <span className="field__label">Performer</span>
                <span className="field__hint">Assign who is being recorded.</span>
                <select
                  className="select"
                  value={performer}
                  onChange={(e) => setPerformer(e.target.value)}
                >
                  <option value="self">{account ? displayName(account) : 'You'}</option>
                  <option value="guest">Guest Performer</option>
                </select>
              </label>

              <label className="field">
                <span className="field__label">Tracking Engine</span>
                <span className="field__hint">Switch between MediaPipe CPU and RTMPose GPU.</span>
                <select
                  className="select"
                  value={modelEngine}
                  onChange={(e) => handleSwitchEngine(e.target.value)}
                >
                  <option value="mediapipe">MediaPipe (CPU Default · 33 Keypoints)</option>
                  <option value="rtmpose">RTMPose (GPU Accelerated · DirectML)</option>
                </select>
              </label>

              <div className="field">
                <span className="field__label">1-Euro Smoothing Filter</span>
                <span className="field__hint">Eliminates jitter at rest without lag during fast moves.</span>
                <div className="slider" style={{ marginTop: 12 }}>
                  <input
                    type="range"
                    min={0.5}
                    max={4.0}
                    step={0.1}
                    value={smoothing}
                    style={rangeFill(smoothing, 0.5, 4.0)}
                    aria-label="Smoothing filter"
                    onChange={(e) => setSmoothing(Number(e.target.value))}
                  />
                  <span className="slider__value">{smoothing.toFixed(1)}x</span>
                </div>
              </div>

              <div className="field">
                <span className="field__label">Trigger & Activation</span>
                <div className="record__checks">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={clapEnabled}
                      onChange={(e) => setClapEnabled(e.target.checked)}
                    />
                    Hybrid Clap-to-Record (Mic Audio + Wrist Collision)
                  </label>
                  {clapEnabled && audioArmed && (
                    <div className="clap-meter" aria-label="Microphone audio level">
                      <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>Mic:</span>
                      <div className="clap-meter__track">
                        <div className="clap-meter__fill" style={{ width: `${audioLevel}%` }} />
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* T-Pose Calibration Card */}
              <div
                style={{
                  padding: 14,
                  borderRadius: 'var(--r-md)',
                  border: '1px solid var(--line)',
                  background: 'var(--surface-2)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span style={{ fontSize: 13, fontWeight: 700 }}>Auto T-Pose Calibration</span>
                  <span
                    className={`badge ${
                      tposeStatus?.calibrated ? 'badge--suit' : 'badge--ai'
                    }`}
                  >
                    {tposeStatus?.calibrated ? 'Calibrated' : 'Stand in T-Pose'}
                  </span>
                </div>
                <p className="page-sub" style={{ fontSize: 12.5, margin: 0 }}>
                  Stand upright in a T-pose for 1.2s to calibrate floor plane and limb lengths.
                </p>
                <button
                  type="button"
                  className="btn btn--sm btn--ghost"
                  onClick={handleTriggerTPose}
                >
                  Recalibrate T-Pose Now
                </button>
              </div>
            </div>

            <div className="record__foot">
              <button
                type="button"
                className={`btn btn--block ${recording ? 'btn--ghost' : 'btn--pink'}`}
                style={{ height: 48, fontSize: 16 }}
                onClick={toggleRecording}
              >
                <span className="dot dot--rec" />
                {recording ? `Stop recording · ${formatElapsed(elapsed)}` : 'Start recording (R)'}
              </button>
            </div>
          </>
        )}

        {tab === 'cameras' && (
          <div className="camlist">
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                style={{ flex: 1 }}
                onClick={() => setAddCameraOpen(true)}
              >
                <PlusIcon size={16} /> Add Camera
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setAddCameraOpen(true)}
              >
                <DeviceIcon size={16} /> Phone QR
              </button>
            </div>

            {cameraList.length === 0 ? (
              <div
                style={{
                  padding: '30px 20px',
                  textAlign: 'center',
                  color: 'var(--muted)',
                  border: '1.5px dashed var(--line)',
                  borderRadius: 'var(--r-md)',
                }}
              >
                No cameras connected yet. Click <strong>Add Camera</strong> or scan the phone QR code to start streaming.
              </div>
            ) : (
              cameraList.map((cam) => (
                <div className="camlist__item" key={cam.cam_id}>
                  <span className={`dot ${cam.status === 'running' ? 'dot--live' : 'dot--off'}`} />
                  <div className="stack" style={{ gap: 2 }}>
                    <strong>{cam.name || cam.cam_id}</strong>
                    <span className="camlist__meta">
                      {cam.width}x{cam.height} · {cam.fps} fps · {cam.latency_ms}ms
                    </span>
                  </div>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="btn btn--sm btn--ghost"
                    onClick={() => handleRemoveCamera(cam.cam_id)}
                    aria-label={`Remove camera ${cam.cam_id}`}
                  >
                    Disconnect
                  </button>
                </div>
              ))
            )}

            <div className="note" style={{ marginTop: 12 }}>
              <InfoIcon />
              <span>
                Cameras stream directly to the backend. Network streams and mobile phone cameras are genlocked via client timestamping.
              </span>
            </div>
          </div>
        )}

        {tab === 'tips' && (
          <div className="stack" style={{ gap: 14 }}>
            <div className="diag-card">
              <span className="diag-card__title">
                <CheckIcon size={16} /> Recommended 2+ Camera Placement
              </span>
              <p className="diag-card__body">
                Position your cameras at a <strong>60° to 90° angle</strong> relative to each other (e.g. one front, one 45°–90° to the side). This provides maximum triangulation depth and eliminates limb self-occlusion.
              </p>
            </div>

            <div className="diag-card">
              <span className="diag-card__title">
                <CheckIcon size={16} /> Performer Height & Frame Margin
              </span>
              <p className="diag-card__body">
                Make sure the performer&apos;s full body (from top of head to the soles of the shoes) remains inside the video frame during movement. If feet are cut off, floor plane alignment accuracy drops.
              </p>
            </div>

            <div className="diag-card">
              <span className="diag-card__title">
                <CheckIcon size={16} /> Lighting & Shutter Speed
              </span>
              <p className="diag-card__body">
                Ensure adequate, diffuse lighting. Low-light environments increase camera shutter exposure times, introducing motion blur during rapid arm and leg movements.
              </p>
            </div>
          </div>
        )}
      </aside>

      {/* Main Studio Viewport Area */}
      <section className="record__main">
        {/* Status Bar */}
        <div className="record__statusbar">
          <span className="chip chip--static">
            <span
              className={`dot ${
                wsConnected && activeCount > 0 ? 'dot--live' : 'dot--warn'
              }`}
            />
            {wsConnected ? 'Backend Connected' : 'Connecting to API…'}
          </span>

          <span className="chip chip--static">
            {activeCount} of {cameraList.length} cameras active
          </span>

          {calibrated && (
            <span className="chip chip--static" style={{ color: 'var(--purple)', fontWeight: 700 }}>
              Metric 3D Calibrated
            </span>
          )}

          {recording && (
            <span className="chip chip--static" style={{ color: 'var(--pink)', fontWeight: 700 }}>
              <span className="dot dot--rec" />
              Recording {formatElapsed(elapsed)}
            </span>
          )}

          <span className="spacer" />

          {/* Layout Option B Switcher */}
          <div className="record__layout-group" role="group" aria-label="Viewport Layout Mode">
            <button
              type="button"
              className={`record__layout-btn ${viewportMode === 'grid' ? 'record__layout-btn--active' : ''}`}
              onClick={() => setViewportMode('grid')}
            >
              2D Grid
            </button>
            <button
              type="button"
              className={`record__layout-btn ${viewportMode === '3d' ? 'record__layout-btn--active' : ''}`}
              onClick={() => setViewportMode('3d')}
            >
              3D Spatial
            </button>
            <button
              type="button"
              className={`record__layout-btn ${viewportMode === 'split' ? 'record__layout-btn--active' : ''}`}
              onClick={() => setViewportMode('split')}
            >
              Split View
            </button>
            <button
              type="button"
              className={`record__layout-btn ${viewportMode === 'pip' ? 'record__layout-btn--active' : ''}`}
              onClick={() => setViewportMode('pip')}
            >
              PiP
            </button>
          </div>

          {viewportMode === 'grid' && (
            <select
              className="select"
              style={{ width: 'auto', marginTop: 0, padding: '4px 8px', fontSize: 12 }}
              value={gridSubLayout}
              aria-label="Grid tile layout"
              onChange={(e) => setGridSubLayout(e.target.value as GridSubLayout)}
            >
              <option value="quad">Quad (4 tiles)</option>
              <option value="split">Split (2 tiles)</option>
              <option value="single">Single (1 tile)</option>
            </select>
          )}
        </div>

        {/* 2+ Camera Recommendation Banner */}
        {!hasMultipleCameras && !alertDismissed && (
          <div className="alert" role="status">
            <AlertIcon />
            <span>
              <b>2 or more cameras recommended.</b> You currently have {activeCount} camera active. Connect your wireless phone or a second webcam to enable multi-camera 3D metric reconstruction.
            </span>
            <span className="spacer" />
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              onClick={() => setAddCameraOpen(true)}
            >
              Add Camera
            </button>
            <button
              type="button"
              className="iconbtn"
              aria-label="Dismiss 2-camera recommendation"
              onClick={() => setAlertDismissed(true)}
            >
              <CloseIcon size={16} />
            </button>
          </div>
        )}

        {/* Post-Recording Option B Completion Card */}
        {completedTake && (
          <div
            style={{
              padding: 16,
              borderRadius: 'var(--r-md)',
              border: '1.5px solid var(--purple)',
              background: 'var(--purple-50)',
              display: 'flex',
              alignItems: 'center',
              gap: 16,
              flexWrap: 'wrap',
            }}
            role="status"
          >
            <CheckIcon size={22} className="text-purple" />
            <div className="stack" style={{ gap: 2 }}>
              <strong>Take {completedTake.take_id} Recorded ({completedTake.duration_s}s)</strong>
              <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                Raw camera feeds encoded from live streams. Adjust camera sync if needed.
              </span>
            </div>
            <span className="spacer" />
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => setSyncModalOpen(true)}
            >
              Adjust Camera Sync
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => handleProcessTake({}, 1.75, 'savgol')}
            >
              Process 3D Motion (BVH)
            </button>
          </div>
        )}

        {/* Main Viewport Container */}
        <div className="record__viewport-container">
          {viewportMode === 'grid' && (
            <div className="record__grid" data-layout={gridSubLayout}>
              {cameraList.map((cam) => (
                <CameraFeedTile
                  key={cam.cam_id}
                  camera={cam}
                  recording={recording}
                  elapsedText={formatElapsed(elapsed)}
                  onRemove={handleRemoveCamera}
                />
              ))}
              {cameraList.length === 0 && (
                <div className="camtile camtile--offline">
                  <span>No cameras connected · Click Add Camera in sidebar</span>
                </div>
              )}
            </div>
          )}

          {viewportMode === '3d' && (
            <LiveSpatialViewport pose3D={pose3D} calibrated={calibrated} />
          )}

          {viewportMode === 'split' && (
            <div className="record__split-view">
              <div className="record__grid" data-layout="single">
                {cameraList.map((cam) => (
                  <CameraFeedTile
                    key={cam.cam_id}
                    camera={cam}
                    recording={recording}
                    elapsedText={formatElapsed(elapsed)}
                    onRemove={handleRemoveCamera}
                  />
                ))}
                {cameraList.length === 0 && (
                  <div className="camtile camtile--offline">
                    <span>No cameras connected</span>
                  </div>
                )}
              </div>
              <LiveSpatialViewport pose3D={pose3D} calibrated={calibrated} />
            </div>
          )}

          {viewportMode === 'pip' && (
            <div className="record__pip-view">
              <LiveSpatialViewport pose3D={pose3D} calibrated={calibrated} />
              <div className="record__pip-overlay">
                {cameraList.slice(0, 2).map((cam) => (
                  <div key={cam.cam_id} style={{ height: 160 }}>
                    <CameraFeedTile
                      camera={cam}
                      recording={recording}
                      elapsedText={formatElapsed(elapsed)}
                      onRemove={handleRemoveCamera}
                    />
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Add Camera & Phone QR Modal */}
      <AddCameraModal
        open={addCameraOpen}
        onClose={() => setAddCameraOpen(false)}
        detectedDevices={detectedDevices}
        onAddCamera={handleAddCamera}
        browserDevices={browserIngest.devices}
        permissionGranted={browserIngest.permissionGranted}
        onScanBrowserDevices={browserIngest.scanDevices}
        onStartBrowserDevices={browserIngest.startMultipleDevices}
        onStopBrowserDevice={browserIngest.stopStreamByDeviceId}
        isStreamingDevice={browserIngest.isStreamingDevice}
      />

      {/* Post-Recording Sync & Offset Modal (Option B) */}
      {completedTake && (
        <CameraSyncModal
          open={syncModalOpen}
          onClose={() => setSyncModalOpen(false)}
          takeId={completedTake.take_id}
          duration={completedTake.duration_s}
          cameras={completedTake.cameras}
          onProcess={handleProcessTake}
        />
      )}
    </div>
  )
}
