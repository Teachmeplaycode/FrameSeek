import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { protectLibraryWindow, registerLibraryIpc } from '../src/library-ipc.js'

const origin = 'http://127.0.0.1:5185'

function makeWindow() {
  const webContents = new EventEmitter()
  webContents.mainFrame = { url: origin + '/#/library' }
  return { webContents, isDestroyed: () => false }
}

test('unload defaults to preserving the draft and requires explicit discard', () => {
  const win = makeWindow()
  let choice = 0
  protectLibraryWindow(win, {
    showMessageBoxSync(parent, options) {
      assert.equal(parent, win)
      assert.equal(options.defaultId, 0)
      assert.equal(options.cancelId, 0)
      return choice
    },
  })
  let discarded = false
  const attempt = () => win.webContents.emit('will-prevent-unload', { preventDefault: () => { discarded = true } })
  attempt()
  assert.equal(discarded, false)
  choice = 1
  attempt()
  assert.equal(discarded, true)
})

test('backend loss allows only a previously verified draft save in the same document', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-unload-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const win = makeWindow()
  const sender = win.webContents
  const handlers = {}
  const config = {}
  let backend = origin
  protectLibraryWindow(win, {})
  registerLibraryIpc({
    historyDir: path.join(dir, '.history'),
    ipcMain: { handle: (name, fn) => { handlers[name] = fn } },
    getWindow: () => win,
    getBackendUrl: () => backend,
    dialog: { showOpenDialog: async () => ({ filePaths: [dir] }) },
    readDesktopConfig: () => structuredClone(config),
    writeDesktopConfig: value => Object.assign(config, value),
  })
  const invoke = (op, ...args) => handlers['desktop:library:' + op]({ sender, senderFrame: sender.mainFrame }, ...args)
  const [{ id }] = await invoke('pickRoots')
  await invoke('create', id, 'draft.md')
  const original = await invoke('read', id, 'draft.md')
  const draft = await invoke('save', id, 'draft.md', 'saved', original.revision)
  await invoke('activateDraft', id, draft.documentId, draft.revision)
  await assert.rejects(invoke('activateDraft', id, draft.documentId, original.revision), /CONFLICT/)
  await invoke('readById', id, draft.documentId, original.revision)
  await invoke('create', id, 'other.md')
  const other = await invoke('read', id, 'other.md')
  await invoke('readById', id, other.documentId)
  backend = null
  await assert.rejects(invoke('save', id, 'other.md', 'invalid', other.revision), /FORBIDDEN/)
  await assert.rejects(invoke('read', id, 'draft.md'), /FORBIDDEN/)
  await assert.rejects(invoke('save', id, 'other.md', 'other', draft.revision), /FORBIDDEN/)
  await assert.rejects(invoke('save', id, 'draft.md', 'bad', 'unknown'), /FORBIDDEN/)
  sender.mainFrame.url = origin + '/api/private'
  await assert.rejects(invoke('save', id, 'draft.md', 'bad', draft.revision), /FORBIDDEN/)
  sender.mainFrame.url = origin + '/'
  const first = await invoke('save', id, 'draft.md', 'first', draft.revision)
  const next = await invoke('save', id, 'draft.md', 'second', first.revision)
  sender.emit('did-navigate')
  await assert.rejects(invoke('save', id, 'draft.md', 'bad', next.revision), /FORBIDDEN/)
  assert.equal(await fs.readFile(path.join(dir, 'draft.md'), 'utf8'), 'second')
})

test('the desktop quit handler only stops the backend after windows agree to unload', async () => {
  const app = new EventEmitter()
  const calls = []
  app.getPath = () => '/mock'
  app.requestSingleInstanceLock = () => true
  app.whenReady = () => new Promise(() => {})
  app.exit = () => calls.push('exit')
  const file = new URL('../src/main.js', import.meta.url)
  const fromMain = createRequire(file)
  vm.runInNewContext(await fs.readFile(file, 'utf8'), {
    __dirname: '/mock',
    require(name) {
      if (name === 'electron') return { app, ipcMain: { handle() {} } }
      if (name === './runtime') return { terminateProcessTree: async () => { calls.push('stop') } }
      return fromMain(name)
    },
  })
  const event = { preventDefault() { calls.push('prevent') } }
  app.emit('before-quit', event)
  assert.deepEqual(calls, [])
  app.emit('will-quit', event)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['prevent', 'stop', 'exit'])
})
