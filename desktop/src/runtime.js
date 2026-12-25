'use strict'

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')

function isWindows(platform = process.platform) {
  return platform === 'win32'
}

function pathForPlatform(platform = process.platform) {
  return isWindows(platform) ? path.win32 : path.posix
}

function venvPythonPath(venvDir, platform = process.platform) {
  const pathMod = pathForPlatform(platform)
  return isWindows(platform)
    ? pathMod.join(venvDir, 'Scripts', 'python.exe')
    : pathMod.join(venvDir, 'bin', 'python')
}

function buildRuntimePath(
  basePath = process.env.PATH || '',
  platform = process.platform,
  homeDir = os.homedir(),
  { extraDirs = [], env = process.env } = {},
) {
  const pathMod = pathForPlatform(platform)
  const sep = isWindows(platform) ? ';' : ':'
  const localAppData = isWindows(platform)
    ? (env.LOCALAPPDATA || pathMod.join(homeDir, 'AppData', 'Local'))
    : ''
  const programData = isWindows(platform)
    ? (env.ProgramData || 'C:\\ProgramData')
    : ''
  const extras = isWindows(platform)
    ? [
        ...extraDirs,
        pathMod.join(homeDir, '.local', 'bin'),
        pathMod.join(localAppData, 'uv', 'bin'),
        pathMod.join(homeDir, '.cargo', 'bin'),
        pathMod.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
        pathMod.join(homeDir, 'scoop', 'shims'),
        pathMod.join(programData, 'chocolatey', 'bin'),
      ]
    : [
        ...extraDirs,
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        pathMod.join(homeDir, '.local', 'bin'),
        pathMod.join(homeDir, '.cargo', 'bin'),
        '/usr/bin',
        '/bin',
      ]
  const seen = new Set()
  const merged = []
  for (const entry of [...extras, ...String(basePath).split(sep)]) {
    const clean = String(entry || '').trim()
    if (!clean) continue
    const key = isWindows(platform) ? clean.toLowerCase() : clean
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(clean)
  }
  return merged.join(sep)
}

function findExecutable(name, pathValue, platform = process.platform, existsSync = fs.existsSync) {
  const pathMod = pathForPlatform(platform)
  const sep = isWindows(platform) ? ';' : ':'
  const exts = isWindows(platform) ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of String(pathValue || '').split(sep)) {
    if (!dir) continue
    for (const ext of exts) {
      const candidate = pathMod.join(dir, name.endsWith(ext) ? name : `${name}${ext}`)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

function resolvePaths({
  isPackaged = false,
  resourcesPath = '',
  repoRoot = '',
  userDataDir = '',
  env = process.env,
  platform = process.platform,
}) {
  const pathMod = pathForPlatform(platform)
  const frontDistDir = env.FRAMESEEK_FRONT_DIST
    || (isPackaged ? pathMod.join(resourcesPath, 'front-dist') : pathMod.join(repoRoot, 'front', 'dist'))

  const backendDir = env.FRAMESEEK_BACKEND_DIR
    || (isPackaged ? pathMod.join(resourcesPath, 'backend') : pathMod.join(repoRoot, 'backend'))

  const dataDir = env.GONGJING_DATA_DIR
    || (isPackaged ? pathMod.join(userDataDir, 'data') : pathMod.join(backendDir, 'data'))

  const configDir = env.GONGJING_CONFIG_DIR
    || (isPackaged ? pathMod.join(userDataDir, 'config') : backendDir)

  const fallbackHome = pathMod.join(os.homedir(), '.frameseek')
  const managedVenvDir = pathMod.join(userDataDir || fallbackHome, 'backend-venv')
  const logsDir = pathMod.join(userDataDir || fallbackHome, 'logs')
  const binDir = isPackaged
    ? pathMod.join(resourcesPath, 'bin')
    : pathMod.join(repoRoot, 'desktop', 'build', 'bin')
  const alcedoName = isWindows(platform) ? 'alcedo.exe' : 'alcedo'
  const alcedoBin = env.ALCEDO_BIN || pathMod.join(binDir, alcedoName)

  return {
    frontDistDir,
    backendDir,
    dataDir,
    configDir,
    managedVenvDir,
    pinyinCompatDir: isPackaged && platform === 'darwin' && !env.FRAMESEEK_BACKEND_DIR
      ? pathMod.join(resourcesPath, 'pinyin-compat')
      : null,
    optionalRuntimeDir: pathMod.join(userDataDir || fallbackHome, 'optional-python'),
    bundledPython: isPackaged && isWindows(platform)
      ? pathMod.join(resourcesPath, 'python', 'python.exe')
      : null,
    logsDir,
    binDir,
    alcedoBin,
  }
}

function resolvePythonCandidate({
  paths,
  savedConfig = {},
  env = process.env,
  platform = process.platform,
  existsSync = fs.existsSync,
}) {
  const pathMod = pathForPlatform(platform)
  const managed = venvPythonPath(paths.managedVenvDir, platform)
  for (const candidate of [env.FRAMESEEK_PYTHON, savedConfig.pythonPath]) {
    if (!candidate) continue
    // A failed v0.2.0 sync left python.exe behind. Never treat that path as a custom override.
    if (paths.bundledPython && pathMod.relative(managed, candidate) === '') continue
    if (existsSync(candidate)) return { python: candidate, needsBootstrap: false }
  }

  if (paths.bundledPython) {
    if (!existsSync(paths.bundledPython)) {
      throw new Error('安装包中的 Python 运行环境缺失，请重新安装帧寻。')
    }
    return { python: paths.bundledPython, needsBootstrap: false }
  }

  const local = venvPythonPath(pathMod.join(paths.backendDir, '.venv'), platform)
  if (existsSync(local)) return { python: local, needsBootstrap: false }
  const needsBootstrap = !existsSync(managed)
  // Only an existing app-managed environment can predate the new dependency.
  if (!needsBootstrap && paths.pinyinCompatDir && existsSync(pathMod.join(paths.pinyinCompatDir, 'pypinyin', '__init__.py'))) {
    return { python: managed, needsBootstrap, pinyinFallback: paths.pinyinCompatDir }
  }
  return { python: managed, needsBootstrap }
}

function backendPythonArgs({ paths, python, pinyinFallback, port }) {
  const flags = python === paths.bundledPython ? ['-I', '-B', '-X', 'utf8', '-u'] : []
  // Append after site-packages so an existing installation wins. This path is private
  // to the child, and -B prevents bytecode writes into the signed application bundle.
  const entry = pinyinFallback
    ? ['-B', '-c', 'import runpy, sys; sys.path.append(sys.argv.pop(1)); runpy.run_module("uvicorn", run_name="__main__", alter_sys=True)', pinyinFallback]
    : ['-m', 'uvicorn']
  return [...flags, ...entry, 'cloud_app:app', '--app-dir', paths.backendDir, '--host', '127.0.0.1', '--port', String(port)]
}

function buildBackendEnv({
  paths,
  port,
  python,
  baseEnv = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
}) {
  const pathMod = pathForPlatform(platform)
  const extraDirs = []
  if (paths.binDir) extraDirs.push(paths.binDir)
  else if (paths.alcedoBin) extraDirs.push(pathMod.dirname(paths.alcedoBin))

  const env = {
    ...baseEnv,
    PATH: buildRuntimePath(baseEnv.PATH || '', platform, homeDir, { extraDirs, env: baseEnv }),
    PYTHONUNBUFFERED: '1',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    GONGJING_DATA_DIR: paths.dataDir,
    GONGJING_CONFIG_DIR: paths.configDir,
    FRAMESEEK_FRONT_DIST: paths.frontDistDir,
    FRAMESEEK_DESKTOP: '1',
    FRAMESEEK_PORT: String(port),
  }
  if (python && paths.optionalRuntimeDir) {
    const matches = (candidate) => candidate && pathMod.relative(candidate, python) === ''
    env.FRAMESEEK_PYTHON_SOURCE = matches(paths.bundledPython) ? 'bundled'
      : matches(venvPythonPath(paths.managedVenvDir, platform)) ? 'managed'
      : matches(venvPythonPath(pathMod.join(paths.backendDir, '.venv'), platform)) ? 'project'
      : 'custom'
    env.FRAMESEEK_OPTIONAL_RUNTIME = paths.optionalRuntimeDir
  }
  if (isWindows(platform) && !env.UV_LINK_MODE) {
    env.UV_LINK_MODE = 'copy'
  }
  if (!env.ALCEDO_BIN && paths.alcedoBin && existsSync(paths.alcedoBin)) {
    env.ALCEDO_BIN = paths.alcedoBin
  }
  return env
}

function terminateProcessTree(proc, { platform = process.platform, timeoutMs = 4000, spawnFn = spawn } = {}) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.killed) {
      resolve()
      return
    }
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      resolve()
    }
    if (isWindows(platform) && proc.pid) {
      const killer = spawnFn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      const timer = setTimeout(() => {
        try {
          proc.kill()
        } catch {
          // Process already exited.
        }
        done()
      }, timeoutMs)
      const settle = () => {
        clearTimeout(timer)
        done()
      }
      killer.once('exit', settle)
      killer.once('error', () => {
        try {
          proc.kill()
        } catch {
          // Process already exited.
        }
        settle()
      })
      return
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // Process already exited.
      }
      done()
    }, timeoutMs)
    proc.once('exit', () => {
      clearTimeout(timer)
      done()
    })
    try {
      proc.kill('SIGTERM')
    } catch {
      clearTimeout(timer)
      done()
    }
  })
}

const DEFAULT_DESKTOP_PORT = 41890

function isPortAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.on('error', () => resolve(false))
    server.listen(port, host, () => {
      server.close(() => resolve(true))
    })
  })
}

async function findPreferredPort(preferredPorts = [DEFAULT_DESKTOP_PORT], host = '127.0.0.1') {
  const seen = new Set()
  const candidates = []
  for (const raw of [...preferredPorts, ...Array.from({ length: 10 }, (_, i) => DEFAULT_DESKTOP_PORT + i)]) {
    const port = Number(raw)
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || seen.has(port)) continue
    seen.add(port)
    candidates.push(port)
  }
  for (const port of candidates) {
    if (await isPortAvailable(port, host)) return port
  }
  return findFreePort(host)
}

/**
 * Older desktop builds opened on a random ephemeral port every launch, stranding Study IndexedDB
 * question banks inside `IndexedDB/http_127.0.0.1_<port>.indexeddb.*`. On the first launch after
 * upgrading to a stable port, pick the most recently active legacy port that has `.indexeddb.blob`
 * data so existing imported banks reappear automatically.
 */
function findLegacyIndexedDbPort(userDataDir, { defaultPort = DEFAULT_DESKTOP_PORT } = {}) {
  if (!userDataDir) return null
  const idbDir = path.join(userDataDir, 'IndexedDB')
  if (!fs.existsSync(idbDir)) return null
  if (fs.existsSync(path.join(idbDir, `http_127.0.0.1_${defaultPort}.indexeddb.leveldb`))) {
    return null
  }
  let best = null
  try {
    for (const entry of fs.readdirSync(idbDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const match = /^http_127\.0\.0\.1_(\d+)\.indexeddb\.blob$/.exec(entry.name)
      if (!match) continue
      const port = Number(match[1])
      if (!Number.isInteger(port) || port < 1024 || port > 65535) continue
      const leveldb = path.join(idbDir, `http_127.0.0.1_${port}.indexeddb.leveldb`)
      if (!fs.existsSync(leveldb)) continue
      const mtime = Math.max(
        fs.statSync(path.join(idbDir, entry.name)).mtimeMs,
        fs.statSync(leveldb).mtimeMs,
      )
      if (!best || mtime > best.mtime) best = { port, mtime }
    }
  } catch {
    return null
  }
  return best ? best.port : null
}

function findFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, host, () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((err) => {
        if (err) reject(err)
        else resolve(port)
      })
    })
  })
}

function probeHealth(url, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolve({ ok: false, status: res.statusCode })
          return
        }
        try {
          const data = JSON.parse(body)
          resolve({ ok: Boolean(data && data.ok), data })
        } catch {
          resolve({ ok: false, status: res.statusCode })
        }
      })
    })
    req.on('error', () => resolve({ ok: false }))
    req.on('timeout', () => {
      req.destroy()
      resolve({ ok: false })
    })
  })
}

async function waitForBackendHealth(url, { timeoutMs = 45000, intervalMs = 250, isExited = () => false } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isExited()) {
      throw new Error('后端进程在就绪前意外退出，请查看日志排查依赖或环境问题。')
    }
    const result = await probeHealth(url, Math.min(2000, Math.max(500, deadline - Date.now())))
    if (result.ok) return result.data
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`等待本地后端就绪超时（${Math.round(timeoutMs / 1000)}s）。`)
}

module.exports = {
  DEFAULT_DESKTOP_PORT,
  backendPythonArgs,
  buildBackendEnv,
  buildRuntimePath,
  findExecutable,
  findFreePort,
  findLegacyIndexedDbPort,
  findPreferredPort,
  probeHealth,
  resolvePaths,
  resolvePythonCandidate,
  terminateProcessTree,
  venvPythonPath,
  waitForBackendHealth,
}
