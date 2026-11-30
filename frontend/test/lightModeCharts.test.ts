// Issue #258: in light mode the quality charts under the 3D view stayed dark, in the dark colours.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chartFill, contrastRatio, qualityLook, sceneBackground, spikeColour } from '../src/features/results/appearance.ts'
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
    for (const name of ['chart-ink', 'chart-unseen']) {
      const ratio = contrastRatio(value(name, part), bg)
      assert.ok(ratio >= 3, `${theme} --${name}: ${ratio.toFixed(2)}:1`)
    }
  }
})
