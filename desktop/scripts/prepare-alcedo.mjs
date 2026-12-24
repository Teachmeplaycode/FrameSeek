import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = path.resolve(__dirname, '..')
const BIN_DIR = path.join(DESKTOP_ROOT, 'build', 'bin')
const VERSION = process.env.ALCEDO_VERSION || '0.5.0'
const FORCE = process.argv.includes('--force')

function targetSpec() {
  const plat = process.env.ALCEDO_PLATFORM || process.platform
  const arch = process.env.ALCEDO_ARCH || process.arch
  if (plat === 'darwin' && arch === 'arm64') return { tag: 'darwin-arm64', exe: 'alcedo' }
  if (plat === 'darwin' && arch === 'x64') return { tag: 'darwin-x64', exe: 'alcedo' }
  if (plat === 'win32' && arch === 'x64') return { tag: 'windows-x64', exe: 'alcedo.exe' }
  if (plat === 'linux' && arch === 'x64') return { tag: 'linux-x64', exe: 'alcedo' }
  if (plat === 'linux' && arch === 'arm64') return { tag: 'linux-arm64', exe: 'alcedo' }
  throw new Error(`Unsupported platform for bundled alcedo: ${plat}-${arch}`)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchWithRetry(url, { attempts = 4, timeoutMs = 30_000 } = {}) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (resp.ok) {
        return resp
      }
      const err = new Error(`Failed to fetch ${url}: HTTP ${resp.status}`)
      if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
        throw err
      }
      lastError = err
    } catch (err) {
      lastError = err
      if (attempt === attempts || (err?.message?.includes('HTTP 4') && !err.message.includes('HTTP 408') && !err.message.includes('HTTP 429'))) {
        throw err
      }
    }
    const delayMs = 1000 * 2 ** (attempt - 1)
    console.warn(`Retry ${attempt}/${attempts - 1} for ${url} after ${delayMs}ms: ${lastError.message}`)
    await sleep(delayMs)
  }
  throw lastError
}

function verifyTarballIntegrity(bytes, pkg, meta) {
  const expectedSha256 = (process.env.ALCEDO_SHA256 || '').trim().toLowerCase()
  if (expectedSha256) {
    const actualSha256 = createHash('sha256').update(bytes).digest('hex')
    if (actualSha256 !== expectedSha256) {
      throw new Error(`SHA-256 mismatch for ${pkg}: expected ${expectedSha256}, got ${actualSha256}`)
    }
  }

  const dist = meta?.dist || {}
  if (typeof dist.integrity === 'string' && dist.integrity.includes('-')) {
    const [algo, expectedDigest] = dist.integrity.split('-', 2)
    if (algo === 'sha512' || algo === 'sha256' || algo === 'sha384') {
      const actualDigest = createHash(algo).update(bytes).digest('base64')
      if (actualDigest !== expectedDigest) {
        throw new Error(`Registry integrity (${algo}) mismatch for ${pkg}: expected ${expectedDigest}, got ${actualDigest}`)
      }
      return
    }
  }
  if (typeof dist.shasum === 'string' && dist.shasum) {
    const actualSha1 = createHash('sha1').update(bytes).digest('hex')
    if (actualSha1 !== dist.shasum.toLowerCase()) {
      throw new Error(`Registry shasum mismatch for ${pkg}: expected ${dist.shasum}, got ${actualSha1}`)
    }
    return
  }
  if (!expectedSha256) {
    throw new Error(`No integrity metadata found for ${pkg}@${VERSION}`)
  }
}

async function prepareAlcedo() {
  const { tag, exe } = targetSpec()
  const destBin = path.join(BIN_DIR, exe)
  const stampFile = path.join(BIN_DIR, '.alcedo-stamp')
  const stampValue = `${tag}@${VERSION}`

  fs.mkdirSync(BIN_DIR, { recursive: true })
  if (!FORCE && fs.existsSync(destBin) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8').trim() === stampValue) {
    console.log(`Bundled alcedo ready: ${destBin} (${stampValue})`)
    return
  }

  const pkg = `alcedo-cli-${tag}`
  const metaUrl = `https://registry.npmjs.org/${pkg}/${VERSION}`
  const url = `https://registry.npmjs.org/${pkg}/-/${pkg}-${VERSION}.tgz`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frameseek-alcedo-'))
  try {
    console.log(`Downloading ${pkg}@${VERSION} from npm registry...`)
    const metaResp = await fetchWithRetry(metaUrl)
    const meta = await metaResp.json()
    const tarballUrl = meta?.dist?.tarball || url
    const resp = await fetchWithRetry(tarballUrl)
    const archive = path.join(tmpDir, `${pkg}-${VERSION}.tgz`)
    const bytes = Buffer.from(await resp.arrayBuffer())
    verifyTarballIntegrity(bytes, pkg, meta)
    fs.writeFileSync(archive, bytes)

    const extractDir = path.join(tmpDir, 'out')
    fs.mkdirSync(extractDir, { recursive: true })
    execFileSync('tar', ['-xzf', archive, '-C', extractDir], { stdio: 'inherit' })

    const extractedBin = path.join(extractDir, 'package', 'bin', exe)
    if (!fs.existsSync(extractedBin)) {
      throw new Error(`Extracted archive did not contain ${extractedBin}`)
    }

    // Clear stale binaries from other architectures before copying.
    for (const existing of fs.readdirSync(BIN_DIR)) {
      if (existing === 'alcedo' || existing === 'alcedo.exe') {
        fs.rmSync(path.join(BIN_DIR, existing), { force: true })
      }
    }
    fs.copyFileSync(extractedBin, destBin)
    if (process.platform !== 'win32') {
      fs.chmodSync(destBin, 0o755)
    }
    fs.writeFileSync(stampFile, `${stampValue}\n`, 'utf8')
    console.log(`Prepared bundled alcedo: ${destBin} (${stampValue})`)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

prepareAlcedo().catch((err) => {
  console.error(err)
  process.exit(1)
})
