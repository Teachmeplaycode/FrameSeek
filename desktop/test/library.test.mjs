import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { createLibrary, sameOpenFile } from '../src/library.js'
import { registerLibraryIpc } from '../src/library-ipc.js'

test('only a Windows file handle can report the low 32 bits of the volume ID', () => {
  const file = { dev: 0x12345678fedcba98n, ino: 31n, birthtimeNs: 5820n, mtimeNs: 6124n,
    size: 42n, nlink: 1n, isFile: () => true }
  const handle = { ...file, dev: 0xfedcba98n }
  assert.ok(sameOpenFile(file, file, 'win32'))
  assert.ok(sameOpenFile(file, handle, 'win32'))
  assert.ok(sameOpenFile({ ...file, dev: 0n }, handle, 'win32'))
  assert.equal(sameOpenFile({ ...file, dev: 0n }, handle, 'linux'), false)
  assert.equal(sameOpenFile(file, handle, 'darwin'), false)
  assert.equal(sameOpenFile(file, handle, 'linux'), false)
  assert.equal(sameOpenFile(handle, file, 'win32'), false)
  for (const mismatch of [{ dev: 0x98765432fedcba98n }, { dev: 1n }, { ino: 51n },
    { birthtimeNs: 5821n }, { mtimeNs: 6125n }, { size: 41n }, { nlink: 2n }, { isFile: () => false }]) {
    assert.equal(sameOpenFile(file, { ...handle, ...mismatch }, 'win32'), false)
  }
})

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-notes-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const one = path.join(base, '甲', '课程')
  const two = path.join(base, '乙', '课程')
  await fs.mkdir(one, { recursive: true })
  await fs.mkdir(two, { recursive: true })
  let saved = []
  const options = {
    readRoots: () => structuredClone(saved),
    storeRoots: next => { saved = structuredClone(next) },
    pickDirectories: async () => [one, one, two],
  }
  const library = createLibrary(options)
  const [{ id }, other] = await library.pickRoots()
  return { base, one, two, library, options, id, other: other.id }
}

test('root selection de-duplicates folders, persists and revokes without touching originals', async t => {
  const { one, two, library, options, id, other } = await fixture(t)
  const roots = [{ id, name: '课程' }, { id: other, name: '课程' }]
  assert.notEqual(id, other)
  assert.deepEqual(await library.pickRoots(), roots)
  assert.deepEqual(await createLibrary(options).listRoots(), roots)
  await fs.writeFile(path.join(one, '教材.md'), 'A')
  await fs.writeFile(path.join(two, '教材.md'), 'A')
  const first = await library.read(id, '教材.md')
  assert.notEqual(first.documentId, (await library.read(other, '教材.md')).documentId)
  assert.deepEqual(await library.forgetRoot(id), roots.slice(1))
  assert.equal(await fs.readFile(path.join(one, '教材.md'), 'utf8'), 'A')
  await assert.rejects(library.read(id, '教材.md'), /UNKNOWN_ROOT/)
  await assert.rejects(library.list(one), /UNKNOWN_ROOT/)
})

test('on-demand listing, source text, moves and atomic saves retain the document identity', async t => {
  const { one, library, options, id } = await fixture(t)
  await library.create(id, '算法', 'directory')
  await library.create(id, '算法/LRU.py')
  await fs.writeFile(path.join(one, '课件.mp4'), 'dummy')
  assert.deepEqual(await library.list(id), [
    { name: '算法', path: '算法', kind: 'directory', editable: false },
    { name: '课件.mp4', path: '课件.mp4', kind: 'file', editable: false },
  ])
  assert.deepEqual(await library.list(id, '算法'), [
    { name: 'LRU.py', path: '算法/LRU.py', kind: 'file', editable: true },
  ])
  const first = await library.read(id, '算法/LRU.py')
  const saved = await library.save(id, '算法/LRU.py', '# page 1', first.revision)
  assert.equal(saved.documentId, first.documentId)
  assert.notEqual(saved.revision, first.revision)
  await library.move(id, '算法', '复习')
  await library.move(id, '复习/LRU.py', '复习/例题.py')
  const next = await createLibrary(options).read(id, '复习/例题.py')
  assert.equal(next.documentId, first.documentId)
  assert.equal(next.text, '# page 1')
  await library.copy(id, '复习/例题.py', '副本.py')
  assert.notEqual((await library.read(id, '副本.py')).documentId, next.documentId)
  await assert.rejects(library.move(id, '副本.py', '复习/例题.py'), /EXISTS/)
  await assert.rejects(library.create(id, '副本.py'), /EXISTS/)
  await assert.rejects(library.create(id, '不存在/新文档.md'), /MISSING/)
  assert.equal((await library.read(id, '副本.py')).text, '# page 1')
})

test('concurrent saves and external changes never silently overwrite a newer revision', async t => {
  const { library, id, one } = await fixture(t)
  const disk = path.join(one, '题目.md')
  await fs.writeFile(disk, '\ufeffone\r\ntwo')
  const { revision } = await library.read(id, '题目.md')
  const [ok, conflict] = await Promise.allSettled([
    library.save(id, '题目.md', 'abc\nxyz', revision),
    library.save(id, '题目.md', 'wrong', revision),
  ])
  assert.equal(ok.status, 'fulfilled')
  assert.match(conflict.reason.message, /CONFLICT/)
  assert.equal(await fs.readFile(disk, 'utf8'), '\ufeffabc\r\nxyz')
  await fs.writeFile(disk, 'external')
  await assert.rejects(library.save(id, '题目.md', 'replace', ok.value.revision), /CONFLICT/)
  assert.equal(await fs.readFile(disk, 'utf8'), 'external')
  const previous = await library.read(id, '题目.md')
  await fs.writeFile(path.join(one, '替换.md'), 'external')
  await fs.rename(path.join(one, '替换.md'), disk)
  await assert.rejects(library.save(id, '题目.md', 'replace', previous.revision), /CONFLICT/)
  assert.notEqual((await library.read(id, '题目.md')).documentId, previous.documentId)
  assert.deepEqual(await fs.readdir(one), ['题目.md'])
})

test('text IO refuses binary, malformed UTF-8 and oversized files', async t => {
  const { library, id, one } = await fixture(t)
  await fs.writeFile(path.join(one, 'note.md'), Buffer.from([0xff, 0xff]))
  await assert.rejects(library.read(id, 'note.md'), /FORMAT/)
  await fs.writeFile(path.join(one, 'note.md'), Buffer.from([0]))
  await assert.rejects(library.read(id, 'note.md'), /FORMAT/)
  await fs.truncate(path.join(one, 'note.md'), 5 * 1024 * 1024)
  await assert.rejects(library.read(id, 'note.md'), /TOO_LARGE/)
  await fs.writeFile(path.join(one, 'large.mov'), 'media')
  await assert.rejects(library.read(id, 'large.mov'), /FORMAT/)
})

test('portable paths cannot alias ancestors, devices, streams, dotfiles or another root', async t => {
  const { library, id, one, two } = await fixture(t)
  for (const bad of ['', '..', '../outside.md', 'a/b/../x', './1', 'a//b', '/abs',
    'C:/root', 'C:\\abc.txt', '\\\\server\\share', 'CON.md', 'file:stream', '.env', 'a.', 'a ', 'a\0.txt', two, null]) {
    await assert.rejects(library.create(id, bad), /INVALID_PATH/)
  }
  await assert.rejects(library.trash(id, ''), /INVALID_PATH/)
  await assert.rejects(library.move(id, '', 'other'), /INVALID_PATH/)
  await fs.writeFile(path.join(two, 'target.md'), 'private')
  await fs.symlink(two, path.join(one, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(library.list(id, 'link'), /UNSAFE/)
  await assert.rejects(library.read(id, 'link/target.md'), /UNSAFE/)
  await assert.rejects(library.create(id, 'link/new.md'), /UNSAFE/)
  await fs.link(path.join(two, 'target.md'), path.join(one, 'hardlink.md'))
  await assert.rejects(library.read(id, 'hardlink.md'), /UNSAFE/)
  await fs.rename(one, one + '-away')
  await assert.rejects(library.list(id), /OFFLINE/)
  await fs.mkdir(one)
  await assert.rejects(library.list(id), /OFFLINE/)
  await fs.rmdir(one)
  await fs.rename(one + '-away', one)
  assert.equal((await library.list(id)).some(e => e.name === 'link'), false)
})

test('IPC limits access to the exact app frame, confirms trash, and hides OS paths', async t => {
  const { one } = await fixture(t)
  const handlers = {}
  const backend = 'http://127.0.0.1:5185'
  const mainFrame = { url: backend + '/#/library' }
  const webContents = { mainFrame }
  const event = { sender: webContents, senderFrame: mainFrame }
  const config = {}
  let selected = [one], response = 0, trashed = null, revealed = null
  registerLibraryIpc({
    ipcMain: { handle: (key, handler) => { handlers[key] = handler } },
    getWindow: () => ({ isDestroyed: () => false, webContents }),
    getBackendUrl: () => backend,
    readDesktopConfig: () => structuredClone(config),
    writeDesktopConfig: patch => Object.assign(config, patch),
    dialog: {
      showOpenDialog: async () => ({ canceled: !selected, filePaths: selected }),
      showMessageBox: async () => ({ response }),
    },
    shell: {
      trashItem: async item => { trashed = item },
      showItemInFolder: item => { revealed = item },
    },
  })
  // Exercise the actual sandbox preload, not a second copy of the renderer API.
  const sandbox = { document: { documentElement: { dataset: {} } }, process: { platform: process.platform } }
  sandbox.require = name => {
    assert.equal(name, 'electron')
    return {
      contextBridge: { exposeInMainWorld: (key, api) => { sandbox[key] = api } },
      ipcRenderer: { invoke: (channel, ...args) => handlers[channel](event, ...args) },
    }
  }
  vm.runInNewContext(await fs.readFile(new URL('../src/preload.js', import.meta.url), 'utf8'), sandbox)
  const api = sandbox.frameSeekDesktop.library
  assert.deepEqual(Object.keys(api).sort(), Object.keys(handlers).map(key => key.split(':').pop()).sort())
  const invoke = (name, ...args) => api[name](...args)
  for (const url of [backend + '1/', backend + '/api/private', backend + '.bad/', 'file:///tmp/index.html']) {
    mainFrame.url = url
    await assert.rejects(invoke('pickRoots'), /FORBIDDEN/)
  }
  mainFrame.url = backend + '/'
  await assert.rejects(handlers['desktop:library:listRoots']({ sender: webContents, senderFrame: { ...mainFrame } }), /FORBIDDEN/)
  await assert.rejects(handlers['desktop:library:listRoots']({ sender: {}, senderFrame: mainFrame }), /FORBIDDEN/)
  const [{ id }] = await invoke('pickRoots')
  selected = null
  assert.deepEqual(await invoke('pickRoots'), [{ id, name: '课程' }])
  await invoke('create', id, 'draft.md')
  const draft = await api.read(id, 'draft.md')
  await api.save(id, 'draft.md', 'edited', draft.revision)
  assert.equal((await api.read(id, 'draft.md')).text, 'edited')
  await invoke('reveal', id, 'draft.md')
  assert.equal(revealed, await fs.realpath(path.join(one, 'draft.md')))
  assert.equal(await invoke('trash', id, 'draft.md'), false)
  assert.equal(trashed, null)
  response = 1
  assert.equal(await invoke('trash', id, 'draft.md'), true)
  assert.equal(trashed, revealed)
  selected = [path.join(one, 'missing')]
  await assert.rejects(invoke('pickRoots'), e => e.message.startsWith('IO ') && !e.message.includes(one))
})

test('reselecting a renamed root reconnects the original grant and identity', async t => {
  const { library, id, one, options } = await fixture(t)
  await library.create(id, 'memo.md')
  const original = await library.read(id, 'memo.md')
  const moved = one + '-renamed'
  await fs.rename(one, moved)
  await assert.rejects(library.list(id), /OFFLINE/)
  const restarted = createLibrary({ ...options, pickDirectories: async () => [moved] })
  assert.equal((await restarted.pickRoots()).length, 2)
  assert.deepEqual(await restarted.read(id, 'memo.md'), original)
})

test('a replaced file during a trash prompt is not sent to the recycle bin', async t => {
  const { library, id, one, options } = await fixture(t)
  await library.create(id, 'memo.md')
  const guarded = createLibrary({
    ...options,
    confirmTrash: async file => {
      await fs.rename(file, path.join(one, 'original.md'))
      await fs.writeFile(file, 'other')
      return true
    },
    trashItem: () => assert.fail('unexpected trash'),
  })
  await assert.rejects(guarded.trash(id, 'memo.md'), /CONFLICT/)
})

test('a citation survives parent moves and restarts, but never opens a replacement by name', async t => {
  const { library, id, one, other, options } = await fixture(t)
  await library.create(id, '课程', 'directory')
  await library.create(id, '课程/笔记.md')
  const ref = await library.read(id, '课程/笔记.md')
  await assert.rejects(library.move(id, ref.path, '课程/笔记'), /FORMAT/)
  await library.move(id, '课程', '复习')
  const restarted = createLibrary(options)
  const next = await restarted.readById(id, ref.documentId)
  assert.equal(next.revision, ref.revision)
  assert.equal(next.path, '复习/笔记.md')
  await assert.rejects(restarted.readById(other, ref.documentId), /MISSING/)
  await fs.rename(path.join(one, next.path), path.join(one, 'moved.md'))
  await fs.writeFile(path.join(one, next.path), '不同的文件')
  await assert.rejects(restarted.readById(id, ref.documentId), /MISSING/)
})
