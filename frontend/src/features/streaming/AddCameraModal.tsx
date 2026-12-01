import { useState, useEffect, useRef } from 'react'
import { API_URL } from '@/lib/api'
import { CameraIcon } from '@/components/ui/Icons'
import { Modal } from '@/components/ui/Modal'
import { QRCodeView } from '@/components/ui/QRCodeView'
import { isLoopbackHost, resolvePhoneOrigin } from './streamingHelpers'
import type { BrowserVideoDevice } from './useBrowserCameraIngest'

function newPhoneCamId(): string {
  return `phone_${Math.floor(1000 + Math.random() * 9000)}`
}

interface StartDeviceResult {
  deviceId: string
  camId: string
  success: boolean
  error?: string
}

interface Props {
  open: boolean
  onClose: () => void
  detectedDevices: Array<{ index: number; name: string; available: boolean; in_use: boolean }>
  onAddCamera: (camId: string, source: string | number, name: string) => Promise<void>
  browserDevices: BrowserVideoDevice[]
  permissionGranted: boolean
  scanError?: string | null
  onScanBrowserDevices: () => Promise<BrowserVideoDevice[]>
  onStartBrowserDevices: (devices: Array<{ deviceId: string; label: string }>) => Promise<StartDeviceResult[]>
  onStopBrowserDevice: (deviceId: string) => void
  isStreamingDevice: (deviceId: string) => boolean
  onRefreshHostDevices?: () => void
}

export function AddCameraModal({
  open,
  onClose,
  detectedDevices,
  onAddCamera,
  browserDevices,
  permissionGranted,
  scanError,
  onScanBrowserDevices,
  onStartBrowserDevices,
  onStopBrowserDevice,
  isStreamingDevice,
  onRefreshHostDevices,
}: Props) {
  const [tab, setTab] = useState<'browser' | 'webcam' | 'phone' | 'network'>('browser')
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<string[]>([])
  const [customIndex, setCustomIndex] = useState('')
  const [streamUrl, setStreamUrl] = useState('')
  const [phoneCamId, setPhoneCamId] = useState(newPhoneCamId)
  const [phoneOrigin, setPhoneOrigin] = useState(() => window.location.origin)
  const [lanIps, setLanIps] = useState<string[]>([])
  const [phoneHttpsPort, setPhoneHttpsPort] = useState<number | null>(null)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [scanning, setScanning] = useState(false)

  // Generate fresh phone camera ID & discover LAN IP / HTTPS phone proxy port when opening modal
  useEffect(() => {
    if (!open) return
    setPhoneCamId(newPhoneCamId())
    let cancelled = false
    fetch(`${API_URL}/api/live/network-info`)
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        if (cancelled || !info || !Array.isArray(info.lan_ips)) return
        setLanIps(info.lan_ips)
        const httpsPort =
          typeof info.phone_https_port === 'number' && info.phone_https_port > 0
            ? info.phone_https_port
            : null
        setPhoneHttpsPort(httpsPort)
        setPhoneOrigin(resolvePhoneOrigin(window.location.origin, info.lan_ips, httpsPort))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open])

  const hasAutoScannedRef = useRef(false)
  const hasRefreshedHostRef = useRef(false)

  // Reset transient modal error/selection state when opening/closing
  useEffect(() => {
    if (!open) {
      hasAutoScannedRef.current = false
      hasRefreshedHostRef.current = false
      setSelectedDeviceIds([])
      setError(null)
    }
  }, [open])

  // Auto scan browser devices once per modal open on the browser tab
  useEffect(() => {
    if (!open) return
    if (tab === 'browser' && !hasAutoScannedRef.current && !scanning) {
      hasAutoScannedRef.current = true
      setScanning(true)
      onScanBrowserDevices().finally(() => setScanning(false))
    } else if (tab === 'webcam' && !hasRefreshedHostRef.current) {
      hasRefreshedHostRef.current = true
      onRefreshHostDevices?.()
    }
  }, [open, tab, onScanBrowserDevices, onRefreshHostDevices, scanning])

  // Drop selected IDs that are no longer available or already streaming
  useEffect(() => {
    if (!open) return
    const validAvailable = new Set(
      browserDevices.filter((d) => !isStreamingDevice(d.deviceId)).map((d) => d.deviceId),
    )
    setSelectedDeviceIds((prev) => {
      const filtered = prev.filter((id) => validAvailable.has(id))
      return filtered.length === prev.length ? prev : filtered
    })
  }, [open, browserDevices, isStreamingDevice])

  if (!open) return null

  // Construct mobile ingestion URL
  const cleanOrigin = phoneOrigin.trim().replace(/\/+$/, '') || window.location.origin
  const phoneUrl = `${cleanOrigin}/stream/cam?cam_id=${encodeURIComponent(phoneCamId)}&session=main`
  const phonePointsToLoopback = (() => {
    try {
      return isLoopbackHost(new URL(phoneUrl).hostname)
    } catch {
      return false
    }
  })()
  const phoneUsesPlainHttpLan = phoneUrl.startsWith('http://') && !phonePointsToLoopback
  const phoneUsesSelfSignedHttps = Boolean(phoneHttpsPort) && phoneUrl.startsWith('https://') && !phonePointsToLoopback

  const handleScan = async () => {
    setScanning(true)
    setError(null)
    try {
      await onScanBrowserDevices()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to scan browser cameras')
    } finally {
      setScanning(false)
    }
  }

  const toggleSelectDevice = (deviceId: string) => {
    setSelectedDeviceIds((prev) =>
      prev.includes(deviceId) ? prev.filter((id) => id !== deviceId) : [...prev, deviceId],
    )
  }

  const handleSelectAll = () => {
    const available = browserDevices.filter((d) => !isStreamingDevice(d.deviceId))
    const allSelected =
      available.length > 0 && available.every((d) => selectedDeviceIds.includes(d.deviceId))
    if (allSelected) {
      setSelectedDeviceIds([])
    } else {
      setSelectedDeviceIds(available.map((d) => d.deviceId))
    }
  }

  const handleConnectSelectedBrowserCams = async () => {
    if (selectedDeviceIds.length === 0) return
    setAdding(true)
    setError(null)
    try {
      const toConnect = browserDevices
        .filter((d) => selectedDeviceIds.includes(d.deviceId))
        .map((d) => ({ deviceId: d.deviceId, label: d.label }))

      const results = await onStartBrowserDevices(toConnect)
      const failed = Array.isArray(results) ? results.filter((r) => !r.success) : []
      if (failed.length > 0) {
        const msg = failed.find((r) => r.error)?.error || 'Failed to start selected camera stream.'
        setError(msg)
        setSelectedDeviceIds(failed.map((r) => r.deviceId))
        return
      }
      setSelectedDeviceIds([])
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to start browser camera streams')
    } finally {
      setAdding(false)
    }
  }

  const handleAddWebcam = async (idx: number, name?: string) => {
    setAdding(true)
    setError(null)
    try {
      const cid = `cam_${idx}`
      await onAddCamera(cid, idx, name || `Camera ${idx}`)
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to connect camera')
    } finally {
      setAdding(false)
    }
  }

  const handleAddNetwork = async () => {
    if (!streamUrl.trim()) return
    setAdding(true)
    setError(null)
    try {
      const cid = `net_${Date.now() % 10000}`
      await onAddCamera(cid, streamUrl.trim(), `Stream ${cid}`)
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to connect network stream')
    } finally {
      setAdding(false)
    }
  }

  const copyPhoneLink = () => {
    if (!navigator.clipboard?.writeText) {
      setError('Clipboard copy requires HTTPS or localhost; copy the URL manually from the box above.')
      return
    }
    navigator.clipboard
      .writeText(phoneUrl)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 2000)
      })
      .catch(() => {
        setError('Unable to copy link automatically; copy the URL manually from the box above.')
      })
  }

  const availableBrowserCams = browserDevices.filter((d) => !isStreamingDevice(d.deviceId))

  return (
    <Modal onClose={onClose} title="Add Cameras to Studio" icon={<CameraIcon size={20} />}>
      <div className="pop__outlined" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        <div
          className="record__tabs"
          role="tablist"
          aria-label="Camera Source Types"
          style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}
        >
          <button
            role="tab"
            aria-selected={tab === 'browser'}
            onClick={() => setTab('browser')}
            type="button"
          >
            Browser Multi-Cam
          </button>
          <button
            role="tab"
            aria-selected={tab === 'webcam'}
            onClick={() => setTab('webcam')}
            type="button"
          >
            Backend USB
          </button>
          <button
            role="tab"
            aria-selected={tab === 'phone'}
            onClick={() => setTab('phone')}
            type="button"
          >
            Wireless Phone
          </button>
          <button
            role="tab"
            aria-selected={tab === 'network'}
            onClick={() => setTab('network')}
            type="button"
          >
            Network Stream
          </button>
        </div>

        {tab === 'browser' && (
          <div className="stack" style={{ gap: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <p className="page-sub" style={{ margin: 0 }}>
                Query the browser for all attached video devices. Select multiple cameras to capture simultaneously.
              </p>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={handleScan}
                disabled={scanning}
              >
                {scanning ? 'Scanning…' : 'Scan Devices'}
              </button>
            </div>

            {browserDevices.length > 0 ? (
              <div className="stack" style={{ gap: 8 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    padding: '4px 2px',
                    fontSize: 13,
                    color: 'var(--muted)',
                  }}
                >
                  <span>Detected Cameras ({browserDevices.length})</span>
                  {availableBrowserCams.length > 1 && (
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={handleSelectAll}
                      style={{ fontSize: 12, padding: '2px 8px' }}
                    >
                      {availableBrowserCams.every((d) => selectedDeviceIds.includes(d.deviceId))
                        ? 'Deselect All'
                        : 'Select All Available'}
                    </button>
                  )}
                </div>

                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    maxHeight: 240,
                    overflowY: 'auto',
                  }}
                >
                  {browserDevices.map((dev) => {
                    const streaming = isStreamingDevice(dev.deviceId)
                    const isSelected = selectedDeviceIds.includes(dev.deviceId)
                    return (
                      <div
                        key={dev.deviceId}
                        onClick={() => !streaming && toggleSelectDevice(dev.deviceId)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '10px 14px',
                          borderRadius: 'var(--r-md)',
                          border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--line-card)'}`,
                          background: isSelected ? 'var(--surface-3)' : 'var(--surface-inset)',
                          cursor: streaming ? 'default' : 'pointer',
                          transition: 'border-color 0.15s ease',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <input
                            type="checkbox"
                            checked={isSelected || streaming}
                            disabled={streaming}
                            aria-label={`Select ${dev.label}`}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() => !streaming && toggleSelectDevice(dev.deviceId)}
                            style={{ cursor: streaming ? 'default' : 'pointer' }}
                          />
                          <span className={`dot ${streaming ? 'dot--live' : 'dot--subtle'}`} />
                          <div style={{ display: 'flex', flexDirection: 'column' }}>
                            <strong style={{ fontSize: 14 }}>{dev.label}</strong>
                            <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                              ID: {dev.deviceId.slice(0, 16)}…
                            </span>
                          </div>
                        </div>

                        {streaming ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span
                              style={{
                                fontSize: 12,
                                color: 'var(--emerald)',
                                fontWeight: 600,
                              }}
                            >
                              Streaming
                            </span>
                            <button
                              type="button"
                              className="btn btn--sm btn--ghost"
                              onClick={(e) => {
                                e.stopPropagation()
                                onStopBrowserDevice(dev.deviceId)
                              }}
                            >
                              Disconnect
                            </button>
                          </div>
                        ) : (
                          <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                            {isSelected ? 'Selected' : 'Ready'}
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>

                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={selectedDeviceIds.length === 0 || adding}
                  onClick={handleConnectSelectedBrowserCams}
                  style={{ marginTop: 6 }}
                >
                  {adding
                    ? 'Connecting Cameras…'
                    : `Start Streaming ${selectedDeviceIds.length > 0 ? `(${selectedDeviceIds.length})` : ''} Selected Camera${selectedDeviceIds.length === 1 ? '' : 's'}`}
                </button>
              </div>
            ) : (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 12,
                  padding: '24px 16px',
                  background: 'var(--surface-inset)',
                  borderRadius: 'var(--r-md)',
                  textAlign: 'center',
                }}
              >
                <p style={{ margin: 0, fontSize: 14, color: 'var(--muted)' }}>
                  {permissionGranted
                    ? 'No browser video devices found. Make sure your webcams are plugged in.'
                    : 'Click below to grant camera permissions and enumerate all connected webcams.'}
                </p>
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={handleScan}
                  disabled={scanning}
                >
                  {scanning ? 'Requesting Access…' : 'Scan & Allow Webcams'}
                </button>
              </div>
            )}
          </div>
        )}

        {tab === 'webcam' && (
          <div className="stack" style={{ gap: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <p className="page-sub" style={{ margin: 0 }}>
                Connect directly via backend OpenCV device index. Recommended only for native host capture.
              </p>
              {onRefreshHostDevices && (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={onRefreshHostDevices}
                >
                  Refresh
                </button>
              )}
            </div>

            <div className="stack" style={{ gap: 10 }}>
              {detectedDevices.length > 0 ? (
                detectedDevices.map((dev) => (
                  <div
                    key={dev.index}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '12px 16px',
                      borderRadius: 'var(--r-md)',
                      border: '1px solid var(--line-card)',
                      background: 'var(--surface-inset)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span className={`dot ${dev.in_use ? 'dot--warn' : 'dot--live'}`} />
                      <strong>{dev.name}</strong>
                    </div>

                    <button
                      type="button"
                      className="btn btn--sm btn--primary"
                      disabled={dev.in_use || adding}
                      onClick={() => handleAddWebcam(dev.index, dev.name)}
                    >
                      {dev.in_use ? 'Connected' : 'Connect'}
                    </button>
                  </div>
                ))
              ) : (
                <div style={{ color: 'var(--muted)', fontSize: 14 }}>
                  No USB cameras auto-detected on host. You can manually enter an index below:
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: 10, marginTop: 6 }}>
              <input
                type="number"
                placeholder="Custom index (e.g. 0)"
                className="select"
                value={customIndex}
                onChange={(e) => setCustomIndex(e.target.value)}
                style={{ width: '100%' }}
              />
              <button
                type="button"
                className="btn btn--ghost"
                disabled={customIndex === '' || adding}
                onClick={() => handleAddWebcam(parseInt(customIndex, 10))}
              >
                Connect Index
              </button>
            </div>
          </div>
        )}

        {tab === 'phone' && (
          <div className="stack" style={{ gap: 14, alignItems: 'center', textAlign: 'center' }}>
            <p className="page-sub" style={{ margin: 0 }}>
              Scan the QR code with your phone on the same Wi-Fi/LAN network (iOS Safari or Android Chrome) to stream wirelessly.
            </p>

            {(phonePointsToLoopback || phoneUsesPlainHttpLan) && (
              <div
                role="status"
                style={{
                  width: '100%',
                  textAlign: 'left',
                  padding: '10px 12px',
                  borderRadius: 'var(--r-md)',
                  border: '1px solid var(--amber, #f59e0b)',
                  background: 'var(--surface-inset)',
                  fontSize: 12.5,
                  lineHeight: 1.45,
                }}
              >
                {phonePointsToLoopback && (
                  <div>
                    <strong>Localhost URL:</strong> Phones cannot reach <code>localhost</code>. Enter your computer&apos;s LAN IP address below
                    {lanIps.length > 0 ? ` (detected: ${lanIps.join(', ')})` : ''}.
                  </div>
                )}
                {phoneUsesPlainHttpLan && (
                  <div>
                    <strong>HTTPS required on phones:</strong> Mobile browsers block camera access over plain <code>http://</code> LAN URLs.
                    Start with <code>.\start.ps1</code> (or serve over <code>https://</code> via a TLS proxy/tunnel) before scanning.
                  </div>
                )}
              </div>
            )}

            {phoneUsesSelfSignedHttps && (
              <div
                role="note"
                style={{
                  width: '100%',
                  textAlign: 'left',
                  padding: '10px 12px',
                  borderRadius: 'var(--r-md)',
                  border: '1px solid var(--line)',
                  background: 'var(--surface-2)',
                  fontSize: 12.5,
                  lineHeight: 1.45,
                  color: 'var(--muted)',
                }}
              >
                <strong>First scan tip:</strong> Your phone browser will show a one-time security warning for the local certificate — tap{' '}
                <em>Advanced &rarr; Proceed</em> (Android) or <em>Show Details &rarr; Visit this website</em> (iPhone) to enable the camera.
              </div>
            )}

            <QRCodeView text={phoneUrl} size={190} />

            {lanIps.length > 1 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 6, width: '100%' }}>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>Detected IPs:</span>
                {lanIps.map((ip) => (
                  <button
                    key={ip}
                    type="button"
                    className="btn btn--ghost btn--sm"
                    style={{ fontSize: 12, padding: '2px 8px' }}
                    onClick={() => setPhoneOrigin(resolvePhoneOrigin(window.location.origin, [ip], phoneHttpsPort))}
                  >
                    {ip}
                  </button>
                ))}
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
              <input
                type="text"
                aria-label="Studio base URL for phone"
                className="select mono"
                value={phoneOrigin}
                onChange={(e) => setPhoneOrigin(e.target.value)}
                placeholder="https://192.168.1.x:5443"
                style={{ fontSize: 12.5 }}
              />
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setPhoneCamId(newPhoneCamId())}
                title="Generate a fresh camera ID for another phone"
              >
                New ID
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
              <input
                type="text"
                readOnly
                aria-label="Link for the phone to open"
                className="select mono"
                value={phoneUrl}
                style={{ fontSize: 12.5, background: 'var(--surface-inset)' }}
              />
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={copyPhoneLink}
              >
                {copied ? 'Copied!' : 'Copy'}
              </button>
            </div>
          </div>
        )}

        {tab === 'network' && (
          <div className="stack" style={{ gap: 14 }}>
            <p className="page-sub" style={{ margin: 0 }}>
              Enter an RTSP, RTMP, UDP, or HTTP video stream URL (e.g. IP Camera or OBS Virtual Stream).
            </p>

            <input
              type="text"
              placeholder="rtsp://192.168.1.100:8554/live"
              className="select mono"
              value={streamUrl}
              onChange={(e) => setStreamUrl(e.target.value)}
            />

            <button
              type="button"
              className="btn btn--primary"
              disabled={!streamUrl.trim() || adding}
              onClick={handleAddNetwork}
            >
              {adding ? 'Connecting…' : 'Connect Network Stream'}
            </button>
          </div>
        )}

        {(error || (tab === 'browser' && scanError)) && (
          <div role="alert" style={{ color: 'var(--pink-strong)', fontSize: 13, fontWeight: 600 }}>
            {error || scanError}
          </div>
        )}

        {/* the column's own gap already spaces the footer from the content above */}
        <div className="pop__foot" style={{ marginTop: 0 }}>
          <div className="pop__btns">
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
