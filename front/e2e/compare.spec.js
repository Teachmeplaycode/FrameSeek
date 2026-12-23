// The retired「对照」tab has been replaced by the integrated「监看」tab inside the unified workbench.
import { test, expect } from '@playwright/test'
import { MockApi, openBench } from './mock-api.js'

const LINK = 'https://www.bilibili.com/video/BV1TEST00001'

test('workbench integrates 监看 tab in place of 对照 and shows current frame + chapters', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()

  await openBench(page, '监看')
  await expect(page.getByRole('tab', { name: '对照' })).toHaveCount(0)
  const panel = page.getByRole('tabpanel', { name: '监看' })
  await expect(panel.locator('.monitor--embedded')).toBeVisible()
  await expect(panel.locator('.monitor__time')).toBeVisible()
  await expect(panel.getByRole('button', { name: /问这一帧/ })).toBeVisible()
  await expect(panel.locator('.monitor__chapters li')).toHaveCount(mock.chapters.length)

  await panel.getByRole('button', { name: /问这一帧/ }).click()
  await expect(panel.getByRole('button', { name: /已加入提问/ })).toBeVisible()
  await expect(page.locator('.composer__attach .frame-chip')).toHaveCount(1)
})
