/**
 * Lightweight HTTPS reverse proxy for Wireless Phone Live Stream ingestion.
 *
 * Mobile browsers (iOS Safari, Android Chrome) require a secure HTTPS/WSS origin
 * to grant camera access (`navigator.mediaDevices.getUserMedia`) on LAN IPs.
 * Serving TLS from one port keeps the phone on a single trusted certificate and
 * forwards only the wireless phone UI (Vite) and `/ws/live/ingest/...` (FastAPI),
 * blocking Studio control/recording endpoints on the LAN-exposed TLS listener.
 */
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { URL } from 'node:url'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const val = argv[i + 1]
    if (val !== undefined && !val.startsWith('--')) {
      args[key.slice(2)] = val
      i += 1
    } else {
      args[key.slice(2)] = 'true'
    }
  }
  return args
}

function stripPortAndBrackets(hostHeader = '') {
  const h = String(hostHeader).trim().toLowerCase()
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    return end !== -1 ? h.slice(1, end) : h
  }
  return h.split(':')[0]
}

function isPhoneIngestWsPath(reqUrl = '/') {
  const pathOnly = reqUrl.split('?')[0]
  return pathOnly.startsWith('/ws/live/ingest/')
}

function isStudioControlOrApiPath(reqUrl = '/') {
  const pathOnly = reqUrl.split('?')[0]
  return (
    pathOnly === '/ws/live' ||
    pathOnly.startsWith('/ws/live/') ||
    pathOnly === '/api/live' ||
    pathOnly.startsWith('/api/live/')
  )
}

function pickTarget(reqUrl, frontendUrl, backendUrl, allowStudioApi) {
  if (isPhoneIngestWsPath(reqUrl)) {
    return backendUrl
  }
  if (isStudioControlOrApiPath(reqUrl)) {
    return allowStudioApi ? backendUrl : null
  }
  return frontendUrl
}

function isAllowedProxyHost(hostHeader, allowedHostsSet) {
  if (!hostHeader) return false
  if (allowedHostsSet.has('*')) return true
  const hostname = stripPortAndBrackets(hostHeader)
  return Boolean(hostname) && allowedHostsSet.has(hostname)
}

function buildRawUpgradeRequest(req, forwardHost) {
  const headerLines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/1.1`]
  let hasForwardedProto = false
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]
    const value = req.rawHeaders[i + 1]
    const lower = name.toLowerCase()
    if (lower === 'host') {
      headerLines.push(`Host: ${forwardHost}`)
    } else if (lower === 'x-forwarded-proto') {
      headerLines.push(`${name}: https`)
      hasForwardedProto = true
    } else {
      headerLines.push(`${name}: ${value}`)
    }
  }
  if (!hasForwardedProto) {
    headerLines.push('X-Forwarded-Proto: https')
  }
  return `${headerLines.join('\r\n')}\r\n\r\n`
}

function rejectUpgradeSocket(socket, statusCode, reason) {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  }
}

const opts = parseArgs(process.argv.slice(2))
const port = Number(opts.port || process.env.PHONE_HTTPS_PORT || 5443)
const host = opts.host || '0.0.0.0'
const pfxPath = opts.pfx || process.env.PHONE_HTTPS_PFX
const passphrase = opts.passphrase ?? process.env.PHONE_HTTPS_PASSPHRASE ?? ''
const allowStudioApi = opts['allow-studio-api'] === 'true'
const frontendUrl = new URL(opts.frontend || process.env.VITE_DEV_URL || 'http://127.0.0.1:5173')
const backendUrl = new URL(opts.backend || process.env.VITE_API_TARGET || 'http://127.0.0.1:8001')

const allowedHostsRaw = opts['allowed-hosts'] || process.env.PHONE_HTTPS_ALLOWED_HOSTS || 'localhost,127.0.0.1,::1'
const allowedHostsSet = new Set(
  allowedHostsRaw
    .split(',')
    .map((h) => stripPortAndBrackets(h))
    .filter(Boolean),
)

if (!pfxPath || !fs.existsSync(pfxPath)) {
  console.error(`[phone-https-proxy] Missing PFX certificate at: ${pfxPath || '(unset)'}`)
  process.exit(1)
}

const server = https.createServer(
  {
    pfx: fs.readFileSync(pfxPath),
    passphrase,
  },
  (req, res) => {
    if (!isAllowedProxyHost(req.headers.host, allowedHostsSet)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' })
      res.end('Forbidden host')
      return
    }

    const reqUrl = req.url || '/'
    if (!reqUrl.startsWith('/')) {
      res.writeHead(400, { 'Content-Type': 'text/plain' })
      res.end('Bad request')
      return
    }

    const target = pickTarget(reqUrl, frontendUrl, backendUrl, allowStudioApi)
    if (!target) {
      res.writeHead(403, { 'Content-Type': 'text/plain' })
      res.end('Forbidden on phone HTTPS proxy')
      return
    }

    const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
    const headers = {
      ...req.headers,
      // Preserve Host for FastAPI verify_host; Vite dev server accepts frontendUrl.host
      host: target === frontendUrl ? target.host : req.headers.host,
      'x-forwarded-proto': 'https',
    }

    const proxyReq = http.request(
      {
        hostname: target.hostname,
        port: targetPort,
        path: reqUrl,
        method: req.method,
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers)
        proxyRes.pipe(res)
      },
    )

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' })
      }
      res.end(`Upstream proxy error: ${err.message}`)
    })

    req.pipe(proxyReq)
  },
)

server.on('upgrade', (req, socket, head) => {
  if (!isAllowedProxyHost(req.headers.host, allowedHostsSet)) {
    rejectUpgradeSocket(socket, 403, 'Forbidden host')
    return
  }

  const reqUrl = req.url || '/'
  if (!reqUrl.startsWith('/')) {
    rejectUpgradeSocket(socket, 400, 'Bad Request')
    return
  }

  const target = pickTarget(reqUrl, frontendUrl, backendUrl, allowStudioApi)
  if (!target) {
    rejectUpgradeSocket(socket, 403, 'Forbidden')
    return
  }

  const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
  const forwardHost = target === frontendUrl ? target.host : (req.headers.host || target.host)
  const upstream = net.connect(targetPort, target.hostname, () => {
    upstream.write(buildRawUpgradeRequest(req, forwardHost))
    if (head && head.length > 0) {
      upstream.write(head)
    }
    upstream.pipe(socket)
    socket.pipe(upstream)
  })

  const tearDown = () => {
    if (!upstream.destroyed) upstream.destroy()
    if (!socket.destroyed) socket.destroy()
  }

  upstream.on('error', tearDown)
  socket.on('error', tearDown)
  upstream.on('close', tearDown)
  socket.on('close', tearDown)
})

server.on('error', (err) => {
  console.error(`[phone-https-proxy] Server error on ${host}:${port}: ${err.message}`)
  process.exit(1)
})

server.listen(port, host, () => {
  console.log(
    `[phone-https-proxy] Listening on https://${host}:${port} -> UI ${frontendUrl.origin}, Live ingest ${backendUrl.origin}/ws/live/ingest/*`,
  )
})
