import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import preflight from '../scripts/check-electron.cjs'

const { checkElectron } = preflight
const macEntry = 'Electron.app/Contents/MacOS/Electron'
const framework = 'Electron.app/Contents/Frameworks/Electron Framework.framework/Electron Framework'

function install(t, entry) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frameseek electron-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'node_modules', 'electron')
  function write(file, data = 'binary') {
    const target = path.join(dir, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, data, { mode: 0o755 })
  }
  write('package.json', '{"version":"35.7.5"}')
  write('path.txt', entry)
  write('dist/version', '35.7.5')
  write('dist/' + entry)
  return { root, dir, write }
}

test('macOS catches incomplete extraction even with an executable and version', t => {
  const { dir, write } = install(t, macEntry)
  fs.unlinkSync(path.join(dir, 'path.txt'))
  assert.throws(() => checkElectron(dir, 'darwin'), /path\.txt/)
  write('path.txt', macEntry)
  assert.throws(() => checkElectron(dir, 'darwin'), /Electron Framework/)
  write('dist/' + framework)
  checkElectron(dir, 'darwin')
})

test('Windows and Linux check their own entry, version and nonempty binary', t => {
  for (const [platform, entry] of [['win32', 'electron.exe'], ['linux', 'electron']]) {
    const { dir, write } = install(t, entry)
    checkElectron(dir, platform)
    write('path.txt', 'wrong')
    assert.throws(() => checkElectron(dir, platform), /path\.txt/)
    write('path.txt', entry)
    write('dist/version', '35.7.4')
    assert.throws(() => checkElectron(dir, platform), /dist\/version/)
    write('dist/version', '35.7.5')
    write('dist/' + entry, '')
    assert.throws(() => checkElectron(dir, platform), /electron/)
  }
})

test('custom distribution uses the same fallback path as Electron', t => {
  const { dir, write } = install(t, 'electron')
  fs.unlinkSync(path.join(dir, 'path.txt'))
  const custom = path.join(dir, 'custom')
  assert.throws(() => checkElectron(dir, 'linux', custom), /electron/)
  write('custom/electron')
  checkElectron(dir, 'linux', custom)
})

test('launch after skipped download exits early with a recovery command', t => {
  const { root, dir } = install(t, 'electron')
  fs.unlinkSync(path.join(dir, 'path.txt'))
  const script = path.join(root, 'check-electron.cjs')
  fs.copyFileSync(new URL('../scripts/check-electron.cjs', import.meta.url), script)
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1', ELECTRON_OVERRIDE_DIST_PATH: '' },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /path\.txt/)
  assert.match(result.stderr, /ELECTRON_SKIP_BINARY_DOWNLOAD/)
  assert.match(result.stderr, /Node 22/)
  assert.match(result.stderr, /npm --prefix desktop ci --ignore-scripts=false/)
})
