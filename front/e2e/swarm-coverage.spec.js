import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

async function openBoard(page, swarm) {
  const mock = new MockApi(page)
  mock.runs.push([
    { type: 'tool_call.started', call_id: 'swarm_board', tool_name: 'swarm.board', t: 0 },
    { type: 'tool_call.output', call_id: 'swarm_board', data: { swarm }, exit_code: 0, t: 0.3 },
    { type: 'tool_call.completed', call_id: 'swarm_board', result_count: 2, t: 0.4 },
    { type: 'assistant.message.delta', delta: '两处原片说法有差异，需结合上下文复核。' },
    { type: 'run.completed', steps: 1, elapsed_ms: 450, swarm },
  ])
  await mock.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill('https://www.bilibili.com/video/BV1TEST00001')
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.msg--assistant .streaming-text').last()).toHaveText('视频概览已完成。')
  const composer = page.locator('.composer__input')
  await composer.fill('核对这两个时间点之前的情况')
  await composer.press('Enter')
  const coverage = page.getByRole('region', { name: '蜂群任务与材料覆盖' })
  return { mock, coverage }
}

test('swarm board separates task progress and original evidence and restores jump targets', async ({ page, browserName }) => {
  const swarm = {
    task_progress: { completed_shards: 4, active_shards: 4, succeeded_chapters: 2, pending_chapters: 1, failed_chapters: 1 },
    coverage_ranges: [[7, 10], [112, 112]],
    materials: [
      { ref: 'r1', kind: 'auto_asr', start_sec: 7, end_sec: 10 },
      { ref: 'r2', kind: 'raw_frame', start_sec: 112, end_sec: 112 },
    ],
    chapters: [
      { chapter_id: 'chapter-2', start_sec: 30, end_sec: 60, status: 'pending', refs: [] },
      { chapter_id: 'chapter-3', start_sec: 60, end_sec: 90, status: 'failed', refs: [] },
    ],
    links: [{ kind: 'conflict', refs: ['r1', 'r2'] }],
  }
  const { mock, coverage } = await openBoard(page, swarm)
  await expect(coverage).toContainText('任务 4/4')
  await expect(coverage).toContainText('成功 2待补 1失败 1')
  await coverage.locator('summary').focus()
  await page.keyboard.press('Enter')
  await expect(coverage).toContainText('待补材料 · 00:30–01:00')
  await expect(coverage).toContainText('预览失败 · 01:00–01:30')
  await expect(coverage).toContainText('说法矛盾待核')
  const later = coverage.getByRole('button', { name: '画面 01:52' })
  await expect(later).toBeVisible()
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 })
    if (width === 390) await page.keyboard.press('Escape')
    await expect(later).toBeVisible()
    await coverage.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await later.click({ trial: true })
    await expect.poll(() => later.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    })).toBe(true)
    expect(await coverage.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    if (process.env.SWARM_QA_DIR) await coverage.screenshot({
      path: process.env.SWARM_QA_DIR + '/' + browserName + '-' + width + '.png', animations: 'disabled',
    })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await later.click()
  await expect(page.locator('.tl-sheet.is-seeking')).toHaveAttribute('data-i', '7')
  await page.reload()
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item').first().locator('.session-item__open').click()
  await expect(coverage).toHaveCount(1)
  await coverage.locator('summary').click()
  await coverage.getByRole('button', { name: '原声 00:07–00:10' }).click()
  await expect(page.locator('.tl-sheet.is-seeking')).toHaveAttribute('data-i', '0')
  expect(mock.runsSent()).toHaveLength(2)
})

test('swarm board keeps long recordings navigable on a narrow screen', async ({ page, browserName }) => {
  const { coverage } = await openBoard(page, {
    task_progress: { completed_shards: 15, active_shards: 15, succeeded_chapters: 15, pending_chapters: 0, failed_chapters: 0 },
    coverage_ranges: Array.from({ length: 967 }, (_, i) => [i * 9, i * 9 + 3]),
  })
  await page.setViewportSize({ width: 390, height: 900 })
  await page.keyboard.press('Escape')
  await coverage.locator('summary').click()
  await expect(coverage).toContainText('原片材料覆盖 967 处')
  const pageSelect = coverage.getByRole('combobox', { name: '材料时间段' })
  await expect(pageSelect).toBeVisible({ timeout: 2000 })
  await expect(coverage.locator('.ts-chip')).toHaveCount(12)
  await pageSelect.selectOption({ index: 80 })
  await expect(coverage.locator('.ts-chip')).toHaveCount(7)
  await expect(coverage.locator('.ts-chip').last()).toContainText('144:54')
  await pageSelect.selectOption({ index: 1 })
  await expect(coverage.locator('.ts-chip').first()).toContainText('01:48')
  expect(await coverage.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await coverage.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  if (process.env.SWARM_QA_DIR) await coverage.screenshot({
    path: process.env.SWARM_QA_DIR + '/' + browserName + '-pages-390.png', animations: 'disabled',
  })
  await coverage.locator('.ts-chip').first().click()
  await expect(page.getByRole('button', { name: 'F008 01:52.5' })).toHaveAttribute('data-flash', 'true')
})
