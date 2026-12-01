// Landing page on a phone (walkthrough, 2026-11-30): "Log in" broke onto two lines in the header, and a helper's
// phone had no way to find the sync sound page (issue #259, scan F3). The real check is a look at 320 to 430 px
// wide, also with Text size set to Extra large; these guard the source so the fix does not quietly go away.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

/** The source without its comments (CSS and JS block comments, JS line comments), so a commented-out rule or link
 * does not count. Good enough for these files: none has "//" inside a string the tests look at. */
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** The text inside a top-level `@media (max-width: <px>px) { ... }` block, matched by brace counting, or null. */
function mediaBlock(css: string, px: number): string | null {
  const start = css.indexOf(`@media (max-width: ${px}px) {`)
  if (start < 0) return null
  let depth = 0
  for (let i = css.indexOf('{', start); i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}' && --depth === 0) return css.slice(css.indexOf('{', start) + 1, i)
  }
  return null
}

/** The body of the first rule whose selector is exactly `selector` in `css`, or null. */
function ruleBody(css: string, selector: string): string | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(^|[\\n}])\\s*${escaped}\\s*\\{([^}]*)\\}`))
  return match ? match[2] : null
}

/** The CSS outside every @media block, so a rule moved into a media query no longer counts as always on. */
function outsideMedia(css: string): string {
  let out = ''
  let i = 0
  while (i < css.length) {
    const at = css.indexOf('@media', i)
    if (at < 0) return out + css.slice(i)
    out += css.slice(i, at)
    let depth = 0
    let j = css.indexOf('{', at)
    for (; j < css.length; j++) {
      if (css[j] === '{') depth++
      else if (css[j] === '}' && --depth === 0) break
    }
    i = j + 1
  }
  return out
}

const css = stripComments(read('../src/features/landing/landing.css'))

test('on a phone the landing header keeps "Log in" and "Get started" on one line each', () => {
  const body = ruleBody(outsideMedia(css), '.landing__actions a')
  assert.ok(body, 'landing.css has a .landing__actions a rule outside any media query')
  assert.match(body, /white-space:\s*nowrap/)
})

test('on every phone width, even with larger text, the name beside the logo gives way so Get started stays on screen', () => {
  const phone = mediaBlock(css, 439)
  assert.ok(phone, 'landing.css has a @media (max-width: 439px) block')
  const name = ruleBody(phone, '.landing__brand span')
  assert.ok(name, 'the 439 px block hides .landing__brand span')
  // hidden the .sr-only way, not display: none, so the logo link keeps "MotionBoxPro" as its name
  assert.match(name, /position:\s*absolute/)
  assert.match(name, /clip:\s*rect\(0 0 0 0\)/)
  assert.doesNotMatch(name, /display:\s*none/)
})

test('on a phone the header gaps shrink and the footer stacks', () => {
  const small = mediaBlock(css, 480)
  assert.ok(small, 'landing.css has a @media (max-width: 480px) block')
  assert.match(ruleBody(small, '.landing__header') ?? '', /gap:\s*12px/)
  assert.match(ruleBody(small, '.landing__footer') ?? '', /flex-direction:\s*column/)
  assert.match(ruleBody(outsideMedia(css), '.landing__footer nav') ?? '', /flex-wrap:\s*wrap/)
})

test('a helper can reach the sync sound page from the landing page and the login page without an account', () => {
  assert.match(stripComments(read('../src/features/landing/LandingPage.tsx')), /<Link to="\/sync-sound">/)
  assert.match(stripComments(read('../src/features/auth/AuthPages.tsx')), /<Link to="\/sync-sound">/)
})
