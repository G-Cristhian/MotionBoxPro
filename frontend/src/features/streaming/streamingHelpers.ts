export interface Joint3DInput {
  name: string
  x: number | null
  y: number | null
  z: number | null
  visibility?: number
  score?: number
}

export interface Pose3DInput {
  source: string
  joints: Joint3DInput[] | Record<string, [number, number, number]> | null
}

export interface SpatialJointPoint {
  name: string
  x: number
  y: number
  z: number
}

/**
 * Computes the object-fit: contain content rectangle inside a container,
 * so a 2D skeleton overlay lines up with a letterboxed video element.
 */
export function getContainRect(
  containerW: number,
  containerH: number,
  mediaW: number,
  mediaH: number,
): { x: number; y: number; w: number; h: number } {
  if (containerW <= 0 || containerH <= 0 || mediaW <= 0 || mediaH <= 0) {
    return { x: 0, y: 0, w: Math.max(containerW, 1), h: Math.max(containerH, 1) }
  }
  const scale = Math.min(containerW / mediaW, containerH / mediaH)
  const w = mediaW * scale
  const h = mediaH * scale
  return {
    x: (containerW - w) / 2,
    y: (containerH - h) / 2,
    w,
    h,
  }
}

/**
 * Converts backend Y-up 3D pose joints into Three.js floor-aligned coordinates,
 * filtering out missing or low-visibility joints.
 */
export function buildSpatialJoints(
  pose3D: Pose3DInput | null,
  tposeCalibrated?: boolean,
): SpatialJointPoint[] {
  if (!pose3D || !pose3D.joints) return []

  const valid: SpatialJointPoint[] = []
  if (Array.isArray(pose3D.joints)) {
    for (const j of pose3D.joints) {
      if (
        j &&
        typeof j.x === 'number' &&
        typeof j.y === 'number' &&
        typeof j.z === 'number' &&
        Number.isFinite(j.x) &&
        Number.isFinite(j.y) &&
        Number.isFinite(j.z) &&
        (j.visibility === undefined || j.visibility > 0.05)
      ) {
        valid.push({ name: j.name, x: j.x, y: j.y, z: j.z })
      }
    }
  } else if (typeof pose3D.joints === 'object') {
    for (const [name, pt] of Object.entries(pose3D.joints)) {
      if (
        Array.isArray(pt) &&
        pt.length >= 3 &&
        Number.isFinite(pt[0]) &&
        Number.isFinite(pt[1]) &&
        Number.isFinite(pt[2])
      ) {
        valid.push({ name, x: pt[0], y: pt[1], z: pt[2] })
      }
    }
  }

  if (valid.length === 0) return []

  const isFloorAligned = pose3D.source === 'triangulated' || Boolean(tposeCalibrated)
  let yOffset = 0
  if (!isFloorAligned) {
    let minY = Infinity
    for (const e of valid) {
      if (e.y < minY) minY = e.y
    }
    if (Number.isFinite(minY) && minY < 0) {
      yOffset = -minY
    }
  }

  return valid.map((e) => ({
    name: e.name,
    x: e.x,
    y: e.y + yOffset,
    z: e.z,
  }))
}

/**
 * Picks the next unused `browser_<n>` camera ID without colliding with active or backend cameras.
 */
export function allocateBrowserCamId(reservedIds: Set<string>): string {
  let idx = 0
  while (reservedIds.has(`browser_${idx}`)) {
    idx += 1
  }
  const camId = `browser_${idx}`
  reservedIds.add(camId)
  return camId
}

/**
 * Returns true if the hostname refers to the local loopback interface.
 */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
}

function resolveLiveWsOrigin(apiUrl: string, pageOrigin: string): string {
  const pageUrl = new URL(pageOrigin)
  const pageWsProto = pageUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  try {
    const parsedApi = new URL(apiUrl)
    // A remote phone (or HTTPS page/tunnel) cannot connect to ws://localhost on itself or mixed-content ws://;
    // route through the same origin so Vite or the HTTPS proxy forwards /ws/live to FastAPI.
    if (!isLoopbackHost(pageUrl.hostname) && isLoopbackHost(parsedApi.hostname)) {
      return `${pageWsProto}//${pageUrl.host}`
    }
    if (pageUrl.protocol === 'https:' && parsedApi.protocol === 'http:') {
      return `${pageWsProto}//${pageUrl.host}`
    }
    const apiWsProto = parsedApi.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${apiWsProto}//${parsedApi.host}`
  } catch {
    return `${pageWsProto}//${pageUrl.host}`
  }
}

/**
 * Resolves the Studio viewer WebSocket URL (`/ws/live`).
 */
export function resolveLiveDesktopWsUrl(apiUrl: string, pageOrigin: string): string {
  return `${resolveLiveWsOrigin(apiUrl, pageOrigin)}/ws/live`
}

/**
 * Resolves the wireless phone/browser ingest WebSocket URL (`/ws/live/ingest/...`).
 */
export function resolveLiveIngestWsUrl(
  apiUrl: string,
  pageOrigin: string,
  sessionId: string,
  camId: string,
  token?: string | null,
): string {
  const wsOrigin = resolveLiveWsOrigin(apiUrl, pageOrigin)
  const base = `${wsOrigin}/ws/live/ingest/${encodeURIComponent(sessionId)}/${encodeURIComponent(camId)}`
  return token ? `${base}?token=${encodeURIComponent(token)}` : base
}

/**
 * Computes the default Studio base URL to embed in the Wireless Phone QR code.
 * Prefers the HTTPS phone proxy port when available on a loopback Studio host.
 */
export function resolvePhoneOrigin(
  pageOrigin: string,
  lanIps: string[],
  phoneHttpsPort?: number | null,
): string {
  try {
    const parsed = new URL(pageOrigin)
    if (isLoopbackHost(parsed.hostname) && lanIps.length > 0) {
      const ip = lanIps[0]
      if (phoneHttpsPort && phoneHttpsPort > 0) {
        return `https://${ip}:${phoneHttpsPort}`
      }
      const port = parsed.port ? `:${parsed.port}` : ''
      return `${parsed.protocol}//${ip}${port}`
    }
    return parsed.origin
  } catch {
    return pageOrigin
  }
}
