/**
 * Lightweight HTTPS reverse proxy for Wireless Phone Live Stream ingestion.
 *
 * Mobile browsers (iOS Safari, Android Chrome) require a secure HTTPS/WSS origin
 * to grant camera access (`navigator.mediaDevices.getUserMedia`) on LAN IPs.
 * Serving TLS from one port keeps the phone on a single trusted certificate and
 * routes `/ws/live` + `/api/live` to FastAPI while serving all other routes from Vite.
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

function isApiOrWsPath(reqUrl = '/') {
  return (
    reqUrl === '/ws/live' ||
    reqUrl.startsWith('/ws/live/') ||
    reqUrl.startsWith('/ws/live?') ||
    reqUrl === '/api/live' ||
    reqUrl.startsWith('/api/live/') ||
    reqUrl.startsWith('/api/live?')
  )
}

function pickTarget(reqUrl, frontendUrl, backendUrl) {
  return isApiOrWsPath(reqUrl) ? backendUrl : frontendUrl
}

function buildRawUpgradeRequest(req, targetUrl) {
  const headerLines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/1.1`]
  let hasForwardedProto = false
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]
    const value = req.rawHeaders[i + 1]
    const lower = name.toLowerCase()
    if (lower === 'host') {
      headerLines.push(`Host: ${targetUrl.host}`)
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

const opts = parseArgs(process.argv.slice(2))
const port = Number(opts.port || process.env.PHONE_HTTPS_PORT || 5443)
const host = opts.host || '0.0.0.0'
const pfxPath = opts.pfx || process.env.PHONE_HTTPS_PFX
const passphrase = opts.passphrase ?? process.env.PHONE_HTTPS_PASSPHRASE ?? ''
const frontendUrl = new URL(opts.frontend || process.env.VITE_DEV_URL || 'http://127.0.0.1:5173')
const backendUrl = new URL(opts.backend || process.env.VITE_API_TARGET || 'http://127.0.0.1:8001')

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
    const target = pickTarget(req.url, frontendUrl, backendUrl)
    const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
    const headers = {
      ...req.headers,
      host: target.host,
      'x-forwarded-proto': 'https',
    }

    const proxyReq = http.request(
      {
        hostname: target.hostname,
        port: targetPort,
        path: req.url,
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
  const target = pickTarget(req.url, frontendUrl, backendUrl)
  const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
  const upstream = net.connect(targetPort, target.hostname, () => {
    upstream.write(buildRawUpgradeRequest(req, target))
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
    `[phone-https-proxy] Listening on https://${host}:${port} -> UI ${frontendUrl.origin}, Live API ${backendUrl.origin}`,
  )
})
