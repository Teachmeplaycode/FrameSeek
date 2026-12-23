// Tutorials side by side (backend modules/tutorials/compare.py): pick another session, rows of the same
// operation; this video's time seeks here, another's opens that session.
import { test, expect } from '@playwright/test'
import { MockApi, openBench, video } from './mock-api.js'

const LINK = 'https://www.bilibili.com/video/BV1TEST00001'

test('compare: pick another tutorial, rows per operation, its time opens that session', async ({ page }) => {
  const mock = new MockApi(page)
  mock.addSession('other1', { title: '另一个教程', messages: [{ role: 'user', content: '另一个教程里问过的', status: 'done', frames: [] }] })
  await mock.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await openBench(page, '对照')
  const tab = page.locator('.compare-tab')
  const go = tab.getByRole('button', { name: /对照这|先选/ })
  await expect(go).toBeDisabled()
  await tab.locator('.compare-pick', { hasText: '另一个教程' }).click()
  await expect(go).toHaveText('对照这 2 个教程')
  await go.click()
  await expect(tab.locator('.compare-row')).toHaveCount(2)
  await expect(tab.locator('.compare-tab__summary')).toContainText('先看甲')
  await expect(tab.locator('.compare-row').nth(1)).toContainText('乙 没讲')
  await tab.locator('.compare-row').first().locator('.compare-cell').nth(1).click() // 乙 · 00:30
  await expect(page.locator('.msg--user .bubble__text')).toHaveText('另一个教程里问过的') // that session is open now
})

test('compare: a pending comparison keeps its progress and result across workbench tabs and conversations', async ({ page }) => {
  const mock = new MockApi(page)
  mock.addSession('other1', { title: '另一个教程' })
  await mock.install()
  let release
  let starts = 0
  const gate = new Promise((resolve) => { release = resolve })
  await page.route('**/api/compare', async (route) => {
    if (route.request().method() === 'POST') {
      starts += 1
      await gate
    }
    await route.fallback()
  })
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()

  const tab = page.locator('.compare-tab')
  const working = tab.getByRole('button', { name: /对照中/ })
  const sidebar = page.getByRole('complementary', { name: '会话侧栏' })
  try {
    await openBench(page, '对照')
    await tab.getByRole('checkbox', { name: '另一个教程' }).check()
    await tab.getByRole('button', { name: '对照这 2 个教程' }).click()
    await expect.poll(() => starts).toBe(1)

    await page.getByRole('tab', { name: /^章节/ }).click()
    await expect(tab).toBeHidden()
    await page.getByRole('tab', { name: /^对照/ }).click()
    await expect(working).toBeDisabled()

    await sidebar.getByRole('button', { name: '另一个教程', exact: true }).click()
    await expect(page.getByRole('heading', { name: '另一个教程', exact: true })).toBeVisible()
    await sidebar.getByRole('button', { name: '测试视频：柚子与药物', exact: true }).click()
    await openBench(page, '对照')
    await expect(working).toBeDisabled()
    await expect(tab.getByRole('checkbox', { name: '另一个教程' })).toBeChecked()
    expect(starts).toBe(1)

    release()
    await expect(tab.locator('.compare-row')).toHaveCount(2)
    expect(starts).toBe(1)
  } finally {
    release()
  }
})

test('compare: a related Bilibili tutorial is imported in the background and ticked when ready', async ({ page }) => {
  const mock = new MockApi(page)
  mock.related = [{ url: 'https://www.bilibili.com/video/BV1REL000001/', title: '相关教程一', author: 'up', duration: 300, views: 123456, cover: '', imported: false }]
  await mock.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await openBench(page, '对照')
  const tab = page.locator('.compare-tab')
  await expect(tab.locator('.related__item')).toContainText('12 万 播放')
  mock.nextJob = { id: 'rel1', title: '相关教程一' }
  await tab.locator('.related__item').getByRole('button', { name: '导入' }).click()
  await expect(tab.locator('.related .working')).toContainText('正在解析：相关教程一')
  await expect(tab.locator('.compare-pick', { hasText: '相关教程一' }).locator('input')).toBeChecked({ timeout: 15_000 })
  await expect(tab.locator('.related__item').getByRole('button', { name: '已导入，勾上' })).toBeVisible()
  await expect(tab.getByRole('button', { name: '对照这 2 个教程' })).toBeEnabled()
})

test('compare: a recommendation matches a source imported by Bilibili short link', async ({ page }) => {
  const mock = new MockApi(page)
  const canonical = 'https://www.bilibili.com/video/BV1REL000001/'
  const title = '短链接教程'
  mock.addSession('primary', { title: '已有会话' })
  mock.sourceJobs.set('related', { sessionId: 'primary', order: 1, snapshot: {
    ...mock.snapshot('related', { done: true, v: video({ title, canonical_url: canonical, video_id: 'BV1REL000001' }) }),
    url: 'https://b23.tv/short123',
  } })
  mock.related = [{ url: canonical, title, imported: true, views: 0 }]
  await mock.install()
  await page.goto('/')
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item__open', { hasText: '已有会话' }).click()
  await openBench(page, '对照')
  const tab = page.locator('.compare-tab')
  const pick = tab.getByRole('checkbox', { name: title, exact: true })
  await expect(pick).not.toBeChecked()
  await tab.getByRole('button', { name: '已导入，勾上' }).click()
  await expect(pick).toBeChecked()
})

test('home import: more than five links are refused before importing', async ({ page }) => {
  const mock = new MockApi(page)
  mock.batch = {}
  await mock.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill([1, 2, 3, 4, 5, 6].map((n) => `https://www.bilibili.com/video/BV1TEST0000${n}`).join(' '))
  await expect(page.locator('#import-link-hint')).toContainText('一次最多解析 5 个')
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.field-error')).toContainText('一次最多解析 5 个')
  expect(mock.batchUrls).toBeUndefined()
})
