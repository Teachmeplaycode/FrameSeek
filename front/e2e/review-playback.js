import { readFileSync } from 'node:fs'
import { expect } from '@playwright/test'

// The shared MP4 ends at 00:40. A minute of unsigned 8-bit PCM silence lets
// Chromium seek through the real media pipeline without a codec dependency.
function silentWave() {
  const samples = 8000 * 60
  const wav = Buffer.alloc(44 + samples, 128)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + samples, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20) // PCM
  wav.writeUInt16LE(1, 22) // mono
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(8000, 28)
  wav.writeUInt16LE(1, 32)
  wav.writeUInt16LE(8, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples, 40)
  return wav
}

export async function verifyReviewPlayback(page, openClip) {
  const wave = silentWave()
  let mode = 'playable'
  const pattern = /\/api\/link-jobs\/job1(?:\/(?:source|media|frames\/1\.jpg))?$/
  const serve = route => {
    const req = route.request()
    if (req.method() !== 'GET') return route.fallback()
    const path = new URL(req.url()).pathname
    if (path.endsWith('/job1')) return route.fulfill({ json: {
      job_id: 'job1', video: { title: 'LRU 页面置换', duration: 60 },
      slots: mode === 'missing' ? [] : [
        { index: 0, status: 'ok', time: 3 }, { index: 1, status: 'ok', time: 48 },
      ],
    } })
    if (path.endsWith('/source')) return route.fulfill({ json: { state: mode === 'missing' ? 'none' : 'original' } })
    if (path.endsWith('/frames/1.jpg')) return route.fulfill({
      contentType: 'image/jpeg', body: readFileSync(new URL('./fixtures/frame.jpg', import.meta.url)),
    })
    if (mode !== 'playable') return route.fulfill({ contentType: 'audio/wav', body: 'truncated' })
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers().range || '')
    const first = Number(range?.[1] || 0)
    const last = Math.min(Number(range?.[2] || wave.length - 1), wave.length - 1)
    return route.fulfill({
      status: range ? 206 : 200, contentType: 'audio/wav', body: wave.subarray(first, last + 1),
      headers: { 'accept-ranges': 'bytes', ...(range ? { 'content-range': `bytes ${first}-${last}/${wave.length}` } : {}) },
    })
  }
  await page.route(pattern, serve)
  const dialog = page.getByRole('dialog', { name: '回看视频片段' })
  const video = dialog.locator('video')
  const close = async name => {
    await dialog.getByRole('button', { name, exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(openClip).toBeVisible()
  }
  try {
    await openClip.click()
    await expect(dialog.getByRole('complementary', { name: /从 00:50 播放/ })).toBeVisible()
    await expect(video).toBeVisible()
    // A seek alone (or a synthetic playing event) cannot create a played interval.
    await expect.poll(() => video.evaluate(el => {
      const { played } = el
      return !el.paused && !el.seeking && !el.error && el.readyState >= 2 && played.length > 0
        && Math.abs(played.start(0) - 49) < 0.1 && played.end(0) > 50
    })).toBe(true)
    await close('关闭原片')

    mode = 'broken'
    await openClip.click()
    await dialog.getByRole('button', { name: '改看 00:50 的缓存画面' }).click()
    const image = dialog.getByRole('img', { name: '缓存画面 00:48' })
    await expect(image).toBeVisible()
    await expect.poll(() => image.evaluate(el => el.naturalWidth)).toBeGreaterThan(0)
    await expect(video).toHaveCount(0)
    await close('关闭')

    mode = 'missing'
    await openClip.click()
    await expect(dialog.getByRole('alert')).toContainText('暂时无法访问')
    await expect(dialog.locator('video, img')).toHaveCount(0)
    await close('关闭')
  } finally {
    await page.unroute(pattern, serve)
  }
}
