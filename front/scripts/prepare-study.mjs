import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../study/', import.meta.url))
const output = fileURLToPath(new URL('../public/study/', import.meta.url))

function readStamp(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function npm(...args) {
  const cli = process.env.npm_execpath
  const command = cli ? process.execPath : 'npm'
  const npmArgs = cli ? [cli, ...args] : args
  const result = spawnSync(command, npmArgs, {
    cwd: source,
    stdio: 'inherit',
    shell: !cli && process.platform === 'win32',
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status || 1)
}

function hashFiles(hash, relative) {
  const path = join(source, relative)
  if (existsSync(path)) {
    const entries = readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const key = join(relative, entry.name)
      if (entry.isDirectory()) hashFiles(hash, key)
      else if (entry.isFile()) hash.update(key).update(readFileSync(join(source, key)))
    }
  }
}

const lock = createHash('sha256')
  .update(process.version).update(process.platform).update(process.arch)
  .update(readFileSync(join(source, 'package-lock.json'))).digest('hex')
const installStamp = join(source, 'node_modules', '.frameseek-study-install')
if (readStamp(installStamp) !== lock) {
  npm('ci', '--no-audit', '--no-fund')
  writeFileSync(installStamp, lock)
}
if (process.argv.includes('--install-only')) {
  process.exit(0)
}

const sourceHash = createHash('sha256').update(lock)
for (const shared of ['../scripts/asset-urls.ts', '../scripts/steady.ts', '../scripts/steady/boot.js', '../scripts/steady/preload.js', '../src/lib/math.js', '../src/styles/fonts-pixel.css', '../src/assets/fonts/display/frameseek-sans-sc.woff2']) {
  sourceHash.update(readFileSync(join(source, shared)))
}
for (const file of ['index.html', 'package.json', 'tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json', 'vite.config.ts']) {
  sourceHash.update(file).update(readFileSync(join(source, file)))
}
hashFiles(sourceHash, 'src')
hashFiles(sourceHash, 'public')
const buildStamp = join(source, 'node_modules', '.frameseek-study-build')
const revision = sourceHash.digest('hex')
if (readStamp(buildStamp) !== revision || !existsSync(join(output, 'index.html'))
    || !existsSync(join(output, '.vite/manifest.json'))) {
  npm('run', 'build')
  writeFileSync(buildStamp, revision)
}
