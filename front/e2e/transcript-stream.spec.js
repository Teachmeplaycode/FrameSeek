import { expect, test } from '@playwright/test'
import { MockApi, openBench, video } from './mock-api.js'

const identity = { job_id: 'job1', run_id: 'attempt1', source: 'speech' }
const empty = { ...identity, version: 1, revision: 0, read: [], transcribed: [], indexed: [], silence: [], failed: [] }
const base = { type: 'transcript', status: 'running', count: 0, message: '正在读取音轨并识别语音' }
const update = (revision, start, text) => ({
  ...base, count: revision,
  coverage: { ...identity, version: 1, delta: true, revision, transcribed: [[start, start + 10]], indexed: [[start, start + 10]] },
  patch: { ...identity, revision, start, end: start + 10, segments: [{ start: start + 3, end: start + 5, text }] },
})

for (const [mode, width] of [['desktop', 1440], ['web', 390]]) {
  test(`${mode}: read, seek and replace out-of-order speech during an open import`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await page.addInitScript((desktop) => {
      localStorage.setItem('zhenxun.guide.v1', '1')
      if (desktop) window.frameSeekDesktop = { platform: 'darwin' }
      const original = window.fetch.bind(window)
      window.fetch = (input, options) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href)
        if (url.pathname === '/api/link-jobs/job1/events') {
          return Promise.resolve(new Response(new ReadableStream({
            start(controller) {
              let seq = Number(url.searchParams.get('since'))
              window.speechFeed = (rows, done) => {
                controller.enqueue(new TextEncoder().encode(rows.map(row =>
                  `data: ${JSON.stringify({ ...row, seq: seq++ })}\n\n`).join('')))
                if (done) controller.close()
              }
            },
          }), { headers: { 'Content-Type': 'text/event-stream' } }))
        }
        return original(input, options)
      }
    }, mode === 'desktop')
    const mock = new MockApi(page)
    mock.frames = 4
    mock.source = { state: 'original', label: '本地原文件' }
    await mock.install()
    await page.route('**/api/link-jobs', route => {
      const v = video({ title: '区间转写测试', duration: 40 })
      mock.addSession('job1', { title: v.title })
      return route.fulfill({ json: mock.snapshot('job1', { v }) })
    })
    let snapshots = 0
    let review = null
    const final = { ...base, count: 3, status: 'done', message: '已转写 3 句',
      coverage: { ...empty, revision: 3, read: [[0, 30]], transcribed: [[0, 30]], indexed: [[0, 30]] } }
    const rows = [update(1, 20, '第三段已就绪'), update(2, 0, '第一段已就绪'), update(3, 10, '补齐第二段')]
    await page.route('**/api/link-jobs/job1/transcript', route => {
      snapshots += 1
      const segments = [rows[1], rows[2], rows[0]].flatMap(ev => ev.patch.segments)
      if (review) segments[1] = { ...segments[1], text: '补齐第二段并校正' }
      return route.fulfill({ json: { ...final, entity_review: review, segments } })
    })
    await page.goto('/')
    await page.locator('#import-question').fill('https://www.bilibili.com/video/BV1TEST00001')
    await page.locator('.import-control__submit').click()
    await expect.poll(() => page.evaluate(() => Boolean(window.speechFeed))).toBe(true)
    const send = (events, done = false) => page.evaluate(args => window.speechFeed(...args), [events, done])
    await send([
      ...mock.jobEvents().filter(ev => ev.type === 'frame' || ev.type === 'done'),
      { ...base, coverage: empty }, { ...base, coverage: { ...empty, read: [[0, 30]], delta: true } }, rows[0],
    ])
    await openBench(page, '转写')
    const panel = page.getByRole('tabpanel', { name: '转写' })
    await expect(panel.locator('.tx__text')).toHaveText(['第三段已就绪'])
    await send([rows[1], { ...rows[0], coverage: { ...rows[0].coverage, run_id: 'old' } }])
    await expect(panel.locator('.tx__text')).toHaveText(['第一段已就绪', '第三段已就绪'])
    await expect(panel).toContainText('可检索 00:20 · 2 个区间')
    await panel.getByText('可检索', { exact: false }).click()
    const ranges = panel.getByRole('list', { name: '可检索语音区间' })
    await expect(ranges.getByRole('button')).toHaveText(['00:00–00:10', '00:20–00:30'])
    expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
    if (process.env.ASR_STREAM_SHOTS) await page.screenshot({ path: `${process.env.ASR_STREAM_SHOTS}/stream-${mode}.png` })
    expect(snapshots).toBe(0)
    const timestamp = panel.getByRole('button', { name: '00:03', exact: true })
    await expect(timestamp).toHaveAttribute('title', '在原片里播放这一刻')
    if (mode === 'desktop') {
      await timestamp.click()
      const player = page.getByRole('complementary', { name: /从 00:03 播放/ })
      await expect(player).toBeVisible()
      await expect.poll(() => player.locator('video').evaluate(v => v.currentTime)).toBeGreaterThan(1.5)
      await player.getByRole('button', { name: '关闭原片' }).click()
      await openBench(page, '转写')
    }
    await send([rows[2]])
    await expect(panel.locator('.tx__text')).toHaveText(['第一段已就绪', '补齐第二段', '第三段已就绪'])
    await expect(panel).toContainText('可检索 00:30 · 1 个区间')
    await send([final])
    // The panel and monitor can both refresh once at the end. Late OCR can then update the
    // same completed transcript even though neither ASR status nor the PCM revision changed.
    await expect.poll(() => snapshots).toBeGreaterThan(0)
    expect(snapshots).toBeLessThanOrEqual(2)
    review = { revision: 1, job_id: 'job1', terms: [], items: [] }
    await send([{ ...final, entity_revision: 1 }], true)
    await expect(page.locator('.import-activity__source').first()).toHaveAttribute('data-status', 'done')
    await expect(panel.locator('.tx__text')).toHaveText(['第一段已就绪', '补齐第二段并校正', '第三段已就绪'])
    await page.evaluate(() => {
      const update = (jobId, runId, revision, text) => window.dispatchEvent(new CustomEvent('transcript:edit', {
        detail: { jobId, runId, entity_review: { revision, job_id: jobId, terms: [], items: [] },
          segments: [{ start: 13, end: 15, text }] },
      }))
      update('job1', 'attempt1', 2, '保留用户选择')
      update('job1', 'attempt1', 2, '重复修订')
      update('job1', 'attempt1', 1, '过期修订')
      update('other', 'attempt1', 3, '其他任务')
      update('job1', 'older', 4, '过期任务')
    })
    await expect(panel.locator('.tx__text')).toHaveText(['第一段已就绪', '保留用户选择', '第三段已就绪'])
  })
}
