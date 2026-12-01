// Issue #260: the motion page's breadcrumb always named the motion's first project.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crumbProject, motionCrumbs, motionPath, resultsCrumbs } from '../src/features/motions/crumbs.ts'

const dance = { uuid: 'p-dance', name: 'Dance class' }
const demo = { uuid: 'p-demo', name: 'Judges demo' }

test('a motion opened from its second project names that project in the breadcrumb', () => {
  assert.equal(crumbProject([dance, demo], 'p-demo'), demo)
})

test('without a project to go back to, the breadcrumb names the first project, or none', () => {
  assert.equal(crumbProject([dance, demo], null), dance)
  assert.equal(crumbProject([], null), null)
  // the motion was taken out of that project since the link was made
  assert.equal(crumbProject([dance], 'p-demo'), dance)
})

test('the address remembers the project the motion was opened from', () => {
  assert.equal(motionPath('m1', 'p-demo'), '/motions/m1?project=p-demo')
  assert.equal(motionPath('m1'), '/motions/m1')
  assert.equal(motionPath('m1', null), '/motions/m1')
})

// The first step names the top bar tab that opens /motions, "Projects", so the two never disagree (style fix 2026-11-30)
test('the motion page breadcrumb starts at Projects, then the project, then the motion', () => {
  assert.deepEqual(motionCrumbs('Arm raise', demo), [
    { label: 'Projects', to: '/motions' },
    { label: 'Judges demo', to: '/projects/p-demo' },
    { label: 'Arm raise' },
  ])
  assert.deepEqual(motionCrumbs('Arm raise', null), [{ label: 'Projects', to: '/motions' }, { label: 'Arm raise' }])
})

test('the results page breadcrumb starts at Projects and leads back to the motion', () => {
  assert.deepEqual(resultsCrumbs('Arm raise', '/motions/m1?project=p-demo', '2'), [
    { label: 'Projects', to: '/motions' },
    { label: 'Arm raise', to: '/motions/m1?project=p-demo' },
    { label: 'Version 2 results' },
  ])
  // while the motion loads it has no name yet, so its step is plain words, not a link
  assert.deepEqual(resultsCrumbs(null, '/motions/m1', null)[1], { label: 'Motion' })
})
