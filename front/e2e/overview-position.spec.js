import { expect, test } from '@playwright/test'
import { MockApi, video } from './mock-api.js'

function overview(version) {
  const state = {
    id: 'first', job_id: 'job1', version, revision: version, index_version: 'overview' + version,
    phase: version === 1 ? 'preview' : 'verified', waiting: version === 1 ? ['语音转写'] : [],
    enabled: true, max_versions: 12, frames: 128, shards: 4, with_text: 3, supported: 8, claims: 8,
  }
  const sections = Array.from({ length: 40 }, (_, i) => '第 ' + (i + 1) + ' 段资料，按播放顺序整理。')
  if (version > 1) sections.push('片尾语音已补齐。')
  const content = sections.join('\n\n')
  return { id: 2, role: 'assistant', content, status: 'done', events: [
    { type: 'assistant.message.delta', delta: content },
    { type: 'run.completed', elapsed_ms: 200, overview: state },
  ] }
}

for (const width of [1440, 390]) for (const atEnd of [false, true]) {
  const position = atEnd ? '末尾' : '中段'
  test('导入长片先看到版本和等待状态，阅读' + position + '时自动核验不抢位置 · ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 })
    await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
    const api = new MockApi(page)
    await api.install()
    const v = video({ duration: 31620 })
    await page.route('**/api/link-jobs', route => route.fulfill({ json: api.snapshot('job1', { v }) }))
    await page.route('**/api/agent/runs', route => route.fulfill({
      contentType: 'text/event-stream',
      body: overview(1).events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    }))
    let verified = false
    const updates = '**/api/link-jobs/job1/overviews/first*'
    await page.route(updates, route => {
      const since = new URL(route.request().url()).searchParams.get('since')
      return route.fulfill({ json: verified && since === '1' ? { message: overview(2) } : { unchanged: true } })
    })

    const shot = async name => {
      if (process.env.OVERVIEW_POSITION_SHOTS) {
        await page.screenshot({ path: process.env.OVERVIEW_POSITION_SHOTS + '/' + width + '-' + position + '-' + name + '.png' })
      }
    }
    await page.goto('/')
    await page.locator('#import-question').fill(v.canonical_url)
    const firstPoll = page.waitForResponse(updates)
    await page.locator('.import-control__submit').click()
    const card = page.getByRole('region', { name: '自动概览版本' })
    await expect(card).toContainText('首版预览')
    await firstPoll
    await shot('preview')
    await expect(card.getByText('第 1 版 · 首版预览')).toBeInViewport({ ratio: 0.95, timeout: 3000 })
    await expect(card.getByText(/等待语音转写/)).toBeInViewport({ ratio: 0.95 })
    await expect(page.locator('.composer__input')).toBeInViewport()

    // Scroll the natural reading surface. An automatic revision must not pull it back to either end.
    await page.mouse.move(width * 0.6, 370)
    await page.mouse.wheel(0, atEnd ? 5000 : 760)
    if (!atEnd) await expect(page.getByRole('button', { name: '回到底部' })).toBeVisible()
    await expect(card).not.toBeInViewport()
    const lines = page.getByText(/^第 \d+ 段资料/)
    const index = await lines.evaluateAll(nodes => nodes.findIndex(n => {
      const top = n.getBoundingClientRect().top
      return top > 200 && top < 450
    }))
    expect(index).toBeGreaterThan(0)
    const reading = lines.nth(index)
    await shot('reading')
    verified = true
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(card).toContainText('摘录核验完成')
    await expect(page.getByText('片尾语音已补齐。')).toHaveCount(1)
    await expect(reading).toBeInViewport({ ratio: 0.95, timeout: 2000 })
    if (atEnd) await expect(page.getByText('片尾语音已补齐。')).toBeInViewport()
    await expect(card).not.toBeInViewport()
    await shot('updated')
  })
}
