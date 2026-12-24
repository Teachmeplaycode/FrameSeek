// Run once in the web image, after Vite has copied both applications into dist.
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

function compress(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) compress(path)
    if (!entry.isFile() || !/\.(?:m?js|css|html|svg|json|wasm|ttf|otf|txt|xml|webmanifest)$/i.test(path)) continue
    const input = readFileSync(path)
    for (const [suffix, encode] of [
      ['br', () => brotliCompressSync(input, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } })],
      ['gz', () => gzipSync(input, { level: 9 })],
    ]) {
      const output = encode()
      const target = path + '.' + suffix
      rmSync(target, { force: true })
      if (output.length < input.length) writeFileSync(target, output)
    }
  }
}
compress('dist')
