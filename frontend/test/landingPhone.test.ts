// Landing page on a phone (walkthrough, 2026-11-30): "Log in" broke onto two lines in the header, and a helper's
// phone had no way to find the sync sound page (issue #259, scan F3). The real check is a look at 375 px wide;
// these guard the source so the fix does not quietly go away.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

/** The body of the first CSS rule whose selector is exactly `selector`, or null. */
function ruleBody(css: string, selector: string): string | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`))
  return match ? match[2] : null
}

test('on a phone the landing header keeps "Log in" and "Get started" on one line each', () => {
  const css = read('../src/features/landing/landing.css')
  const body = ruleBody(css, '.landing__actions a')
  assert.ok(body, 'landing.css has a .landing__actions a rule')
  assert.match(body, /white-space:\s*nowrap/)
})

test('a helper can reach the sync sound page from the landing page and the login page without an account', () => {
  assert.match(read('../src/features/landing/LandingPage.tsx'), /to="\/sync-sound"/)
  assert.match(read('../src/features/auth/AuthPages.tsx'), /to="\/sync-sound"/)
})
