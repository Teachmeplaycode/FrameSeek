import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const build = fileURLToPath(new URL('../build/', import.meta.url))
const backend = fileURLToPath(new URL('../../backend/', import.meta.url))
const target = 'cpython-3.12.14-windows-x86_64-none'
const output = join(build, 'windows-python')

function uv(...args) {
  execFileSync('uv', args, { stdio: 'inherit' })
}

// Use a relocatable standalone interpreter, never the builder's virtualenv or user packages.
export default function prepareWindowsPython({ electronPlatformName }) {
  if (electronPlatformName !== 'win32') return
  mkdirSync(build, { recursive: true })
  const tmp = mkdtempSync(join(build, 'runtime-'))
  try {
    const python = join(tmp, target)
    const requirements = join(tmp, 'requirements.txt')
    const packages = join(python, 'Lib', 'site-packages')
    uv('python', 'install', '--no-bin', '--no-registry', '--install-dir', tmp, target)
    // Exclude uv's host-specific symlink and installer tools with absolute launcher paths.
    for (const name of ['python', 'Scripts', 'Lib/site-packages']) {
      rmSync(join(python, name), { recursive: true, force: true })
    }
    uv('export', '--project', backend, '--frozen', '--no-dev', '--extra', 'study',
      '--no-emit-project', '--quiet', '--output-file', requirements)
    uv('pip', 'install', '--target', packages, '--python-version', '3.12',
      '--python-platform', 'x86_64-pc-windows-msvc', '--only-binary', ':all:',
      '--require-hashes', '--link-mode', 'copy', '-r', requirements)
    // PyMuPDF imports MSVCP140.dll by its original name. The locked NumPy wheel
    // ships this same VC++ runtime under a hash-suffixed name for its own imports.
    const libs = join(packages, 'numpy.libs')
    const runtime = readdirSync(libs).find(name => /^msvcp140-[a-f0-9]+\.dll$/i.test(name))
    if (!runtime) throw new Error('Missing app-local MSVCP140 runtime for PyMuPDF')
    copyFileSync(join(libs, runtime), join(python, 'msvcp140.dll'))
    // Entry-point wrappers contain absolute build-machine paths. FrameSeek uses python -m.
    for (const name of ['Scripts', 'bin']) {
      rmSync(join(packages, name), { recursive: true, force: true })
    }
    for (const name of ['python.exe', 'python312.dll', 'Lib/site-packages/uvicorn/__main__.py']) {
      if (!existsSync(join(python, name))) throw new Error(`Incomplete Python runtime: ${name}`)
    }
    rmSync(output, { recursive: true, force: true })
    renameSync(python, output)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
