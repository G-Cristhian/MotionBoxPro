// The look of the quality states and the side markers (SPEC "Decided", 10 November 2026: sky blue,
// yellow and vermillion; left/right option B, "tentatively"), kept in one file so it is cheap to change.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blendOver, contrastRatio, QUALITY_LOOK, SCENE_BACKGROUND, sideOf, SIDE_STYLE } from '../src/features/results/appearance.ts'
import { Q } from '../src/features/results/quality.ts'

test('the quality colours are the ones SPEC decided', () => {
  assert.equal(QUALITY_LOOK[Q.Good].colour, '#56B4E9')
  assert.equal(QUALITY_LOOK[Q.SoSo].colour, '#F0E442')
  assert.equal(QUALITY_LOOK[Q.Bad].colour, '#D55E00')
})

test('every state is told apart by more than hue: filled and untracked are drawn differently from poor data', () => {
  const looks = [Q.Good, Q.SoSo, Q.Bad, Q.Filled, Q.Untracked, Q.Unknown].map((q) => QUALITY_LOOK[q])
  const keys = new Set(looks.map((l) => `${l.colour}|${l.opacity}|${l.boneRadius}`))
  assert.equal(keys.size, looks.length)
  assert.ok(QUALITY_LOOK[Q.Filled].opacity < 1 && QUALITY_LOOK[Q.Bad].opacity === 1)
  assert.ok(QUALITY_LOOK[Q.Untracked].boneRadius < QUALITY_LOOK[Q.Bad].boneRadius)
})

test('every state, as drawn (see-through ones blended over it), reaches 3:1 against the 3D background (WCAG 2.2, 1.4.11)', () => {
  for (const q of [Q.Good, Q.SoSo, Q.Bad, Q.Filled, Q.Untracked, Q.Unknown]) {
    const look = QUALITY_LOOK[q]
    const ratio = contrastRatio(blendOver(look.colour, look.opacity, SCENE_BACKGROUND), SCENE_BACKGROUND)
    assert.ok(ratio >= 3, `${look.name}: ${ratio.toFixed(2)}:1`)
  }
})

test('blending a colour over a background', () => {
  assert.equal(blendOver('#ffffff', 1, '#000000'), '#ffffff')
  assert.equal(blendOver('#ffffff', 0.5, '#000000'), '#808080')
})

test('contrast ratio matches known values', () => {
  assert.ok(Math.abs(contrastRatio('#000000', '#ffffff') - 21) < 1e-9)
  assert.ok(Math.abs(contrastRatio('#56B4E9', '#D55E00') - 1.68) < 0.01) // SPEC quotes 1.68:1
})

test('left, right and the centre line each get their own marker (option B: filled, ring, diamond)', () => {
  assert.equal(sideOf('LeftKnee'), 'left')
  assert.equal(sideOf('RightWristEnd'), 'right')
  assert.equal(sideOf('Spine'), 'centre')
  assert.equal(sideOf('NeckEnd'), 'centre')
  assert.deepEqual(SIDE_STYLE, { left: 'filled', right: 'ring', centre: 'diamond' })
})

test('worse quality draws a thicker bone, a cue that survives any colour vision (done check 8)', () => {
  const r = (q: (typeof Q)[keyof typeof Q]) => QUALITY_LOOK[q].boneRadius
  assert.ok(r(Q.SoSo) >= r(Q.Good) * 1.25, 'so-so not clearly thicker than good')
  assert.ok(r(Q.Bad) >= r(Q.Good) * 1.6, 'bad not clearly thicker than good')
})

// Gianni, 2026-11-29: "The 3d view should have a light mode." Light mode has its own darker colours.
import { cameraColours, qualityLook, sceneBackground, SCENE_BACKGROUND_LIGHT } from '../src/features/results/appearance.ts'

test('in light mode every state, as drawn, reaches 3:1 against the light 3D background (WCAG 2.2, 1.4.11)', () => {
  for (const q of [Q.Good, Q.SoSo, Q.Bad, Q.Filled, Q.Untracked, Q.Unknown]) {
    const look = qualityLook(q, 'light')
    const ratio = contrastRatio(blendOver(look.colour, look.opacity, SCENE_BACKGROUND_LIGHT), SCENE_BACKGROUND_LIGHT)
    assert.ok(ratio >= 3, `${look.name}: ${ratio.toFixed(2)}:1`)
  }
})

test('light mode keeps the dark look\'s names, meanings and bone thickness, and dark mode is unchanged', () => {
  for (const q of [Q.Good, Q.SoSo, Q.Bad, Q.Filled, Q.Untracked, Q.Unknown]) {
    const light = qualityLook(q, 'light')
    assert.equal(light.name, QUALITY_LOOK[q].name)
    assert.equal(light.boneRadius, QUALITY_LOOK[q].boneRadius)
    assert.deepEqual(qualityLook(q, 'dark'), QUALITY_LOOK[q])
  }
  assert.equal(sceneBackground('dark'), SCENE_BACKGROUND)
})

test('camera outlines reach 3:1 on the 3D background in both themes', () => {
  for (const theme of ['light', 'dark'] as const) {
    const { ok, check } = cameraColours(theme)
    for (const c of [ok, check]) assert.ok(contrastRatio(c, sceneBackground(theme)) >= 3, `${theme} ${c}`)
  }
})
