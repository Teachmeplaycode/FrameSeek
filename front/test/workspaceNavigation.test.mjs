import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DOCKED_SIDEBAR,
  DRAWER_WORKBENCH,
  readSettingsTab,
  resolveWorkspaceView,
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

test('workspace navigation exports media query breakpoints', () => {
  assert.equal(DOCKED_SIDEBAR, '(min-width: 1100px)')
  assert.equal(DRAWER_WORKBENCH, '(max-width: 1179px)')
})
