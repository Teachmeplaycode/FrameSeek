import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import runtime from '../src/runtime.js'

const {
  DEFAULT_DESKTOP_PORT,
  buildBackendEnv,
  buildRuntimePath,
  findExecutable,
  findFreePort,
  findLegacyIndexedDbPort,
  findPreferredPort,
  resolvePaths,
  resolvePythonCandidate,
  terminateProcessTree,
  waitForBackendHealth,
} = runtime

test('resolvePaths separates packaged userData paths from development repo paths', () => {
  const devPaths = resolvePaths({
    isPackaged: false,
    repoRoot: '/repo',
    userDataDir: '/user-data',
    env: {},
  })
  assert.equal(devPaths.frontDistDir, path.join('/repo', 'front', 'dist'))
  assert.equal(devPaths.backendDir, path.join('/repo', 'backend'))
  assert.equal(devPaths.dataDir, path.join('/repo', 'backend', 'data'))
  assert.equal(devPaths.configDir, path.join('/repo', 'backend'))

  const packagedPaths = resolvePaths({
    isPackaged: true,
    resourcesPath: '/Applications/FrameSeek.app/Contents/Resources',
    userDataDir: '/Users/alice/Library/Application Support/FrameSeek',
    env: {},
  })
  assert.equal(packagedPaths.frontDistDir, path.join('/Applications/FrameSeek.app/Contents/Resources', 'front-dist'))
  assert.equal(packagedPaths.backendDir, path.join('/Applications/FrameSeek.app/Contents/Resources', 'backend'))
  assert.equal(packagedPaths.dataDir, path.join('/Users/alice/Library/Application Support/FrameSeek', 'data'))
  assert.equal(packagedPaths.configDir, path.join('/Users/alice/Library/Application Support/FrameSeek', 'config'))
})

test('resolvePythonCandidate checks explicit override, saved config, repo venv, and managed venv in order', () => {
  const paths = {
    backendDir: '/app/backend',
    managedVenvDir: '/user/backend-venv',
  }
  const existing = new Set([path.posix.join('/app/backend', '.venv', 'bin', 'python')])
  const found = resolvePythonCandidate({
    paths,
    savedConfig: {},
    env: {},
    platform: 'darwin',
    existsSync: (p) => existing.has(p),
  })
  assert.equal(found.needsBootstrap, false)
  assert.equal(found.python, path.posix.join('/app/backend', '.venv', 'bin', 'python'))

  const missing = resolvePythonCandidate({
    paths,
    savedConfig: {},
    env: {},
    platform: 'win32',
    existsSync: () => false,
  })
  assert.equal(missing.needsBootstrap, true)
  assert.match(missing.python, /Scripts[\\/]python\.exe$/)
})

test('optional Python installs follow the live interpreter including managed, custom and isolated Windows', () => {
  for (const platform of ['win32', 'darwin']) {
    const win = platform === 'win32'
    const p = win ? path.win32 : path.posix
    const userDataDir = win ? 'D:/用户/帧寻' : '/user/帧寻'
    const paths = resolvePaths({
      isPackaged: true, platform, resourcesPath: win ? 'C:/Program Files/帧寻' : '/Applications/帧寻',
      userDataDir, env: {},
    })
    const custom = win ? 'D:/自定义/python.exe' : '/custom/bin/python'
    const backend = (savedConfig, existsSync = () => true) => {
      const { python } = resolvePythonCandidate({ paths, platform, savedConfig, env: {}, existsSync })
      return buildBackendEnv({
        paths, port: 4321, python, platform, existsSync,
        baseEnv: { FRAMESEEK_OPTIONAL_RUNTIME: 'not the application directory' },
      })
    }
    const standard = backend({}, (file) => !file.includes('.venv'))
    assert.equal(standard.FRAMESEEK_PYTHON_SOURCE, win ? 'bundled' : 'managed')
    assert.equal(standard.FRAMESEEK_OPTIONAL_RUNTIME, p.join(userDataDir, 'optional-python'))
    assert.equal(backend({ pythonPath: custom }).FRAMESEEK_PYTHON_SOURCE, 'custom')
    if (!win) assert.equal(backend({}).FRAMESEEK_PYTHON_SOURCE, 'project')
  }
})

test('buildRuntimePath prepends Homebrew and user bins without duplicates and buildBackendEnv sets overrides', () => {
  const macPath = buildRuntimePath('/usr/bin:/opt/homebrew/bin', 'darwin', '/Users/alice')
  const parts = macPath.split(':')
  assert.equal(parts[0], '/opt/homebrew/bin')
  assert.equal(parts.filter((p) => p === '/opt/homebrew/bin').length, 1)

  const foundUv = findExecutable('uv', macPath, 'darwin', (p) => p === '/opt/homebrew/bin/uv')
  assert.equal(foundUv, '/opt/homebrew/bin/uv')

  const env = buildBackendEnv({
    paths: { dataDir: '/d', configDir: '/c', frontDistDir: '/f', alcedoBin: '/app/bin/alcedo' },
    port: 18123,
    baseEnv: { PATH: '/usr/bin' },
    platform: 'darwin',
    homeDir: '/Users/alice',
    existsSync: (p) => p === '/app/bin/alcedo',
  })
  assert.equal(env.GONGJING_DATA_DIR, '/d')
  assert.equal(env.GONGJING_CONFIG_DIR, '/c')
  assert.equal(env.FRAMESEEK_FRONT_DIST, '/f')
  assert.equal(env.ALCEDO_BIN, '/app/bin/alcedo')
  assert.equal(env.FRAMESEEK_DESKTOP, '1')
  assert.equal(env.FRAMESEEK_PORT, '18123')
})

test('Alcedo respects an explicit binary and allows backend discovery when the bundle is missing', () => {
  const options = {
    paths: { dataDir: '/data', alcedoBin: '/app/bin/alcedo' },
    platform: 'darwin',
    port: 18123,
  }
  const custom = buildBackendEnv({
    ...options, baseEnv: { ALCEDO_BIN: '/custom/alcedo' }, existsSync: () => true,
  })
  assert.equal(custom.ALCEDO_BIN, '/custom/alcedo')
  const missing = buildBackendEnv({ ...options, baseEnv: {}, existsSync: () => false })
  assert.equal(missing.ALCEDO_BIN, undefined)
  assert.equal(missing.GONGJING_DATA_DIR, '/data')
})

test('findFreePort and waitForBackendHealth succeed against a local HTTP server', async () => {
  const port = await findFreePort('127.0.0.1')
  assert.ok(port > 0)

  let ready = false
  const server = http.createServer((req, res) => {
    if (req.url === '/api/health' && ready) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, version: 'test' }))
      return
    }
    res.writeHead(503)
    res.end('starting')
  })

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  setTimeout(() => { ready = true }, 120)
  try {
    const data = await waitForBackendHealth(`http://127.0.0.1:${port}/api/health`, {
      timeoutMs: 3000,
      intervalMs: 40,
    })
    assert.equal(data.ok, true)
    assert.equal(data.version, 'test')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('findPreferredPort reuses a stable port and falls back when occupied', async () => {
  const first = await findFreePort('127.0.0.1')
  const second = await findFreePort('127.0.0.1')
  assert.equal(await findPreferredPort([first], '127.0.0.1'), first)

  const blocker = http.createServer()
  await new Promise((resolve) => blocker.listen(first, '127.0.0.1', resolve))
  try {
    const picked = await findPreferredPort([first, second], '127.0.0.1')
    assert.notEqual(picked, first)
    assert.equal(picked, second)
  } finally {
    await new Promise((resolve) => blocker.close(resolve))
  }
})

test('findLegacyIndexedDbPort picks the latest legacy port with blob data until default port exists', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frameseek-idb-'))
  try {
    const idbDir = path.join(tmpDir, 'IndexedDB')
    fs.mkdirSync(idbDir, { recursive: true })
    assert.equal(findLegacyIndexedDbPort(tmpDir), null)

    const oldBlob = path.join(idbDir, 'http_127.0.0.1_52001.indexeddb.blob')
    const oldDb = path.join(idbDir, 'http_127.0.0.1_52001.indexeddb.leveldb')
    const newBlob = path.join(idbDir, 'http_127.0.0.1_52689.indexeddb.blob')
    const newDb = path.join(idbDir, 'http_127.0.0.1_52689.indexeddb.leveldb')
    for (const dir of [oldBlob, oldDb, newBlob, newDb]) fs.mkdirSync(dir)
    const earlier = new Date(Date.now() - 60_000)
    const later = new Date(Date.now() - 1_000)
    fs.utimesSync(oldBlob, earlier, earlier)
    fs.utimesSync(oldDb, earlier, earlier)
    fs.utimesSync(newBlob, later, later)
    fs.utimesSync(newDb, later, later)

    assert.equal(findLegacyIndexedDbPort(tmpDir), 52689)

    fs.mkdirSync(path.join(idbDir, `http_127.0.0.1_${DEFAULT_DESKTOP_PORT}.indexeddb.leveldb`))
    assert.equal(findLegacyIndexedDbPort(tmpDir), null)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('win32 runtime paths, PATH deduplication, UTF-8 env, and process-tree termination', async () => {
  const winPaths = resolvePaths({
    isPackaged: true,
    resourcesPath: 'C:\\Program Files\\FrameSeek\\resources',
    userDataDir: 'C:\\Users\\Alice\\AppData\\Roaming\\FrameSeek',
    env: {},
    platform: 'win32',
  })
  assert.equal(winPaths.binDir, 'C:\\Program Files\\FrameSeek\\resources\\bin')
  assert.equal(winPaths.alcedoBin, 'C:\\Program Files\\FrameSeek\\resources\\bin\\alcedo.exe')

  const winPath = buildRuntimePath(
    'C:\\Windows\\System32;c:\\users\\alice\\.local\\bin',
    'win32',
    'C:\\Users\\Alice',
    {
      extraDirs: [winPaths.binDir],
      env: {
        LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
        ProgramData: 'C:\\ProgramData',
      },
    },
  )
  const parts = winPath.split(';')
  assert.equal(parts[0], 'C:\\Program Files\\FrameSeek\\resources\\bin')
  assert.ok(parts.includes('C:\\Users\\Alice\\AppData\\Local\\uv\\bin'))
  assert.ok(parts.includes('C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WinGet\\Links'))
  assert.ok(parts.includes('C:\\Users\\Alice\\scoop\\shims'))
  assert.ok(parts.includes('C:\\ProgramData\\chocolatey\\bin'))
  assert.equal(parts.filter((p) => p.toLowerCase() === 'c:\\users\\alice\\.local\\bin').length, 1)

  const foundUv = findExecutable(
    'uv',
    winPath,
    'win32',
    (p) => p === 'C:\\Users\\Alice\\AppData\\Local\\uv\\bin\\uv.exe',
  )
  assert.equal(foundUv, 'C:\\Users\\Alice\\AppData\\Local\\uv\\bin\\uv.exe')

  const env = buildBackendEnv({
    paths: winPaths,
    port: 41890,
    baseEnv: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    existsSync: (p) => p === winPaths.alcedoBin,
  })
  assert.equal(env.PYTHONUTF8, '1')
  assert.equal(env.PYTHONIOENCODING, 'utf-8')
  assert.equal(env.UV_LINK_MODE, 'copy')
  assert.equal(env.ALCEDO_BIN, winPaths.alcedoBin)
  assert.ok(env.PATH.startsWith(`${winPaths.binDir};`))

  const calls = []
  const fakeProc = { pid: 4321, exitCode: null, killed: false, kill() {} }
  await terminateProcessTree(fakeProc, {
    platform: 'win32',
    spawnFn(cmd, args, opts) {
      calls.push({ cmd, args, opts })
      return {
        once(event, cb) {
          if (event === 'exit') setImmediate(() => cb(0))
        },
      }
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, 'taskkill')
  assert.deepEqual(calls[0].args, ['/PID', '4321', '/T', '/F'])
  assert.equal(calls[0].opts.windowsHide, true)
})

test('Windows installs bypass a partial backend-venv, including a saved path to it', () => {
  const paths = resolvePaths({
    isPackaged: true, platform: 'win32', env: {},
    resourcesPath: 'D:/帧寻 App/resources', userDataDir: 'C:/用户/帧寻 FrameSeek',
  })
  const bundled = path.win32.join('D:/帧寻 App/resources', 'python', 'python.exe')
  const managed = runtime.venvPythonPath(paths.managedVenvDir, 'win32')
  const custom = 'D:/Python/app.exe'
  const choose = (files, pythonPath, env = {}) => resolvePythonCandidate({
    paths, platform: 'win32', env, savedConfig: { pythonPath },
    existsSync: (file) => files.includes(file),
  })
  const expected = { python: bundled, needsBootstrap: false }
  assert.deepEqual(choose([bundled]), expected)
  assert.deepEqual(choose([managed, bundled]), expected)
  assert.deepEqual(choose([managed, bundled], managed), expected)
  assert.deepEqual(choose([bundled, managed.toUpperCase()], managed.toUpperCase()), expected)
  assert.deepEqual(choose([bundled], custom), expected)
  assert.equal(choose([bundled, custom], custom).python, custom)
  assert.equal(choose([bundled, custom], bundled, { FRAMESEEK_PYTHON: custom }).python, custom)
  assert.throws(() => choose([managed]), /重新安装/)
})

test('macOS upgrades append the packaged pinyin fallback only for an existing app-managed interpreter', () => {
  const paths = resolvePaths({
    isPackaged: true, resourcesPath: '/Applications/帧寻 App/Resources',
    userDataDir: '/profiles/帧寻', platform: 'darwin', env: {},
  })
  const managed = runtime.venvPythonPath(paths.managedVenvDir, 'darwin')
  const compat = '/Applications/帧寻 App/Resources/pinyin-compat'
  const files = new Set([managed, compat + '/pypinyin/__init__.py', '/custom/bin/python'])
  const choose = (env = {}, savedConfig = {}) => resolvePythonCandidate({
    paths, platform: 'darwin', env, savedConfig, existsSync: file => files.has(file),
  })
  const selected = choose()
  assert.equal(selected.needsBootstrap, false)
  assert.equal(selected.pinyinFallback, compat)
  const args = runtime.backendPythonArgs({ ...selected, paths, port: 4800 })
  assert.deepEqual(args.slice(0, 2), ['-B', '-c'])
  assert.match(args[2], /sys\.path\.append/)
  assert.equal(args[3], compat)
  assert.deepEqual(args.slice(4), ['cloud_app:app', '--app-dir', paths.backendDir, '--host', '127.0.0.1', '--port', '4800'])
  for (const path of [managed, '/custom/bin/python']) {
    for (const choice of [choose({ FRAMESEEK_PYTHON: path }), choose({}, { pythonPath: path })]) {
      assert.equal(choice.pinyinFallback, undefined)
      assert.deepEqual(runtime.backendPythonArgs({ ...choice, paths, port: 4800 }).slice(0, 2), ['-m', 'uvicorn'])
    }
  }
  files.add(paths.backendDir + '/.venv/bin/python')
  assert.equal(choose().pinyinFallback, undefined)
  files.delete(paths.backendDir + '/.venv/bin/python')
  files.delete(compat + '/pypinyin/__init__.py')
  assert.deepEqual(choose(), { python: managed, needsBootstrap: false })
  files.add(compat + '/pypinyin/__init__.py')
  assert.equal(resolvePaths({
    isPackaged: true, platform: 'darwin', resourcesPath: '/Applications/帧寻 App/Resources',
    env: { FRAMESEEK_BACKEND_DIR: '/custom/backend' },
  }).pinyinCompatDir, null)
  files.delete(managed)
  assert.deepEqual(choose(), { python: managed, needsBootstrap: true })
})

test('pinyin packaging trusts only a verified universal wheel from the backend lock', async () => {
  const { pinyinWheel, verifyWheel } = await import('../scripts/prepare-python.mjs')
  const lock = fs.readFileSync(new URL('../../backend/uv.lock', import.meta.url), 'utf8')
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const wheel = pinyinWheel(lock)
  assert.match(wheel.url, /^https:\/\/files\.pythonhosted\.org\/packages\/.+\/pypinyin-[^/]+-none-any\.whl$/)
  assert.match(wheel.sha256, /^[a-f0-9]{64}$/)
  assert.ok(lock.includes('sha256:' + wheel.sha256))
  assert.throws(() => verifyWheel(Buffer.from('invalid'), wheel), /SHA-256/)
  assert.throws(() => pinyinWheel(lock.replace(wheel.url, 'https://invalid.example/other.whl')), /pypinyin/)
  assert.equal(manifest.build.beforePack, './scripts/prepare-python.mjs')
  assert.ok(manifest.build.mac.extraResources.some(r => r.to === 'pinyin-compat' && r.from === 'build/bin/pinyin-compat'))
  assert.ok(!manifest.build.win.extraResources.some(r => r.to === 'pinyin-compat'))
})

test('macOS pinyin packaging keeps the license and rejects incomplete replacement wheels',
  { skip: process.platform !== 'darwin' }, async (t) => {
    const { execFileSync } = await import('node:child_process')
    const { createHash } = await import('node:crypto')
    const { unpackPinyin } = await import('../scripts/prepare-python.mjs')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), '帧寻 pinyin '))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const license = 'pypinyin-1.0.dist-info/licenses/LICENSE.txt'
    const notice = 'Copyright (c) test fixture\nTHE SOFTWARE IS PROVIDED "AS IS"\n'
    fs.mkdirSync(path.join(dir, path.dirname(license)), { recursive: true })
    fs.writeFileSync(path.join(dir, license), notice)
    fs.mkdirSync(path.join(dir, 'pypinyin'))
    for (const file of ['__init__.py', 'phrases_dict.json', 'pinyin_dict.json']) {
      fs.writeFileSync(path.join(dir, 'pypinyin', file), '{}')
    }
    const build = path.join(dir, 'bin')
    const unpack = () => {
      const bytes = execFileSync('/usr/bin/zip', ['-qr', '-', 'pypinyin', license], { cwd: dir })
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      return unpackPinyin(build, { version: '1.0', sha256 }, bytes)
    }
    await unpack()
    assert.equal(fs.readFileSync(path.join(build, 'pinyin-compat', license), 'utf8'), notice)
    fs.writeFileSync(path.join(dir, license), 'incomplete')
    await assert.rejects(unpack(), /MIT notice/)
    fs.writeFileSync(path.join(dir, license), notice)
    fs.unlinkSync(path.join(dir, 'pypinyin/phrases_dict.json'))
    await assert.rejects(unpack(), /phrases_dict\.json/)
    assert.deepEqual(fs.readdirSync(build), ['pinyin-compat'])
    assert.ok(fs.existsSync(path.join(build, 'pinyin-compat/pypinyin/phrases_dict.json')))
  })

test('Windows keeps its isolated bundled launcher when upgrading macOS pinyin support', () => {
  const paths = resolvePaths({
    isPackaged: true, platform: 'win32', env: {},
    resourcesPath: 'D:/App/resources', userDataDir: 'C:/profiles/test',
  })
  const choice = resolvePythonCandidate({ paths, platform: 'win32', env: {}, existsSync: () => true })
  assert.equal(choice.pinyinFallback, undefined)
  assert.deepEqual(runtime.backendPythonArgs({ ...choice, paths, port: 4800 }).slice(0, 7),
    ['-I', '-B', '-X', 'utf8', '-u', '-m', 'uvicorn'])
})
