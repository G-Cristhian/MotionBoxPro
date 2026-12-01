// Big view of the capture quality card and Enlarge on a camera (Gianni, 2026-11-30: "The tab to see all of the
// information is way too small"). The real check is a look at the Surface's screen (1440 x 960, full screen) and
// at 1440 x 830 in a browser window; these guard the decisions and the source so the fix does not quietly go away.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cameraShownAlone, escapeLeavesBigView, nextEnlarged } from '../src/features/results/bigView.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const css = read('../src/features/results/results.css').replace(/\/\*[\s\S]*?\*\//g, '')

const press = {
  key: 'Escape',
  defaultPrevented: false,
  fullscreen: false,
  popupShowing: false,
  targetTag: 'BODY',
  targetEditable: false,
}

test('Escape leaves the in-page Big view', () => {
  assert.equal(escapeLeavesBigView(press), true)
  assert.equal(escapeLeavesBigView({ ...press, targetTag: 'button' }), true)
})

test('Escape is left to whatever else wanted it', () => {
  assert.equal(escapeLeavesBigView({ ...press, key: 'Enter' }), false)
  // the browser's own Escape leaves full screen, and Big view ends with it (fullscreenchange)
  assert.equal(escapeLeavesBigView({ ...press, fullscreen: true }), false)
  assert.equal(escapeLeavesBigView({ ...press, defaultPrevented: true }), false)
  assert.equal(escapeLeavesBigView({ ...press, popupShowing: true }), false)
  for (const tag of ['INPUT', 'textarea', 'SELECT']) assert.equal(escapeLeavesBigView({ ...press, targetTag: tag }), false, tag)
  assert.equal(escapeLeavesBigView({ ...press, targetTag: 'DIV', targetEditable: true }), false)
})

test('Enlarge shows one camera; pressing it again, or another version without that camera, shows them all', () => {
  assert.equal(nextEnlarged(null, 'cam2'), 'cam2')
  assert.equal(nextEnlarged('cam2', 'cam2'), null)
  assert.equal(nextEnlarged('cam2', 'cam1'), 'cam1')
  assert.equal(cameraShownAlone(['cam1', 'cam2'], 'cam2'), 'cam2')
  assert.equal(cameraShownAlone(['cam1', 'cam2'], null), null)
  assert.equal(cameraShownAlone(['cam1', 'cam3'], 'cam2'), null)
})

test('Big view hides the 3D drawing and the side panel, and gives the column the whole width', () => {
  assert.match(css, /\.vr__main\.vr--bigq \.results__scene\s*\{\s*display:\s*none/)
  assert.match(css, /\.vr__main\.vr--bigq ~ \.vr__side\s*\{\s*display:\s*none/)
  assert.match(css, /\.ws--two:has\(> \.vr__main\.vr--bigq\)/)
})

test('camera pictures in Big view take their height from the window, also full screen', () => {
  assert.match(css, /\.vr--bigq \.ctile__screen\s*\{[^}]*height:\s*var\(--ctile-h\)/)
  assert.match(css, /\.vr__main\.vr--bigq:fullscreen\s*\{[^}]*--ctile-h:\s*max\(240px, calc\(100dvh - \d+px\)\)/)
})

test('a camera hidden while another is enlarged is really hidden (.ctile is display: flex, which beats [hidden])', () => {
  assert.match(css, /\.ctile\[hidden\]\s*\{\s*display:\s*none/)
})
