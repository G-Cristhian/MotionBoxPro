import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  allocateBrowserCamId,
  buildSpatialJoints,
  getContainRect,
  isLoopbackHost,
  resolveLiveDesktopWsUrl,
  resolveLiveIngestWsUrl,
  resolvePhoneOrigin,
} from '../src/features/streaming/streamingHelpers.ts'

test('getContainRect centers a 16:9 video inside a taller tile', () => {
  const rect = getContainRect(500, 500, 1280, 720)
  assert.equal(rect.x, 0)
  assert.equal(rect.w, 500)
  assert.ok(Math.abs(rect.h - 281.25) < 1e-6)
  assert.ok(Math.abs(rect.y - 109.375) < 1e-6)
})

test('getContainRect centers a 4:3 video inside a wider tile', () => {
  const rect = getContainRect(800, 300, 640, 480)
  assert.equal(rect.y, 0)
  assert.equal(rect.h, 300)
  assert.equal(rect.w, 400)
  assert.equal(rect.x, 200)
})

test('buildSpatialJoints keeps Y-up orientation and lifts hip-centered monocular poses onto the floor', () => {
  const joints = buildSpatialJoints({
    source: 'mediapipe (full, cpu) (Cam0)',
    joints: [
      { name: 'NOSE', x: 0.1, y: 0.65, z: 0.05, visibility: 0.95 },
      { name: 'LEFT_ANKLE', x: -0.1, y: -0.85, z: 0.0, visibility: 0.9 },
      { name: 'OCCLUDED', x: 0, y: 0, z: 0, visibility: 0.0 },
      { name: 'MISSING', x: null, y: null, z: null, visibility: 0.0 },
    ],
  })

  assert.equal(joints.length, 2)
  const nose = joints.find((j) => j.name === 'NOSE')!
  const ankle = joints.find((j) => j.name === 'LEFT_ANKLE')!
  assert.ok(nose.y > ankle.y, 'head must stay above feet')
  assert.ok(Math.abs(ankle.y - 0) < 1e-6, 'lowest foot sits on floor Y=0')
  assert.ok(Math.abs(nose.y - 1.5) < 1e-6)
  assert.equal(nose.z, 0.05)
})

test('buildSpatialJoints keeps triangulated and calibrated world coordinates at floor level', () => {
  const joints = buildSpatialJoints(
    {
      source: 'triangulated',
      joints: [
        { name: 'NOSE', x: 0.0, y: 1.65, z: 0.0, visibility: 0.95 },
        { name: 'LEFT_ANKLE', x: -0.11, y: 0.08, z: 0.0, visibility: 0.95 },
      ],
    },
    true,
  )
  const nose = joints.find((j) => j.name === 'NOSE')!
  const ankle = joints.find((j) => j.name === 'LEFT_ANKLE')!
  assert.equal(nose.y, 1.65)
  assert.equal(ankle.y, 0.08)
})

test('allocateBrowserCamId avoids collisions with active and backend camera IDs', () => {
  const reserved = new Set(['cam_0', 'browser_0', 'browser_2'])
  assert.equal(allocateBrowserCamId(reserved), 'browser_1')
  assert.equal(allocateBrowserCamId(reserved), 'browser_3')
})

test('resolvePhoneOrigin uses HTTPS proxy port for loopback Studio hosts', () => {
  assert.equal(
    resolvePhoneOrigin('http://localhost:5173', ['192.168.4.112', '172.29.0.1'], 5443),
    'https://192.168.4.112:5443',
  )
  assert.equal(
    resolvePhoneOrigin('http://localhost:5173', ['192.168.4.112'], null),
    'http://192.168.4.112:5173',
  )
  assert.equal(
    resolvePhoneOrigin('https://demo.trycloudflare.com', ['192.168.4.112'], 5443),
    'https://demo.trycloudflare.com',
  )
})

test('resolveLiveIngestWsUrl routes remote phones and HTTPS origins through same-origin WS proxy', () => {
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('192.168.4.112'), false)

  // Local Studio / local browser tab connects directly to localhost API_URL
  assert.equal(
    resolveLiveIngestWsUrl('http://localhost:8001', 'http://localhost:5173', 'main', 'browser_0'),
    'ws://localhost:8001/ws/live/ingest/main/browser_0',
  )

  // Phone scanned QR over local HTTPS proxy uses wss:// on the proxy origin instead of localhost:8001
  assert.equal(
    resolveLiveIngestWsUrl('http://localhost:8001', 'https://192.168.4.112:5443', 'main', 'phone_1234', 'tok1'),
    'wss://192.168.4.112:5443/ws/live/ingest/main/phone_1234?token=tok1',
  )

  // Phone opened over an external HTTPS tunnel uses wss:// on the tunnel host
  assert.equal(
    resolveLiveIngestWsUrl('http://localhost:8001', 'https://abc.trycloudflare.com', 'main', 'phone_5678'),
    'wss://abc.trycloudflare.com/ws/live/ingest/main/phone_5678',
  )

  // Desktop Studio opened over HTTPS also upgrades WS cleanly
  assert.equal(
    resolveLiveDesktopWsUrl('http://localhost:8001', 'https://192.168.4.112:5443'),
    'wss://192.168.4.112:5443/ws/live',
  )
})
