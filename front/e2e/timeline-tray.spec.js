import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

test('desktop: pull the filmstrip above the composer and track overflow at both ends', async ({ page }) => {
  const mock = new MockApi(page)
  mock.frames = 96
  await mock.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill('https://www.bilibili.com/video/BV1TEST00001')
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()

  const handle = page.locator('.timeline-tray__handle')
  const composer = page.locator('.composer__box')
  const tray = page.locator('.timeline-tray__panel')
  await expect(handle).toHaveAccessibleName('展开时间轴')
  await expect(tray).toBeHidden()

  const composerBefore = await composer.boundingBox()
  const pull = await handle.boundingBox()
  await page.mouse.move(pull.x + pull.width / 2, pull.y + pull.height / 2)
  await page.mouse.down()
  await page.mouse.move(pull.x + pull.width / 2, pull.y - 30, { steps: 4 })
  await page.mouse.up()

  await expect(handle).toHaveAccessibleName('收起时间轴')
  await expect(tray).toBeVisible()
  // On the light panel the head's text links (输入区间 …) use the page ink, not the dark dock's cream.
  const ink = await page.evaluate(() => getComputedStyle(document.body).color)
  const link = tray.locator('.timeline__head .link-btn').first()
  await expect(link).toBeVisible()
  expect(await link.evaluate((el) => getComputedStyle(el).color)).toBe(ink)
  const composerAfter = await composer.boundingBox()
  expect(Math.abs(composerAfter.y + composerAfter.height - composerBefore.y - composerBefore.height)).toBeLessThan(1)

  const scroller = tray.locator('.timeline__viewport')
  const edges = tray.locator('.timeline__scroll-shell')
  await expect(edges).toHaveAttribute('data-overflow-end')
  await expect(edges).not.toHaveAttribute('data-overflow-start')
  await scroller.evaluate((element) => { element.scrollLeft = 220 })
  await expect(edges).toHaveAttribute('data-overflow-start')
  await expect(edges).toHaveAttribute('data-overflow-end')
  await expect(scroller).toHaveAttribute('data-scrolling')
  await expect(scroller).not.toHaveAttribute('data-scrolling')
  await scroller.evaluate((element) => { element.scrollLeft = element.scrollWidth })
  await expect(edges).not.toHaveAttribute('data-overflow-end')

  await handle.press('ArrowDown')
  await expect(tray).toBeHidden()
  await handle.press('ArrowUp')
  await expect(tray).toBeVisible()
})
