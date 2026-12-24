import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../src/', import.meta.url))
const sheets = readdirSync(root, { recursive: true }).filter((file) => file.endsWith('.css'))

// Parts of the page bring their styles whenever they arrive. `@import` would put a second copy of a shared sheet into
// such a part, and a copy that arrives last overrules every page that was there before (the terminal of the study
// page once slid over its import button that way). Shared sheets are imported from the scripts that use them.
test('no stylesheet carries a copy of another one, fonts aside', () => {
  assert.ok(sheets.length > 30)
  const copies = sheets.flatMap((file) => [...readFileSync(join(root, file), 'utf8').matchAll(/^\s*@import\s+['"]([^'"]+)['"]/gm)]
    .filter(([, target]) => !/^\.\/fonts-[\w-]+\.css$/.test(target)).map(([, target]) => `${file} → ${target}`))
  assert.deepEqual(copies, [])
})
