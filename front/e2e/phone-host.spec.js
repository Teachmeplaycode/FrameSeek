// Phone host layout & usability invariants at 360×640 and 320×568:
// no horizontal overflow, primary actions visible above the fold, unclipped workbench entry,
// full-grid settings tabs, edge-to-edge sheets, and ≥44px tap targets.
import { test, expect } from '@playwright/test'
import { MockApi, openBench } from './mock-api.js'

const LINK = 'https://www.bilibili.com/video/BV1TEST00001'
const VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 320, height: 568 },
]

async function assertNoHorizontalScroll(page, label) {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  expect(scrollWidth, `${label}: no horizontal overflow`).toBeLessThanOrEqual(innerWidth)
}

async function assertTapTarget(locator, label, { minWidth = 44, minHeight = 44 } = {}) {
  const box = await locator.boundingBox()
  expect(box, `${label}: boundingBox exists`).toBeTruthy()
  expect(box.width, `${label}: width >= ${minWidth}`).toBeGreaterThanOrEqual(minWidth - 0.5)
  expect(box.height, `${label}: height >= ${minHeight}`).toBeGreaterThanOrEqual(minHeight - 0.5)
  return box
}

async function boot(page, { width, height }, setup) {
  await page.setViewportSize({ width, height })
  await page.addInitScript(() => {
    localStorage.setItem('gongjing.theme', 'dark')
    localStorage.setItem('zhenxun.guide.v1', '1')
  })
  const mock = new MockApi(page)
  setup?.(mock)
  await mock.install()
  await page.goto('/')
  await expect(page.locator('.workspace-rail')).toBeVisible()
  return mock
}

for (const vp of VIEWPORTS) {
  const tag = `${vp.width}x${vp.height}`

  test(`phone-host (${tag}): home & chat lobby fit above the fold with ≥44px targets`, async ({ page }) => {
    await boot(page, vp)

    // Home
    await assertNoHorizontalScroll(page, `home ${tag}`)
    await expect(page.locator('.backdrop__count')).toBeHidden()
    const titleBox = await page.locator('.magazine-hero__title').boundingBox()
    const inputBox = await page.locator('.home-composer__input').boundingBox()
    const uploadBox = await assertTapTarget(page.locator('.home-composer__upload'), `home upload ${tag}`)
    const sendBox = await assertTapTarget(page.locator('.home-composer__send'), `home submit ${tag}`)
    await assertTapTarget(page.locator('.import-entry__sampling'), `home sampling ${tag}`)
    await assertTapTarget(page.locator('.import-entry__swarm'), `home swarm ${tag}`)
    await assertTapTarget(page.locator('.home-composer__command'), `home command ${tag}`)
    expect(titleBox.y).toBeGreaterThanOrEqual(0)
    expect(inputBox.y + inputBox.height).toBeLessThanOrEqual(vp.height)
    expect(uploadBox.y + uploadBox.height).toBeLessThanOrEqual(vp.height)
    expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(vp.height)
    // Inline right-aligned submit button sits on the same row as upload
    expect(Math.abs(sendBox.y - uploadBox.y)).toBeLessThan(8)
    expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(vp.width)

    // 130% text size adjust stays overflow-free
    await page.evaluate(() => { document.documentElement.style.webkitTextSizeAdjust = '130%' })
    await assertNoHorizontalScroll(page, `home 130% ${tag}`)

    // Chat lobby (empty)
    await page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '对话', exact: true }).click()
    await expect(page.locator('.chat-lobby__title')).toBeVisible()
    await expect(page.locator('.chat-lobby__subtitle')).toBeHidden()
    await assertNoHorizontalScroll(page, `lobby ${tag}`)
    const lobbySend = await assertTapTarget(page.locator('.home-composer__send'), `lobby submit ${tag}`)
    expect(lobbySend.y + lobbySend.height).toBeLessThanOrEqual(vp.height)
    const tiles = page.locator('.chat-lobby__import .recent--starts li > button')
    await expect(tiles).toHaveCount(4)
    const t0 = await tiles.nth(0).boundingBox()
    const t1 = await tiles.nth(1).boundingBox()
    const t3 = await tiles.nth(3).boundingBox()
    expect(Math.abs(t0.y - t1.y), `lobby 2x2 row1 ${tag}`).toBeLessThan(4)
    expect(t1.x, `lobby 2x2 col2 ${tag}`).toBeGreaterThan(t0.x + t0.width - 2)
    if (vp.width >= 360) expect(t3.y + t3.height, `lobby all 4 tiles fit in 360x640`).toBeLessThanOrEqual(vp.height)
  })

  test(`phone-host (${tag}): video chat, composer, keyboard hide rail, and steps workbench`, async ({ page }) => {
    await boot(page, vp)
    await page.locator('.import-control__link').fill(LINK)
    await page.locator('.import-control__submit').click()
    await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
    await expect(page.locator('.composer__input')).toBeVisible()
    await assertNoHorizontalScroll(page, `chat ${tag}`)

    // Topbar workbench entry is completely visible inside viewport and ≥44px
    const benchHandle = page.locator('.bench__handle')
    await expect(benchHandle).toBeVisible()
    const handleBox = await assertTapTarget(benchHandle, `workbench handle ${tag}`)
    expect(handleBox.y).toBeGreaterThanOrEqual(0)
    expect(handleBox.x + handleBox.width).toBeLessThanOrEqual(vp.width)
    await expect(benchHandle).toContainText('工作台')

    // Completed single-source receipt is compressed to a single compact line
    const receiptBox = await page.locator('.import-activity').boundingBox()
    expect(receiptBox.height, `compact 1-line receipt ${tag}`).toBeLessThanOrEqual(56)

    // Composer buttons are ≥44×44 and non-overlapping
    const sendBtn = page.getByRole('button', { name: '发送', exact: true })
    const moreBtn = page.getByRole('button', { name: '更多工具', exact: true })
    const sendBox = await assertTapTarget(sendBtn, `chat send ${tag}`)
    const moreBox = await assertTapTarget(moreBtn, `chat more ${tag}`)
    expect(moreBox.x + moreBox.width, `more button clear of send ${tag}`).toBeLessThanOrEqual(sendBox.x + 1)

    // More menu opens cleanly without layout jump
    await moreBtn.click()
    await expect(page.locator('.composer__more-menu')).toBeVisible()
    await moreBtn.click()

    // Focusing the input hides bottom navigation so composer hugs the keyboard
    await page.locator('.composer__input').focus()
    await expect(page.locator('.workspace-rail')).toBeHidden()
    await page.locator('.composer__input').blur()
    await expect(page.locator('.workspace-rail')).toBeVisible()

    // Workbench -> Steps tab
    await openBench(page, '步骤')
    await expect(page.locator('.steps-tab .step-card').first()).toBeVisible()
    await assertNoHorizontalScroll(page, `steps ${tag}`)
    const cardStyle = await page.locator('.steps-tab .step-card').first().evaluate((el) => {
      const s = getComputedStyle(el)
      return { borderLeftWidth: s.borderLeftWidth, borderRightWidth: s.borderRightWidth }
    })
    expect(cardStyle.borderLeftWidth).toBe('0px')
    expect(cardStyle.borderRightWidth).toBe('0px')
  })

  test(`phone-host (${tag}): settings, login and history sheets fit cleanly with ≥44px targets`, async ({ page }) => {
    await boot(page, vp, (mock) => {
      mock.publicDemo = true
      mock.addSession('s1', { title: 'Blender 几何节点教学' })
      mock.addSession('s2', { title: 'Photoshop 抠图步骤' })
    })

    // Settings (publicDemo)
    await page.locator('.workspace-rail__settings').click()
    const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true })
    await expect(settingsDialog).toBeVisible()
    await assertNoHorizontalScroll(page, `settings ${tag}`)
    const tabs = settingsDialog.locator('.settings-tab')
    await expect(tabs).toHaveCount(6)
    for (const tab of await tabs.all()) {
      const box = await assertTapTarget(tab, `settings tab ${tag}`)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(vp.width + 1)
    }
    // Drill into a category detail page and return cleanly to the menu
    await tabs.first().click()
    await expect(settingsDialog.locator('.settings-mobile-back')).toBeVisible()
    await assertNoHorizontalScroll(page, `settings detail ${tag}`)
    await settingsDialog.locator('.settings-mobile-back').click()
    await expect(tabs.first()).toBeVisible()
    await settingsDialog.getByRole('button', { name: '关闭设置' }).click()

    // Login dialog (publicDemo)
    await page.getByRole('button', { name: '登录' }).click()
    const loginDialog = page.getByRole('dialog', { name: '登录' })
    await expect(loginDialog).toBeVisible()
    await assertNoHorizontalScroll(page, `login ${tag}`)
    const loginBox = await loginDialog.boundingBox()
    expect(Math.round(loginBox.width)).toBe(vp.width)
    const loginSubmit = await assertTapTarget(loginDialog.getByRole('button', { name: '立即登录' }), `login submit ${tag}`)
    expect(loginSubmit.width).toBeGreaterThanOrEqual(vp.width - 40)
    await expect(loginDialog).toContainText('只保存在这台设备上')
    await expect(loginDialog).not.toContainText('RDS/OBS')
    await loginDialog.getByRole('button', { name: '关闭' }).click()

    // History drawer
    await page.locator('.btn--history').click()
    const historyDialog = page.getByRole('dialog', { name: '历史会话' })
    await expect(historyDialog).toBeVisible()
    await assertNoHorizontalScroll(page, `history ${tag}`)
    const historyBox = await historyDialog.boundingBox()
    expect(Math.round(historyBox.width)).toBe(vp.width)
    await assertTapTarget(historyDialog.locator('.session-item__open').first(), `history item ${tag}`)
    await assertTapTarget(historyDialog.locator('.session-item__delete').first(), `history delete ${tag}`)
  })
}
