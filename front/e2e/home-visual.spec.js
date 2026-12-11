import { test, expect } from '@playwright/test'
import { MockApi, openSettings } from './mock-api.js'

const KEY = 'gongjing.home-visual:v1'
async function openHome(page) {
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  await expect(page.locator('.import-slide')).toBeVisible()
}

test('the homepage sculpture moves without WebGL and freezes for reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openHome(page)
  const sheet = page.locator('.sculpture--fallback polygon').nth(60)
  await expect(sheet).toBeVisible()
  const initial = await sheet.getAttribute('points')
  await expect.poll(() => sheet.getAttribute('points')).not.toBe(initial)

  await page.emulateMedia({ reducedMotion: 'reduce' })
  const [first, last] = await sheet.evaluate(async (polygon) => {
    // Give the media-query listener a frame to reset the sculpture to its static pose.
    await new Promise(requestAnimationFrame)
    const first = polygon.getAttribute('points')
    for (let frame = 0; frame < 10; frame += 1) await new Promise(requestAnimationFrame)
    return [first, polygon.getAttribute('points')]
  })
  expect(last).toBe(first)
})

test('desktop shows the sculpture without the retired animation switch', async ({ page }) => {
  await page.addInitScript(key => localStorage.setItem(key, 'snake'), KEY)
  await openHome(page)
  await expect(page.locator('.layer--sculpture .sculpture')).toHaveCount(1)
  await expect(page.locator('.home-companion')).toHaveCount(0)
  await expect(page.locator('.workspace-rail__docs')).toBeVisible()
  await expect(page.locator('.workspace-rail__theme')).toBeVisible()
  await expect(page.locator('.workspace-rail__settings')).toBeVisible()
  await expect(page.getByRole('menu', { name: '设置菜单' })).toHaveCount(0)
  await expect(page.getByText(/首页动效/)).toHaveCount(0)
})

test('homepage detection boxes pop up around the mouse at random and clear when it leaves', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openHome(page)
  const boxes = page.locator('.home-scan__box:is([data-phase="lock"], [data-phase="hold"], [data-phase="glitch"])')
  const shown = () => boxes.evaluateAll(nodes => nodes.map(node => {
    const r = node.getBoundingClientRect()
    return { key: `${node.style.left},${node.style.top},${node.style.width}×${node.style.height}`, x: r.x + r.width / 2, y: r.y + r.height / 2 }
  }))

  // A still mouse keeps generating boxes in new places and sizes.
  await page.mouse.move(1190, 40)
  await expect.poll(async () => (await shown()).length).toBeGreaterThanOrEqual(2)
  const seen = new Set()
  await expect.poll(async () => {
    for (const box of await shown()) seen.add(box.key)
    return seen.size
  }).toBeGreaterThanOrEqual(6)

  // Boxes are generated around wherever the mouse goes.
  await page.mouse.move(740, 420, { steps: 4 })
  await expect.poll(async () => (await shown()).filter(box => Math.hypot(box.x - 740, box.y - 420) < 320).length)
    .toBeGreaterThanOrEqual(2)
  // Each box keeps a static anchored leader line pointing from the spawn origin.
  await expect.poll(() => page.locator('.home-scan__link').evaluateAll(lines => lines.filter(line =>
    getComputedStyle(line).visibility === 'visible' && line.getAttribute('x1') !== null
      && Math.hypot(Number(line.getAttribute('x1')) + line.ownerSVGElement.getBoundingClientRect().x - 740,
        Number(line.getAttribute('y1')) + line.ownerSVGElement.getBoundingClientRect().y - 420) < 12).length))
    .toBeGreaterThanOrEqual(1)

  await page.mouse.move(-10, 255)
  await expect.poll(async () => (await shown()).length).toBe(0)

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.mouse.move(770, 210)
  await page.waitForTimeout(600)
  expect((await shown()).length).toBe(0)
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

test('the desktop wordmark clears the import box at wide and scaled viewports', async ({ page }) => {
  await openHome(page)
  const wordmark = page.locator('.magazine-hero__brand .wordmark__en')
  const composer = page.locator('.home-composer__box')
  for (const viewport of [{ width: 1174, height: 700 }, { width: 1440, height: 960 },
    { width: 1707, height: 950 }, { width: 1920, height: 940 }]) {
    await page.setViewportSize(viewport)
    await page.evaluate(() => document.fonts.ready)
    const text = await wordmark.boundingBox()
    const box = await composer.boundingBox()
    expect(text.x - (box.x + box.width), `${viewport.width}×${viewport.height} wordmark clearance`).toBeGreaterThanOrEqual(16)
  }
})

test('the homepage stacks when the workspace is narrower than the browser', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openHome(page)
  const expectStack = async () => {
    await page.evaluate(() => document.fonts.ready)
    const wordmark = await page.locator('.magazine-hero__brand').boundingBox()
    const intro = await page.locator('.home-intro').boundingBox()
    const composer = await page.locator('.home-composer__box').boundingBox()
    expect(wordmark.y + wordmark.height).toBeLessThanOrEqual(intro.y)
    expect(intro.y + intro.height).toBeLessThan(composer.y)
  }
  await page.setViewportSize({ width: 1100, height: 900 })
  await expectStack()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addStyleTag({ content: '.app--idle { max-width: 1024px }' })
  await expectStack()
  const input = page.getByRole('textbox', { name: '视频链接或问题' })
  await input.fill('这一步怎么操作？')
  await expect(input).toHaveValue('这一步怎么操作？')
})

test('mobile puts the import box under the intro and restores the sculpture on a wider viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openHome(page)
  await expect(page.getByRole('group', { name: '首页显示效果' })).toHaveCount(0)
  await expect(page.locator('.layer--sculpture .sculpture')).toHaveCount(0)
  await expect(page.locator('.home-companion')).toHaveCount(0)
  const intro = await page.locator('.home-intro').boundingBox()
  const entry = await page.locator('.import-slide').boundingBox()
  const gap = entry.y - (intro.y + intro.height)
  expect(gap).toBeGreaterThanOrEqual(0)
  expect(gap).toBeLessThanOrEqual(32)
  await page.setViewportSize({ width: 1440, height: 960 })
  await expect(page.locator('.layer--sculpture .sculpture')).toHaveCount(1)
  await expect(page.locator('.home-companion')).toHaveCount(0)
})
