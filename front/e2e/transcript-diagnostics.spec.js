import { expect, test } from '@playwright/test'
import { MockApi, openBench } from './mock-api.js'

const title = '转写分块验收'
const partial = {
  status: 'failed', message: '部分语音尚未识别', count: 2,
  segments: [{ start: 3, text: '开场' }, { start: 83, text: '最后一段' }],
  diagnostics: {
    job_id: 'job1', requested_engine: 'qwen-cloud', engines: { 'qwen-cloud': 40, 'qwen-local': 40 },
    read: { status: 'success', elapsed_ms: 2350, attempts: 1 },
    counts: { total: 3, success: 2, failed: 1, cached: 1 },
    chunks: [
      { chunk_id: '0-640000', start: 0, end: 40, status: 'success', engine: 'qwen-cloud', cached: true, attempts: 0 },
      { chunk_id: '640000-1280000', start: 40, end: 80, status: 'failed', engine: 'qwen-cloud',
        error: 'auth', http_status: 403, attempts: 1, elapsed_ms: 350 },
      { chunk_id: '1280000-1920000', start: 80, end: 120, status: 'success', engine: 'qwen-local',
        attempts: 3, elapsed_ms: 3150, events: [{ status: 'fallback', error: 'timeout', engine: 'qwen-local' }] },
    ],
  },
}

async function reopen(page, transcript, desktop, source, hosted = false) {
  await page.addInitScript((isDesktop) => {
    localStorage.setItem('zhenxun.guide.v1', '1')
    if (isDesktop) window.frameSeekDesktop = { platform: 'darwin' }
  }, desktop)
  const api = new MockApi(page)
  if (hosted) {
    api.publicDemo = true
    api.member = { name: '验收', plan: 'free', questions: { used: 0, limit: 10 }, imports: { used: 0, limit: 3 } }
  }
  if (source) api.source = source
  api.addSession('job1', { title })
  const { segments, ...snapshot } = transcript
  if (snapshot.diagnostics) {
    const { chunks, ...summary } = snapshot.diagnostics
    snapshot.diagnostics = summary
  }
  api.sessions[0].detail.transcript = snapshot
  await api.install()
  await page.route('**/api/link-jobs/job1/transcript', route => route.fulfill({ json: transcript }))
  await page.goto('/')
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item__open', { hasText: title }).click()
  await openBench(page, '转写')
  return page.getByRole('tabpanel', { name: '转写' })
}

for (const [mode, width] of [['desktop', 1440], ['web', 390]]) {
  test(`${mode}: mixed engines and one missing interval remain readable, retry targets speech only`, async ({ page, browserName }) => {
    await page.setViewportSize({ width, height: 844 })
    const transcript = structuredClone(partial)
    if (mode === 'web') transcript.message = '千问语音转写鉴权失败，请检查 API Key 或模型权限'
    const panel = await reopen(page, transcript, mode === 'desktop', null, mode === 'web')
    await expect(panel.locator('.tx__line')).toHaveCount(2)
    await expect(panel).toContainText('千问云端 00:40，本地千问 00:40')
    await expect(panel).toContainText('鉴权失败 · HTTP 403')
    await expect(panel).toContainText('请求超时 · 改用本地千问')
    await expect(panel).toContainText('尝试 3 次')
    if (mode === 'web') {
      await expect(panel).toContainText('联系站点管理员')
      await expect(page.locator('body')).not.toContainText('请检查 API Key')
    } else {
      await expect(panel).toContainText('检查语音服务的 API Key')
    }
    await expect(panel.getByRole('button', { name: '00:40–01:20' })).toBeVisible()
    await expect(panel.getByRole('button', { name: '01:20–02:00' })).toBeVisible()
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
    if (process.env.ASR_DIAGNOSTIC_SHOTS) {
      await page.screenshot({ path: `${process.env.ASR_DIAGNOSTIC_SHOTS}/${browserName}-${mode}.png` })
    }
    await panel.getByRole('button', { name: '查看全部分块' }).click()
    await expect(panel.locator('.tx-diagnostics__chunks li')).toHaveCount(3)
    const retries = []
    await page.route('**/api/link-jobs/job1/retry*', async (route) => {
      retries.push(new URL(route.request().url()).search)
      if (retries.length === 1) return route.fulfill({ status: 409, json: { detail: '本地上传的视频已删除，请重新上传后再试' } })
      return route.fulfill({ json: { retrying: 0, transcript: true, screentext: false, since: 21 } })
    })
    await page.route('**/api/link-jobs/job1/events?since=21', async (route) => {
      transcript.status = 'done'
      transcript.segments.splice(1, 0, { start: 42, text: '补齐的语句' })
      transcript.count = 3
      const info = transcript.diagnostics
      info.counts = { total: 3, success: 3, failed: 0, cached: 2 }
      info.engines['qwen-cloud'] = 80
      info.chunks[1] = { ...info.chunks[1], status: 'success', error: null, http_status: null }
      const event = { type: 'transcript', status: 'done', count: 3, diagnostics: info }
      return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(event)}\n\n` })
    })
    const retry = panel.getByRole('button', { name: '仅重试语音' })
    await retry.click()
    await expect(panel.getByRole('alert')).toContainText('请重新上传后再试')
    await expect(panel.locator('.tx__line')).toHaveCount(2)
    await retry.click()
    await expect(panel.locator('.tx__line')).toHaveCount(3)
    await expect(panel).toContainText('补齐的语句')
    await expect(panel.locator('.tx-diagnostics summary')).toContainText('千问云端、本地千问')
    await expect(retry).toHaveCount(0)
    expect(retries).toEqual(['?transcript_only=true', '?transcript_only=true'])
  })
}

test('a failed run can still replay both a saved sentence and a missing interval in the original', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 860 })
  const transcript = structuredClone(partial)
  transcript.diagnostics.chunks[0].end = 10
  transcript.diagnostics.chunks[1].start = 10
  const panel = await reopen(page, transcript, true, { state: 'original', label: '本地原文件' })
  for (const [label, start] of [['00:03', 3], ['00:10–01:20', 10]]) {
    const button = panel.getByRole('button', { name: label, exact: true })
    await expect(button).toHaveAttribute('title', '在原片里播放这一刻')
    await button.click()
    const player = page.getByRole('complementary', { name: new RegExp('从 ' + label.slice(0, 5) + ' 播放') })
    await expect(player).toBeVisible()
    await expect.poll(() => player.locator('video').evaluate(v => v.currentTime)).toBeGreaterThan(start - 1.5)
    await player.getByRole('button', { name: '关闭原片' }).click()
    await expect(player).toBeHidden()
  }
})

test('without a playable original a missing interval opens the cached timeline', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 860 })
  const panel = await reopen(page, partial, false)
  const interval = panel.getByRole('button', { name: '00:40–01:20' })
  await expect(interval).toHaveAttribute('title', '查看这一刻的缓存画面（原视频不可用）')
  await interval.click()
  await expect(page.locator('.timeline')).toHaveAttribute('data-open')
  await expect(page.locator('.tl-sheet.is-seeking')).toHaveCount(1)
})

test('with no remaining media, sentence and interval times are still readable without dead links', async ({ page }) => {
  const panel = await reopen(page, partial, false, { state: 'none', label: '无可回看证据' })
  await expect(panel.getByText('00:40–01:20')).toBeVisible()
  await expect(panel.getByText('00:03')).toBeVisible()
  await expect(panel.locator('button.tx__time')).toHaveCount(0)
})

test('legacy transcripts remain accessible with actual engine unknown', async ({ page }) => {
  const panel = await reopen(page, { status: 'done', count: 1, segments: [{ start: 3, text: '旧句子' }] }, false)
  await expect(panel).toContainText('实际引擎未知')
  await expect(panel).toContainText('旧句子')
  await expect(panel.locator('.tx-diagnostics')).toHaveCount(0)
})
