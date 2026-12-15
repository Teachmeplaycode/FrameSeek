import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Only run against the disposable profile created by the installer smoke test.
export async function checkDesktopOcr({ url, python, profile, env }) {
  const base = url + '/api/study/recall/api'
  const request = async (path, options) => {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(15000), ...options })
    assert.equal(response.status, 200, path)
    return response.json()
  }
  const health = await request('/health')
  assert.equal(health.ok, true)
  const temp = join(profile, 'data', 'recall', '.runtime', 'ocr-tmp')
  assert.equal(realpathSync.native(health.runtimeRoot), realpathSync.native(temp))
  const pdf = execFileSync(python, ['-I', '-B', '-c', [
    'import pymupdf, sys',
    'doc = pymupdf.open()',
    'page = doc.new_page(width=360, height=180)',
    'page.insert_textbox((12, 12, 340, 165), "FrameSeek synthetic PDF text layer. " * 4)',
    'sys.stdout.buffer.write(doc.tobytes())',
  ].join('\n')], { env, timeout: 15000 })
  const form = new FormData()
  form.append('file', new Blob([pdf], { type: 'application/pdf' }), '合成 试卷.pdf')
  const { ocr } = await request('/ocr/import', { method: 'POST', body: form })
  assert.ok(ocr.jobId)
  for (let i = 0; i < 100; i++) {
    const result = await request('/ocr/jobs/' + ocr.jobId)
    assert.notEqual(result.ocr.status, 'failed')
    if (result.ocr.status === 'complete' && readdirSync(temp).length === 0) {
      assert.equal(result.ocr.pages[0].engine, 'pdf_text')
      assert.match(result.text, /FrameSeek synthetic PDF/)
      console.log('Desktop study health, PDF text, user-data path and OCR cleanup OK')
      return
    }
    await delay(100)
  }
  assert.fail('Desktop PDF import or cleanup timed out')
}
