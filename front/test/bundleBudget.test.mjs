import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_BUDGETS, evaluateBundleBudget, evaluateStudyBudget } from '../scripts/check-bundle-budget.mjs'

function makeDist(tmpDir, { jsBytes = 10_000, cssBytes = 10_000, fontBytes = 40_000 } = {}) {
  const dist = path.join(tmpDir, 'dist')
  const assets = path.join(dist, 'assets')
  fs.mkdirSync(assets, { recursive: true })
  fs.writeFileSync(
    path.join(dist, 'index.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="/ZhenXun/assets/index-abc.css"></head>'
    + '<body><script type="module" src="/ZhenXun/assets/index-abc.js"></script></body></html>',
  )
  // High-entropy-ish deterministic bytes won't collapse to zero under gzip if needed, here we test both raw & gzip.
  fs.writeFileSync(path.join(assets, 'index-abc.js'), Buffer.alloc(jsBytes, 0x61))
  fs.writeFileSync(path.join(assets, 'index-abc.css'), Buffer.alloc(cssBytes, 0x62))
  fs.writeFileSync(path.join(assets, 'font-slice.woff2'), Buffer.alloc(fontBytes, 0x63))
  return dist
}

test('study entry includes transitive JS and CSS once, excludes lazy views and rejects missing assets', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'study-budget-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const dir = makeDist(tmp)
  fs.mkdirSync(path.join(dir, '.vite'))
  const manifest = {
    'index.html': { isEntry: true, file: 'assets/index-abc.js', css: ['assets/index-abc.css'],
      imports: ['app', 'shared'], dynamicImports: ['editor'] },
    app: { file: 'assets/app.js', imports: ['shared', 'nested'], css: ['assets/index-abc.css'] },
    shared: { file: 'assets/shared.js', imports: ['app'] },
    nested: { file: 'assets/nested.js', css: ['assets/nested.css'] },
    editor: { file: 'assets/editor.js' },
  }
  const write = () => fs.writeFileSync(path.join(dir, '.vite/manifest.json'), JSON.stringify(manifest))
  for (const name of ['app.js', 'shared.js', 'nested.js', 'nested.css']) {
    fs.writeFileSync(path.join(dir, 'assets', name), Buffer.alloc(100))
  }
  write()
  const report = evaluateStudyBudget(dir)
  assert.equal(report.ok, true)
  assert.equal(report.metrics.entryJsRaw, 10300)
  assert.equal(report.metrics.entryCssRaw, 10100)
  fs.writeFileSync(path.join(dir, 'assets/shared.js'), Buffer.alloc(900_000))
  assert.equal(evaluateStudyBudget(dir).ok, false)
  fs.unlinkSync(path.join(dir, 'assets/nested.js'))
  assert.throws(() => evaluateStudyBudget(dir), /nested.js/)
  delete manifest.nested
  write()
  assert.throws(() => evaluateStudyBudget(dir), /nested/)
})

test('evaluateBundleBudget passes when entry JS, entry CSS, and WOFF2 slices stay within limits', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-ok-'))
  try {
    const dist = makeDist(tmp, { jsBytes: 120_000, cssBytes: 150_000, fontBytes: 60_000 })
    const result = evaluateBundleBudget(dist, DEFAULT_BUDGETS)
    assert.equal(result.ok, true)
    assert.equal(result.metrics.maxFontName, 'font-slice.woff2')
    assert.equal(result.metrics.maxFontWoff2, 60_000)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('evaluateBundleBudget fails when monolithic font or oversized CSS exceeds thresholds', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-fail-'))
  try {
    const dist = makeDist(tmp, { jsBytes: 100_000, cssBytes: 310_000, fontBytes: 615_000 })
    const result = evaluateBundleBudget(dist, DEFAULT_BUDGETS)
    assert.equal(result.ok, false)
    const failed = result.checks.filter((c) => !c.ok).map((c) => c.key)
    assert.ok(failed.includes('entryCssRaw'))
    assert.ok(failed.includes('maxFontWoff2'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
