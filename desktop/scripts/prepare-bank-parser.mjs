import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const study = fileURLToPath(new URL('../../front/study/', import.meta.url))
const bin = fileURLToPath(new URL('../build/bin/', import.meta.url))
const requireStudy = createRequire(join(study, 'package.json'))

export async function prepareBankParser(directory = bin) {
  // Use the study app's Vite without loading its browser plugins, .env or public assets.
  const { build } = await import(pathToFileURL(requireStudy.resolve('vite')).href)
  const { output } = await build({
    root: study,
    configFile: false,
    envDir: false,
    publicDir: false,
    logLevel: 'warn',
    ssr: { noExternal: true },
    build: {
      ssr: join(study, 'scripts/bank-parser.mjs'),
      target: 'es2022',
      write: false,
    },
  })
  // Only ship one file. In particular, do not leave KaTeX for the installed app to resolve.
  const [entry] = output
  if (output.length !== 1 || entry.type !== 'chunk' || !entry.isEntry ||
      entry.dynamicImports.length || !entry.imports.every(isBuiltin)) {
    throw new Error('Expected one bank-parser ESM bundle with only built-in Node imports')
  }
  // build/bin also holds alcedo. Never let the bundler empty the directory.
  await mkdir(directory, { recursive: true })
  const destination = join(directory, 'bank-parser.mjs')
  const license = await readFile(requireStudy.resolve('katex/LICENSE'), 'utf8')
  await writeFile(destination, `/*! KaTeX\n${license}\n*/\n${entry.code}`)
  return destination
}

if (import.meta.main) console.log('Prepared bank parser:', await prepareBankParser())
