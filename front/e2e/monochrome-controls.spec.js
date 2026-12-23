import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'
import { openStudySection } from './study-nav.js'

const VIDEO = 'https://www.bilibili.com/video/BV1TEST00001'

async function expectNeutral(control, properties) {
  const paints = await control.evaluate((node, names) => {
    const sample = document.createElement('canvas')
    sample.width = sample.height = 1
    const pixel = sample.getContext('2d', { willReadFrequently: true })
    const style = getComputedStyle(node)
    return names.flatMap((name) => {
      const value = style.getPropertyValue(name)
      const colors = CSS.supports('color', value) ? [value] : value.match(/(?:rgba?|color)\([^)]+\)/g) || []
      return colors.map((color) => {
        pixel.clearRect(0, 0, 1, 1)
        pixel.fillStyle = color
        pixel.fillRect(0, 0, 1, 1)
        const [r, g, b, opacity] = pixel.getImageData(0, 0, 1, 1).data
        return { name, color, opacity, spread: Math.max(r, g, b) - Math.min(r, g, b) }
      })
    })
  }, properties)
  const visible = paints.filter((paint) => paint.opacity > 5)
  expect(visible.length, `at least one painted color in ${properties.join(', ')}`).toBeGreaterThan(0)
  for (const { name, color, spread } of visible) {
    expect(spread, `${name}: ${color} is monochrome or a warm gray`).toBeLessThanOrEqual(12)
  }
}

for (const theme of ['light', 'dark']) {
  test(`${theme}: the homepage retains its wordmark while work controls use neutral colors`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme })
    const mock = new MockApi(page)
    await mock.install()
    await page.route('**/api/study/recall/api/assist/status', (route) => route.fulfill({ json: {
      available: true, reason: 'ok', provider: 'ollama', defaultModel: 'qwen3:8b', models: ['qwen3:8b'], url: 'http://127.0.0.1:11434',
    } }))
    await page.goto('/')
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await expect(page.locator('.magazine-hero__brand .wordmark__en')).toHaveText('FrameSeek')
    await expect(page.locator('.magazine-hero__brand .wordmark__frame')).toHaveCSS('background-image', /wordmark-grain.*rgb\(164, 201, 54\)/)
    await expect(page.locator('.topbar .brand__mark')).toBeVisible()

    const rail = page.getByRole('navigation', { name: '工作区导航' })
    await expectNeutral(rail.getByRole('button', { name: '首页', exact: true }), ['background-color', 'color', 'border-color'])
    await page.locator('.import-control__link').fill(VIDEO)
    const importButton = page.getByRole('button', { name: '解析链接', exact: true })
    await expect(importButton).toBeEnabled()
    await expect(importButton).toHaveCSS('background-color', 'rgb(200, 240, 74)')
    await expectNeutral(importButton, ['color'])
    await page.screenshot({ path: test.info().outputPath(`monochrome-home-${theme}.png`), animations: 'disabled' })

    await importButton.click()
    await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
    const timeline = page.getByRole('button', { name: '展开时间轴', exact: true })
    await expect(timeline).toBeVisible()
    await expectNeutral(timeline, ['background-color', 'color', 'border-color'])
    await expectNeutral(page.locator('.timeline-tray__progress-fill'), ['background-color', 'background-image', 'border-color'])
    await expectNeutral(page.locator('.timeline-tray__progress-thumb'), ['background-color', 'border-color'])
    await expectNeutral(rail.getByRole('button', { name: '对话', exact: true }), ['background-color', 'color', 'border-color'])
    await page.mouse.move(0, 0)
    await page.screenshot({ path: test.info().outputPath(`monochrome-chat-${theme}.png`), animations: 'disabled' })

    await openStudySection(page, 'knowledge')
    const embed = page.frameLocator('iframe[title="学习工作台"]')
    await expect(embed.locator('html')).toHaveAttribute('data-frameseek-theme', theme)
    await expect(embed.getByRole('heading', { name: '我的题库' })).toBeVisible()
    const current = embed.getByRole('navigation', { name: '工作区', exact: true }).getByRole('button', { name: '题库', exact: true })
    await expect(current).toHaveAttribute('aria-current', 'page')
    await expectNeutral(current, ['background-color', 'color', 'border-color', 'box-shadow'])
    const libraryImport = embed.getByRole('button', { name: '导入资料', exact: true })
    await expect(libraryImport).toBeEnabled()
    await expectNeutral(libraryImport, ['background-color', 'color', 'border-color'])
    await page.screenshot({ path: test.info().outputPath(`monochrome-library-${theme}.png`), animations: 'disabled' })

    await embed.getByRole('button', { name: 'AI 辅助', exact: true }).click()
    const assist = embed.getByRole('dialog', { name: 'AI 辅助', exact: true })
    await assist.getByText('作答和背诵时使用 AI 提示', { exact: true }).click()
    await expect(assist.getByRole('checkbox', { name: '作答和背诵时使用 AI 提示' })).toBeChecked()
    await expect(assist.getByRole('status')).toContainText('已连接 Ollama')
    const assistButton = embed.getByRole('button', { name: '辅助已开', exact: true })
    await expectNeutral(assistButton, ['background-color', 'color', 'border-color'])
    await expectNeutral(assistButton.locator('.dot'), ['background-color', 'box-shadow'])
    await expectNeutral(assist.locator('.assist-toggle__track'), ['background-color'])
    await expectNeutral(assist.getByRole('status'), ['color'])
    await page.screenshot({ path: test.info().outputPath(`monochrome-assist-${theme}.png`), animations: 'disabled' })
  })
}

test('mobile keeps monochrome navigation and library controls inside the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark' })
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  await expect(page.locator('.magazine-hero__brand .wordmark__en')).toBeVisible()
  await expect(page.locator('.import-control__submit')).toHaveCSS('background-color', 'rgb(200, 240, 74)')
  await expectNeutral(page.locator('.import-control__submit'), ['color'])
  const rail = page.getByRole('navigation', { name: '工作区导航' })
  const studyEntry = rail.getByRole('button', { name: '学习巩固', exact: true })
  await openStudySection(page, 'knowledge')
  await expect(studyEntry).toHaveAttribute('aria-current', 'page')
  await expectNeutral(studyEntry, ['background-color', 'color', 'border-color'])

  const embed = page.frameLocator('iframe[title="学习工作台"]')
  await expect(embed.locator('html')).toHaveAttribute('data-frameseek-theme', 'dark')
  await expect(embed.getByRole('heading', { name: '我的题库' })).toBeVisible()
  const libraryImport = embed.getByRole('button', { name: '导入资料', exact: true })
  await expect(libraryImport).toBeInViewport()
  await expectNeutral(libraryImport, ['background-color', 'color', 'border-color'])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  expect(await embed.locator('html').evaluate((root) => root.scrollWidth)).toBe(390)
  await page.screenshot({ path: test.info().outputPath('monochrome-library-mobile.png'), animations: 'disabled' })
})
