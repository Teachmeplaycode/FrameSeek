import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readdirSync, realpathSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Prepare the fixture in the native-import check before Electron starts. A cold Python
// process must not block the event loop between the health request and the upload.
export async function prepareDesktopOcrPdf({ python, env, cwd }) {
  const file = join(cwd, 'ocr-fixture.pdf')
  await promisify(execFile)(python, ['-I', '-B', '-c', [
    'import sys, sqlite3, ssl, yaml, uvicorn, cv2, numpy, fitz, PIL.Image, pymupdf',
    'assert sys.version_info[:2] == (3, 12), sys.version',
    'doc = pymupdf.open()',
    'page = doc.new_page(width=360, height=180)',
    'page.insert_textbox((12, 12, 340, 165), "FrameSeek synthetic PDF text layer. " * 4)',
    'doc.save(sys.argv[1])',
  ].join('\n'), file], { env, cwd, timeout: 60000 })
  // Native bindings can emit deprecation notices to stdout.
  const pdf = await readFile(file)
  await unlink(file)
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
  return pdf
}

// Only run against the disposable profile created by the installer smoke test.
export async function checkDesktopOcr({ url, pdf, profile }) {
  const base = url + '/api/study/recall/api'
  const request = async (path, options) => {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(15000), headers: { connection: 'close' }, ...options })
    assert.equal(response.status, 200, path)
    return response.json()
  }
  const health = await request('/health')
  assert.equal(health.ok, true)
  const temp = join(profile, 'data', 'recall', '.runtime', 'ocr-tmp')
  assert.equal(realpathSync.native(health.runtimeRoot), realpathSync.native(temp))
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
