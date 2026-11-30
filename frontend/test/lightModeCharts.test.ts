// Issue #258: in light mode the quality charts under the 3D view stayed dark, in the dark colours.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blendOver, chartFill, contrastRatio, qualityLook, sceneBackground, spikeColour } from '../src/features/results/appearance.ts'
import { Q } from '../src/features/results/quality.ts'

const lower = (c: string) => c.toLowerCase()
const STATES = [Q.Good, Q.SoSo, Q.Bad, Q.Filled, Q.Untracked, Q.Unknown]

test('in light mode the quality charts use the same light colours as the 3D view', () => {
  // good, so-so and bad are solid, so as drawn they are exactly the 3D view's light colours
  assert.equal(spikeColour(1, 5, 15, 'light'), lower(qualityLook(Q.Good, 'light').colour))
  assert.equal(spikeColour(10, 5, 15, 'light'), lower(qualityLook(Q.SoSo, 'light').colour))
  assert.equal(spikeColour(20, 5, 15, 'light'), lower(qualityLook(Q.Bad, 'light').colour))
})

test('every chart colour reaches 3:1 on the charts background, in light and in dark (WCAG 2.2, 1.4.11)', () => {
  for (const theme of ['light', 'dark'] as const) {
    for (const q of STATES) {
      const ratio = contrastRatio(chartFill(q, theme), sceneBackground(theme))
      assert.ok(ratio >= 3, `${theme} ${qualityLook(q, theme).name}: ${ratio.toFixed(2)}:1`)
    }
  }
})

test('dark mode charts keep their colours', () => {
  assert.equal(spikeColour(20, 5, 15, 'dark'), lower(qualityLook(Q.Bad, 'dark').colour))
  assert.equal(spikeColour(1, 5, 15, 'dark'), lower(qualityLook(Q.Good, 'dark').colour))
})

test("the charts' lines and labels (tokens.css) reach 3:1 on the charts background in both themes", async () => {
  const { readFileSync } = await import('node:fs')
  const css = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8')
  const dark = css.indexOf(":root[data-theme='dark'] {")
  const value = (name: string, part: string) => {
    const m = new RegExp(`--${name}:[ \\t]*(#[0-9a-fA-F]{6})`).exec(part)
    assert.ok(m, `--${name} missing`)
    return m[1].toLowerCase()
  }
  for (const [theme, part] of [['light', css.slice(0, dark)], ['dark', css.slice(dark)]] as const) {
    const bg = value('scene-bg', part)
    assert.equal(bg, sceneBackground(theme).toLowerCase())
    for (const name of ['chart-ink', 'chart-unseen', 'chart-lost', 'chart-good']) {
      const ratio = contrastRatio(value(name, part), bg)
      assert.ok(ratio >= 3, `${theme} --${name}: ${ratio.toFixed(2)}:1`)
    }
    // the dashed good and bad lines are see-through: blend them over the background first (scan 258, F1)
    const rule = /--chart-rule:[ \t]*rgba\((\d+),[ ]*(\d+),[ ]*(\d+),[ ]*([0-9.]+)\)/.exec(part)
    assert.ok(rule, '--chart-rule missing')
    const hex = '#' + rule.slice(1, 4).map((c) => Number(c).toString(16).padStart(2, '0')).join('')
    const ratio = contrastRatio(blendOver(hex, Number(rule[4]), bg), bg)
    assert.ok(ratio >= 3, `${theme} --chart-rule: ${ratio.toFixed(2)}:1`)
  }
})

test('the two charts draw on the theme background in results.css, never the fixed dark one (scan 258, F2)', async () => {
  const { readFileSync } = await import('node:fs')
  const css = readFileSync(new URL('../src/features/results/results.css', import.meta.url), 'utf8')
  // every rule for the timeline and the per-joint panel
  const rules = [...css.matchAll(/(\.(?:qtimeline|qpanel)__[^{]*)\{([^}]*)\}/g)]
  assert.ok(rules.length > 5, 'chart rules not found')
  for (const [, selector, body] of rules) {
    assert.ok(!/#0e1116|#fff|#ffffff|255, 255, 255/i.test(body.replace(/rgba\(0, 0, 0, 0\.8\)[^;]*;\s*color: #ffffff;/, '')), `${selector.trim()} has a fixed dark-mode colour`)
  }
  for (const name of ['qtimeline__graph', 'qpanel__chart']) {
    const rule = rules.find(([, selector]) => selector.trim() === `.${name}`)
    assert.ok(rule && /background: var\(--scene-bg\)/.test(rule[2]), `.${name} must use --scene-bg`)
  }
})
