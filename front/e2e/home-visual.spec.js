import { test, expect } from '@playwright/test'
import { MockApi, openSettings } from './mock-api.js'

const KEY = 'gongjing.home-visual:v1'
async function openHome(page) {
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  await expect(page.locator('.import-slide')).toBeVisible()
}

test('the homepage works without WebGL: words and terminal stand on a plain sheet', async ({ page }) => {
  await page.addInitScript(key => localStorage.setItem(key, 'snake'), KEY) // a choice of the retired animations
  await openHome(page)
  await expect(page.locator('.backdrop')).toHaveAttribute('aria-hidden', 'true')
  await expect(page.locator('.backdrop')).toHaveCSS('pointer-events', 'none')
  await expect(page.locator('.home-companion')).toHaveCount(0)
  await expect(page.getByText(/首页动效/)).toHaveCount(0)
  await expect(page.locator('.topbar .top-tools__docs')).toBeVisible()
  await expect(page.locator('.topbar .top-tools__theme')).toBeVisible()
  await expect(page.locator('.workspace-rail__settings')).toBeVisible()
  await expect(page.getByRole('menu', { name: '设置菜单' })).toHaveCount(0)
  await page.getByRole('textbox', { name: '视频链接或问题' }).fill('这一步怎么操作？')
  await expect(page.getByRole('textbox', { name: '视频链接或问题' })).toHaveValue('这一步怎么操作？')
})

test('a failed monospace font leaves the home composer and navigation usable', async ({ page }) => {
  const errors = []
  let blocked = 0
  page.on('pageerror', error => errors.push(error.message))
  await page.route(/jetbrains-mono[^/]*\.woff2?(?:\?.*)?$/i, route => {
    blocked++
    return route.abort('failed')
  })
  await openHome(page)
  const input = page.getByRole('textbox', { name: '视频链接或问题' })
  await input.fill('从哪里开始复习？')
  await page.evaluate(() => document.fonts.ready)
  await expect(input).toHaveValue('从哪里开始复习？')
  // Without WebGL the backdrop has no glyph atlas to refresh.
  if (await page.evaluate(() => Boolean(window.__backdrop))) expect(blocked).toBeGreaterThan(0)
  await page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '对话', exact: true }).click()
  await expect(page.getByRole('region', { name: '新会话素材' })).toBeVisible()
  expect(errors).toEqual([])
})

test('the page of a new conversation has no pattern behind it', async ({ page }) => {
  await openHome(page)
  await page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '对话', exact: true }).click()
  await expect(page.getByRole('region', { name: '新会话素材' })).toBeVisible()
  await expect(page.locator('.backdrop:visible')).toHaveCount(0)
})

test('the homepage opens the project demo from the top bar in a new tab', async ({ page, context }) => {
  const destination = 'https://www.bilibili.com/video/BV1CA4W6kEQP/'
  await context.route(destination, route => route.fulfill({ body: '项目演示', contentType: 'text/plain' }))
  await openHome(page)
  const demo = page.locator('.topbar').getByRole('link', { name: '项目演示', exact: true })
  await expect(demo).toBeVisible()
  await expect(demo).toHaveAttribute('href', destination)
  await expect(page.locator('iframe[src*="player.bilibili.com"]')).toHaveCount(0)
  const home = page.url()
  const [video] = await Promise.all([page.waitForEvent('popup'), demo.click()])
  await expect(video).toHaveURL(destination)
  await video.close()
  await expect(page).toHaveURL(home)
  await openSettings(page)
  await expect(page.locator('.topbar .btn--demo')).toBeVisible()
  await page.getByRole('dialog', { name: '设置', exact: true }).getByRole('button', { name: '关闭设置', exact: true }).click()
  await expect(demo).toBeVisible()
})

test('the headline stands clear of the terminal at wide, narrow and scaled viewports', async ({ page }) => {
  await openHome(page)
  const title = page.locator('.magazine-hero__title')
  const terminal = page.locator('.home-composer__box')
  const clear = async (label) => {
    await page.evaluate(() => document.fonts.ready)
    const text = await title.boundingBox()
    const box = await terminal.boundingBox()
    expect(box.y - (text.y + text.height), `${label}: headline clearance`).toBeGreaterThanOrEqual(0)
    expect(text.x + text.width, `${label}: headline inside the page`).toBeLessThanOrEqual(page.viewportSize().width + 1)
  }
  for (const [width, height] of [[1100, 900], [1174, 700], [1440, 960], [1707, 950], [1920, 940]]) {
    await page.setViewportSize({ width, height })
    await clear(`${width}×${height}`)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addStyleTag({ content: '.app--idle { max-width: 1024px }' })
  await clear('a workspace narrower than the browser')
})

test('mobile puts the terminal right under the intro', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openHome(page)
  await expect(page.getByRole('group', { name: '首页显示效果' })).toHaveCount(0)
  await expect(page.locator('.home-companion')).toHaveCount(0)
  const intro = await page.locator('.home-intro').boundingBox()
  const entry = await page.locator('.import-slide').boundingBox()
  const gap = entry.y - (intro.y + intro.height)
  expect(gap).toBeGreaterThanOrEqual(0)
  expect(gap).toBeLessThanOrEqual(32)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
})
