import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DOCKED_SIDEBAR,
  DRAWER_WORKBENCH,
  STUDY_NAV_PREFERENCE,
  loadStudyNavEnabled,
  readSettingsTab,
  resolveRailActive,
  resolveWorkspaceView,
  saveStudyNavEnabled,
  workspaceDestinations,
} from '../src/lib/workspaceNav.js'

test('readSettingsTab parses valid settings hashes and maps legacy quiz tab to routing', () => {
  assert.equal(readSettingsTab(''), null)
  assert.equal(readSettingsTab('#/other'), null)
  assert.equal(readSettingsTab('#/settings'), 'model')
  assert.equal(readSettingsTab('#/settings/'), 'model')
  assert.equal(readSettingsTab('#/settings/model'), 'model')
  assert.equal(readSettingsTab('#/settings/routing'), 'routing')
  assert.equal(readSettingsTab('#/settings/quiz'), 'routing')
  assert.equal(readSettingsTab('#/settings/env'), 'env')
  assert.equal(readSettingsTab('#/settings/accounts'), 'accounts')
  assert.equal(readSettingsTab('#/settings/runtime'), 'runtime')
  assert.equal(readSettingsTab('#/settings/unknown'), null)
})

test('resolveWorkspaceView prioritizes studyView then chat states then home', () => {
  assert.equal(resolveWorkspaceView({ studyView: 'study', inConversation: false, chatLobby: false }), 'study')
  assert.equal(resolveWorkspaceView({ studyView: null, inConversation: true, chatLobby: false }), 'chat')
  assert.equal(resolveWorkspaceView({ studyView: null, inConversation: false, chatLobby: true }), 'chat')
  assert.equal(resolveWorkspaceView({ studyView: null, inConversation: false, chatLobby: false }), 'home')
})

test('workspace navigation consolidates study views into one optional entry across platforms', () => {
  assert.deepEqual(workspaceDestinations(false, { includeStudy: false }).map((d) => d.id), ['home', 'chat'])
  assert.deepEqual(workspaceDestinations(true, { includeStudy: false }).map((d) => d.id), ['home', 'chat', 'library'])
  assert.deepEqual(workspaceDestinations(false, { includeStudy: true }).map((d) => d.id), ['home', 'chat', 'practice'])
  assert.deepEqual(workspaceDestinations(true, { includeStudy: true }).map((d) => d.id), ['home', 'chat', 'library', 'practice'])

  assert.equal(resolveRailActive('practice'), 'practice')
  assert.equal(resolveRailActive('knowledge'), 'practice')
  assert.equal(resolveRailActive('mistakes'), 'practice')
  assert.equal(resolveRailActive('chat'), 'chat')

  const bag = new Map()
  const storage = {
    getItem: (k) => (bag.has(k) ? bag.get(k) : null),
    setItem: (k, v) => bag.set(k, String(v)),
  }
  assert.equal(loadStudyNavEnabled(storage), true)
  assert.equal(saveStudyNavEnabled(false, storage), false)
  assert.equal(bag.get(STUDY_NAV_PREFERENCE), '0')
  assert.equal(loadStudyNavEnabled(storage), false)
  assert.equal(saveStudyNavEnabled(true, storage), true)
  assert.equal(bag.get(STUDY_NAV_PREFERENCE), '1')
  assert.equal(loadStudyNavEnabled(storage), true)
})

test('workspace navigation exports media query breakpoints', () => {
  assert.equal(DOCKED_SIDEBAR, '(min-width: 1100px)')
  assert.equal(DRAWER_WORKBENCH, '(max-width: 1179px)')
})
