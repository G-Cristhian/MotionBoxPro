// Big view of the capture quality card and Enlarge on a camera (Gianni, 2026-11-30: "The tab to see all of the
// information is way too small"). The real check is a look at the Surface's screen (1440 x 960, full screen) and
// at 1440 x 830 in a browser window; these guard the decisions and the source so the fix does not quietly go away.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cameraShownAlone, enlargedAfterPick, escapeLeavesBigView, nextEnlarged } from '../src/features/results/bigView.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const stripComments = (src: string) => src.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const css = stripComments(read('../src/features/results/results.css'))
const page = stripComments(read('../src/features/results/VersionResults.tsx'))
const tiles = stripComments(read('../src/features/results/CameraTiles.tsx'))
const card = stripComments(read('../src/features/results/QualityTimeline.tsx'))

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
  for (const tag of ['textarea', 'SELECT']) assert.equal(escapeLeavesBigView({ ...press, targetTag: tag }), false, tag)
  for (const type of ['text', 'search', 'number', 'email', '']) {
    assert.equal(escapeLeavesBigView({ ...press, targetTag: 'INPUT', targetType: type }), false, `input ${type}`)
  }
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
  assert.match(css, /\.vr--bigq \.ctile__screen\s*\{[^}]*width:\s*min\(100%, calc\(var\(--ctile-h\) \* var\(--ctile-ar, 1\)\)\)/)
  assert.match(css, /\.vr__main\.vr--bigq:fullscreen\s*\{[^}]*--ctile-h:\s*max\(240px, calc\(100dvh - \d+px\)\)/)
})

test('a camera hidden while another is enlarged is really hidden (.ctile is display: flex, which beats [hidden])', () => {
  assert.match(css, /\.ctile\[hidden\]\s*\{\s*display:\s*none/)
})

test('Escape on the time bar (a range input) or a checkbox still leaves Big view (scan item 4)', () => {
  assert.equal(escapeLeavesBigView({ ...press, targetTag: 'INPUT', targetType: 'range' }), true)
  assert.equal(escapeLeavesBigView({ ...press, targetTag: 'INPUT', targetType: 'checkbox' }), true)
})

test('a flagged stretch naming another camera brings all cameras back; the same camera stays enlarged (scan item 2)', () => {
  assert.equal(enlargedAfterPick('cam1', 'cam2'), null)
  assert.equal(enlargedAfterPick('cam2', 'cam2'), 'cam2')
  assert.equal(enlargedAfterPick(null, 'cam2'), null)
  assert.equal(enlargedAfterPick('cam1', null), 'cam1')
})

test('the page wires Big view in: the column ref, its class, the button and the cameras (scan item 7)', () => {
  assert.match(page, /useBigView\(mainRef, skeleton\.kind === 'ready'\)/)
  assert.match(page, /vr__main\$\{bigView\.big \? ' vr--bigq' : ''\}`\} ref=\{mainRef\}/)
  assert.match(page, /onToggleBig=\{bigView\.toggle\}/)
  assert.match(page, /pickCount=\{pickCount\}/)
  assert.match(card, /\{onToggleBig && \(/)
  assert.match(card, /onClick=\{onToggleBig\}/)
  assert.match(tiles, /hidden=\{alone !== null && alone !== camera\.id\}/)
  assert.match(tiles, /enlargedAfterPick\(id, picked\)/)
})

test('popups that take Escape mark it used, so Big view stays (scan item 4)', () => {
  const press = stripComments(read('../src/components/ui/outsidePress.ts'))
  assert.match(press, /if \(e\.key !== 'Escape' \|\| !escapeTo\) return\s*e\.preventDefault\(\)/)
  assert.match(tiles, /if \(e\.key === 'Escape'\) \{\s*e\.preventDefault\(\)/)
})

test('the Enlarge button is a 44 px touch target (docs/DESIGN.md) and the caption is the figure\'s first child', () => {
  assert.match(css, /(^|\n)\.ctile__enlarge\s*\{\s*min-height:\s*44px/)
  assert.match(tiles, /id=\{`ctile-\$\{camera\.id\}`\}\s*hidden=\{hidden\}\s*>\s*<figcaption/)
})

test('the left column scrolls to the whole capture quality card instead of squeezing it (Gianni: "Give me scroll")', () => {
  assert.match(css, /\.fitcols > \.vr__main > \.qtimeline\s*\{\s*flex:\s*none;?\s*\}/)
  assert.match(css, /\.fitcols > \.vr__main > \.results__viewer\s*\{\s*flex:\s*none;?\s*\}/)
  assert.match(css, /\.fitcols > \.vr__main,\s*\.fitcols > \.vr__side\s*\{[^}]*overflow-y:\s*auto/)
})

test('the button says Full screen (Gianni, 2026-11-30: "big view should be labeled full screen")', () => {
  assert.match(card, /\{big \? 'Exit full screen' : 'Full screen'\}/)
})
