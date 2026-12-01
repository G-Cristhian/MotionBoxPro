// Issue #260: the motion page's breadcrumb always named the motion's first project.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crumbProject, motionPath } from '../src/features/motions/crumbs.ts'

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
