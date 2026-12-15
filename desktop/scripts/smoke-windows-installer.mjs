// Run only on a disposable Windows runner: a silent NSIS install registers the application.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import runtime from '../src/runtime.js'
import { checkDesktopOcr } from './check-desktop-ocr.mjs'
import { checkPackagedNotes } from './check-packaged-notes.mjs'

assert.equal(process.platform, 'win32')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
const root = mkdtempSync(join(tmpdir(), 'FrameSeek-'))
const desktop = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'))
const installer = join(desktop, 'dist', `FrameSeek-${pkg.version}-win-x64.exe`)
const install = join(root, '帧寻 App')
// NSIS requires the final /D argument to be unquoted, even with spaces.
execFileSync(installer, ['/S', `/D=${install}`], { windowsVerbatimArguments: true, timeout: 120000 })
const resources = join(install, 'resources')
const python = join(resources, 'python', 'python.exe')
assert.ok(existsSync(join(resources, 'python', 'msvcp140.dll')))
// The hosted runner's build and TEMP paths may point to D:. Exercise the C: profile.
const profile = mkdtempSync(join(process.env.LOCALAPPDATA, '帧寻 旧版用户-'))
assert.equal(profile.slice(0, 2).toUpperCase(), 'C:')
const stale = join(profile, 'backend-venv', 'Scripts', 'python.exe')
const marker = join(profile, 'data', 'existing.txt')
for (const file of [stale, marker]) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, 'preserve')
}
writeFileSync(join(profile, 'desktop-config.json'), JSON.stringify({ pythonPath: stale }))
const port = await runtime.findFreePort()
const env = {
  ...process.env, FRAMESEEK_PORT: String(port), UV_OFFLINE: '1', UV_PYTHON: '3.15',
  PYTHONHOME: dirname(stale), PYTHONPATH: dirname(stale),
  PATH: join(process.env.SystemRoot, 'System32'),
}
execFileSync(python, ['-I', '-B', '-c',
  'import sys, sqlite3, ssl, yaml, uvicorn, cv2, numpy, fitz, PIL.Image; print(sys.version); assert sys.version_info[:2] == (3, 12)'],
{ env, cwd: root, stdio: 'inherit' })
console.log('NSIS install and bundled native imports OK')
const app = spawn(join(install, pkg.productName + '.exe'), [`--user-data-dir=${profile}`], {
  cwd: root, env, stdio: 'inherit',
})
const log = join(profile, 'logs', 'backend.log')
try {
  const url = `http://127.0.0.1:${port}`
  const health = await runtime.waitForBackendHealth(url + '/api/health', {
    timeoutMs: 90000, isExited: () => app.exitCode !== null,
  })
  assert.equal(health.public, false)
  for (const route of ['/', '/study/']) {
    const result = await fetch(url + route)
    assert.equal(result.status, 200)
    assert.deepEqual(Buffer.from(await result.arrayBuffer()),
      readFileSync(join(resources, 'front-dist', route, 'index.html')))
  }
  await checkDesktopOcr({ url, python, profile, env })
  assert.match(readFileSync(log, 'utf8'), /bundled Python 3\.12/)
  assert.equal(readFileSync(marker, 'utf8'), 'preserve')
  assert.equal(readFileSync(stale, 'utf8'), 'preserve')
  console.log('Installed app booted with a broken legacy venv. Health, home, study and saved data OK.')
} catch (error) {
  if (existsSync(log)) console.error(readFileSync(log, 'utf8').slice(-4000))
  throw error
} finally {
  await runtime.terminateProcessTree(app)
}

await checkPackagedNotes({
  executablePath: join(install, pkg.productName + '.exe'),
  root: process.env.LOCALAPPDATA,
  env,
})
