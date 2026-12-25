import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import prepareWindowsPython from './prepare-windows-python.mjs'

// pypinyin opens its JSON dictionaries by file path, so a wheel on sys.path won't work.
export function pinyinWheel(lock) {
  const pkg = lock.split(/^\[\[package\]\]/m).find(block => /^name = "pypinyin"\s*$/m.test(block))
  const match = pkg?.match(/url = "(https:\/\/files\.pythonhosted\.org\/packages\/[a-f0-9/]+\/pypinyin-([\d.]+)-[\w.]+-none-any\.whl)", hash = "sha256:([a-f0-9]{64})"/)
  if (!match) throw new Error('Missing locked pypinyin universal wheel in backend/uv.lock')
  return { url: match[1], version: match[2], sha256: match[3] }
}

export function verifyWheel(bytes, wheel) {
  if (createHash('sha256').update(bytes).digest('hex') !== wheel.sha256) {
    throw new Error('pypinyin wheel SHA-256 mismatch')
  }
}

async function wheelBytes(wheel) {
  if (process.env.FRAMESEEK_PYPINYIN_WHEEL) return readFile(process.env.FRAMESEEK_PYPINYIN_WHEEL)
  if (/^(1|true|yes|on)$/i.test(process.env.UV_OFFLINE || '')) {
    throw new Error('Set FRAMESEEK_PYPINYIN_WHEEL for an offline macOS build')
  }
  const response = await fetch(wheel.url, { redirect: 'error', signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error('Could not fetch locked pypinyin wheel: HTTP ' + response.status)
  return Buffer.from(await response.arrayBuffer())
}

export async function unpackPinyin(directory, wheel, bytes) {
  verifyWheel(bytes, wheel)
  await mkdir(directory, { recursive: true })
  const stage = await mkdtemp(join(directory, 'pinyin-stage-'))
  try {
    const zip = join(stage, 'wheel.zip')
    const ready = join(stage, 'unpacked')
    await writeFile(zip, bytes)
    execFileSync('/usr/bin/unzip', ['-q', zip, '-d', ready])
    const license = join(ready, 'pypinyin-' + wheel.version + '.dist-info', 'licenses', 'LICENSE.txt')
    const notice = await readFile(license, 'utf8')
    if (!notice.includes('Copyright') || !notice.includes('THE SOFTWARE IS PROVIDED')) {
      throw new Error('Missing pypinyin MIT notice')
    }
    for (const name of ['__init__.py', 'phrases_dict.json', 'pinyin_dict.json']) {
      if (!(await readFile(join(ready, 'pypinyin', name))).length) throw new Error('Missing pypinyin file: ' + name)
    }
    const target = join(directory, 'pinyin-compat')
    await rm(target, { recursive: true, force: true })
    await rename(ready, target)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export default async function preparePython(context) {
  if (context.electronPlatformName !== 'darwin') return prepareWindowsPython(context)
  const lock = await readFile(new URL('../../backend/uv.lock', import.meta.url), 'utf8')
  const wheel = pinyinWheel(lock)
  await unpackPinyin(fileURLToPath(new URL('../build/bin/', import.meta.url)), wheel, await wheelBytes(wheel))
}
