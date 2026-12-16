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
    historyDir: path.join(base, '.history'),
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
    await assert.rejects(invoke('search', 'private'), /FORBIDDEN/)
    await assert.rejects(invoke('readAsset', 'root', 'private.jpg'), /FORBIDDEN/)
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
  assert.equal((await api.search('EDITED'))[0].documentId, draft.documentId)
  await fs.writeFile(path.join(one, '示例.svg'), '<svg/>')
  assert.equal((await api.readAsset(id, '示例.svg')).mime, 'image/svg+xml')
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

test('media reads stay under the requested root and only return matching media bytes', async t => {
  const { one, two, library, id, other } = await fixture(t)
  const svg = '<?xml version="1.0"?>\n<!--图示--><svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>'
  const fixtures = [
    ['插图.SVG', 'image/svg+xml', svg],
    ['照片.jpg', 'image/jpeg', Buffer.from('ffd8ffe000', 'hex')],
    ['示意图.png', 'image/png', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')],
    ['动画.gif', 'image/gif', 'GIF89a\x04\x00\x04\x00'],
    ['插图.webp', 'image/webp', 'RIFF\x10\x00\x00\x00WEBPVP8 '],
    ['讲解.mp4', 'video/mp4', '\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00isommp42'],
    ['片段.webm', 'video/webm', Buffer.from('1a45dfa3874282847765626d', 'hex')],
    ['语音.mp3', 'audio/mpeg', 'ID3\x04\x00\x00\x00\x00\x00\x00'],
    ['录音.wav', 'audio/wav', 'RIFF\x24\x00\x00\x00WAVEfmt '],
    ['口述.ogg', 'audio/ogg', 'OggS\x00\x02'],
  ]
  await fs.mkdir(path.join(one, '素材'))
  for (const [name, mime, bytes] of fixtures) {
    const relative = '素材/' + name
    await fs.writeFile(path.join(one, relative), bytes)
    const asset = await library.readAsset(id, relative)
    assert.equal(asset.path, relative)
    assert.equal(asset.mime, mime)
    assert.equal(asset.base64, Buffer.from(bytes).toString('base64'))
    assert.match(asset.assetId, /^[a-f0-9]{64}$/)
    assert.match(asset.revision, /^[a-f0-9]{64}$/)
    await assert.rejects(library.readAsset(other, relative), /MISSING/)
  }
  await fs.writeFile(path.join(two, '图.svg'), '<svg/>')
  await library.forgetRoot(other)
  await assert.rejects(library.readAsset(other, '图.svg'), /UNKNOWN_ROOT/)
  for (const bad of ['../图.svg', '/图.svg', 'd:\\图.svg', 'file:///图.svg', '.cache/图.svg', '素材/.图.svg']) {
    await assert.rejects(library.readAsset(id, bad), /INVALID_PATH/)
  }
  await fs.link(path.join(two, '图.svg'), path.join(one, '引用.svg'))
  await fs.symlink(two, path.join(one, '链接'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(library.readAsset(id, '引用.svg'), /UNSAFE/)
  await assert.rejects(library.readAsset(id, '链接/图.svg'), /UNSAFE/)
  await fs.rename(one, one + '-away')
  await fs.mkdir(one)
  await fs.writeFile(path.join(one, '替换.svg'), svg)
  await assert.rejects(library.readAsset(id, '替换.svg'), /OFFLINE/)
})

test('asset reads reject unsupported, mislabeled, oversized and active content', async t => {
  const { library, one, id } = await fixture(t)
  for (const [name, bytes] of [
    ['画布.html', '<svg/>'], ['脚本.js', 'alert(1)'], ['错名.png', '<svg/>'],
    ['文字.svg', '<html><svg/></html>'], ['视频.mp4', '1234ftypnope'],
    ['脚本.svg', '<svg><script>alert(1)</script></svg>'],
    ['事件.svg', '<svg onload="alert(1)"/>'],
    ['外链.svg', '<svg><image href="https://example.invalid/a.png"/></svg>'],
    ['嵌入.svg', '<svg><foreignObject/></svg>'],
    ['样式.svg', '<svg><style>@import "https://example.invalid/s.css";</style></svg>'],
    ['无效.svg', Buffer.from([0xff])],
  ]) {
    await fs.writeFile(path.join(one, name), bytes)
    await assert.rejects(library.readAsset(id, name), /FORMAT|UNSAFE/)
  }
  await fs.truncate(path.join(one, '视频.mp4'), 16 * 1024 * 1024 + 1)
  await assert.rejects(library.readAsset(id, '视频.mp4'), /TOO_LARGE/)
  // Source editing remains available even when the file is not safe to display.
  assert.match((await library.read(id, '脚本.svg')).text, /script/)
})

test('search matches paths, literal tags and long wiki links across registered roots without registering files', async t => {
  const { library, one, two, options, id, other, base } = await fixture(t)
  const ref = '[[笔记#LRU|' + '缓存算法'.repeat(60) + ']]'
  await fs.mkdir(path.join(one, '章节'))
  await fs.writeFile(path.join(one, '章节', '学习.md'), '前文'.repeat(200) + ref + '\n#操作系统')
  await fs.writeFile(path.join(two, '学习.md'), '另一个 [[笔记]] 使用 LRU')
  await fs.writeFile(path.join(one, '程序.py'), 'print("lru")')
  const opened = await library.read(other, '学习.md')
  const state = options.readRoots()
  assert.deepEqual(await library.search('   '), [])
  for (const query of [null, {}, 'a'.repeat(257)]) await assert.rejects(library.search(query), /INVALID_QUERY/)
  const results = await library.search('  [[笔记 ')
  assert.equal(results.length, 2)
  const local = results.find(r => r.rootId === id)
  assert.equal(local.rootName, '课程')
  assert.equal(local.path, '章节/学习.md')
  assert.ok(local.excerpt.includes(ref))
  assert.ok(local.excerpt.length < 500)
  assert.equal(results.find(r => r.rootId === other).documentId, opened.documentId)
  assert.equal(JSON.stringify(results).includes(base), false)
  assert.deepEqual((await library.search('#操作系统')).map(r => r.rootId), [id])
  assert.deepEqual((await library.search('章节/学习')).map(r => r.path), ['章节/学习.md'])
  assert.equal((await library.search('lru')).length, 3)
  assert.deepEqual(await library.search('.*'), [])
  assert.deepEqual(options.readRoots(), state)
  await library.forgetRoot(other)
  assert.deepEqual((await library.search('[[笔记')).map(r => r.rootId), [id])
  await fs.writeFile(path.join(one, '章节', '学习.md'), '#更新')
  assert.deepEqual(await library.search('[[笔记'), [])
  assert.equal((await library.search('#更新')).length, 1)
})

test('search skips hidden, unlinked, invalid text, offline and oversized files and caps results', async t => {
  const { library, one, two, base, other } = await fixture(t)
  await fs.writeFile(path.join(base, 'private.md'), '敏感')
  await fs.link(path.join(base, 'private.md'), path.join(one, 'hard.md'))
  await fs.symlink(base, path.join(one, '回环'), process.platform === 'win32' ? 'junction' : 'dir')
  await fs.mkdir(path.join(one, '.private'))
  await fs.writeFile(path.join(one, '.private', 'secret.md'), '敏感')
  await fs.writeFile(path.join(one, '.hidden.md'), '敏感')
  await fs.writeFile(path.join(one, 'large.md'), '敏感')
  await fs.truncate(path.join(one, 'large.md'), 5 * 1024 * 1024)
  await fs.writeFile(path.join(one, 'binary.md'), '敏感\0')
  await fs.writeFile(path.join(one, 'invalid.md'), Buffer.concat([Buffer.from('敏感'), Buffer.from([0xff])]))
  await fs.writeFile(path.join(one, 'img.png'), '敏感')
  await fs.writeFile(path.join(two, 'exposed.md'), '唯一可见')
  assert.deepEqual(await library.search('敏感'), [])
  await fs.rename(one, one + '-gone')
  await fs.mkdir(one)
  await fs.writeFile(path.join(one, 'exposed.md'), '唯一可见')
  assert.deepEqual((await library.search('唯一可见')).map(r => r.rootId), [other])
  await Promise.all(Array.from({ length: 101 }, (_, i) => fs.writeFile(path.join(two, i + '.md'), '#作业')))
  assert.equal((await library.search('#作业')).length, 100)
})

test('media reads reject a replaced file while the original file is open', async t => {
  const { one, library, id } = await fixture(t)
  const folder = path.join(one, '素材')
  await fs.mkdir(folder)
  await fs.writeFile(path.join(folder, '图.svg'), '<svg/>')
  const open = fs.open
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args)
    const read = handle.read.bind(handle)
    handle.read = async (...values) => {
      const chunk = await read(...values)
      await fs.rename(path.join(folder, '图.svg'), path.join(one, '原件.svg'))
      await fs.writeFile(path.join(folder, '图.svg'), '<svg/>')
      return chunk
    }
    return handle
  })
  await assert.rejects(library.readAsset(id, '素材/图.svg'), /CONFLICT/)
})

test('historical excerpts survive a restart and move, never a replacement or a revoked grant', async t => {
  const { one, options, library, id, other } = await fixture(t)
  await fs.writeFile(path.join(one, '书.md'), '\ufeff甲\r\n# LRU')
  const old = await library.read(id, '书.md')
  const key = old.documentId
  await library.checkpoint(id, key, old.revision)
  await fs.writeFile(path.join(one, '书.md'), '乙')
  await assert.rejects(library.checkpoint(id, key, old.revision), /CONFLICT/)
  await assert.rejects(library.move(id, old.path, '新版.md', old.revision), /CONFLICT/)
  const edit = await library.readById(id, key)
  const now = await library.save(id, old.path, '丙', edit.revision)
  await library.move(id, old.path, '新版.md', now.revision)
  const restarted = createLibrary(options)
  const items = await restarted.history(id, key)
  assert.equal(items[0].revision, now.revision)
  assert.deepEqual(new Set(items.map(v => v.revision)), new Set([now.revision, old.revision, edit.revision]))
  assert.deepEqual(await restarted.readById(id, key, old.revision), { ...old, path: '新版.md' })
  await assert.rejects(restarted.readById(id, key, '../escape'), /MISSING/)
  await assert.rejects(restarted.readById(other, key, old.revision), /MISSING/)
  await fs.rename(path.join(one, '新版.md'), path.join(one, '原件.md'))
  await fs.writeFile(path.join(one, '新版.md'), '丙')
  await assert.rejects(restarted.readById(id, key, old.revision), /MISSING/)
  await assert.rejects(restarted.history(id, key), /MISSING/)
  assert.equal((await restarted.read(id, '原件.md')).documentId, key)
  await restarted.forgetRoot(id)
  await assert.rejects(restarted.history(id, key), /UNKNOWN_ROOT/)
  await assert.rejects(fs.stat(path.join(options.historyDir, id)), /ENOENT/)
})

test('keyframes are new images only and their identity survives a move', async t => {
  const { one, library, id } = await fixture(t)
  const base64 = Buffer.from('ffd8ffe000', 'hex').toString('base64')
  await library.importFile(id, '帧.jpg', base64)
  const asset = await library.readAsset(id, '帧.jpg')
  await assert.rejects(library.importFile(id, '帧.jpg', base64), /EXISTS/)
  await assert.rejects(library.importFile(id, '脚本.js', base64), /FORMAT/)
  await assert.rejects(library.importFile(id, '图.png', base64), /FORMAT/)
  await assert.rejects(library.importFile(id, '../图.jpg', base64), /INVALID_PATH/)
  await library.move(id, '帧.jpg', '画面.jpg')
  assert.deepEqual(await library.readAsset(id, '画面.jpg'), { ...asset, path: '画面.jpg' })
  await fs.appendFile(path.join(one, '画面.jpg'), 'x')
  const edited = await library.readAsset(id, '画面.jpg')
  assert.equal(edited.assetId, asset.assetId)
  assert.notEqual(edited.revision, asset.revision)
})

test('shared reference example keeps original text, relative paths and independent asset versions', async t => {
  const { one, two, id, other, library } = await fixture(t)
  const data = JSON.parse(await fs.readFile(new URL('../../docs/development/note-reference-example.json', import.meta.url)))
  assert.equal(path.basename(one), data.folder)
  for (const dir of [one, two]) {
    await fs.writeFile(path.join(dir, data.path), data.text)
    await fs.writeFile(path.join(dir, data.asset), data.svg)
  }
  const doc = await library.read(id, data.path)
  const pic = await library.readAsset(id, data.asset)
  assert.notEqual(doc.documentId, (await library.read(other, data.path)).documentId)
  assert.notEqual(pic.assetId, (await library.readAsset(other, data.asset)).assetId)
  assert.equal(pic.path, data.asset)
  await library.save(id, data.path, data.next, doc.revision)
  await library.move(id, data.path, data.moved)
  assert.deepEqual(await library.readById(id, doc.documentId, doc.revision), { ...doc, path: data.moved })
  await assert.rejects(library.readById(other, doc.documentId, doc.revision), /MISSING/)
  await assert.rejects(library.save(id, data.moved, data.text, doc.revision), /CONFLICT/)
  const image = await library.read(id, data.asset)
  await library.save(id, data.asset, data.svg.replace('10', '9'), image.revision)
  const updated = await library.readAsset(id, data.asset)
  assert.equal(updated.assetId, pic.assetId)
  assert.notEqual(updated.revision, pic.revision)
})
