import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'

async function openDesktopConversation(page, width = 1440) {
  await page.setViewportSize({ width, height: 860 })
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.addSession('walking', { title: '街头镜头' })
  mock.addSession('interview', { title: '室内采访' })
  await mock.install()
  await page.goto('/')
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item__open', { hasText: '街头镜头' }).click()
  await expect(page.getByRole('heading', { name: '街头镜头', exact: true })).toBeVisible()
  return mock
}

test('desktop sessions dock beside the chat and track the active conversation', async ({ page }) => {
  await openDesktopConversation(page)
  const sidebar = page.getByRole('complementary', { name: '会话侧栏' })
  const toggle = page.getByRole('button', { name: '收起会话栏' })
  const workspace = page.locator('.wireframe')

  await expect(sidebar).toBeVisible()
  await expect(sidebar.locator('[data-current]')).toHaveText(/街头镜头/)
  // The send button keeps its labelled width whatever order the views' CSS loads in: 「发送」 on one line.
  const send = await page.getByRole('button', { name: '发送' }).boundingBox()
  expect(send.width).toBeGreaterThan(60)
  expect((await page.locator('.composer__send-label').boundingBox()).height).toBeLessThanOrEqual(24)
  const dock = await sidebar.boundingBox()
  expect((await workspace.boundingBox()).x).toBeGreaterThanOrEqual(dock.x + dock.width)

  await sidebar.getByRole('button', { name: '室内采访', exact: true }).click()
  await expect(page.getByRole('heading', { name: '室内采访', exact: true })).toBeVisible()
  await expect(sidebar.locator('[data-current]')).toHaveText(/室内采访/)

  await toggle.click()
  await expect(sidebar).toBeHidden()
  expect((await workspace.boundingBox()).x).toBeLessThan(dock.width)
  await page.getByRole('button', { name: '展开会话栏' }).click()
  await expect(sidebar).toBeVisible()
})

test('desktop switches an existing conversation without a page wipe', async ({ page }) => {
  await openDesktopConversation(page)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.evaluate(() => {
    const wipe = document.querySelector('.wipe')
    window.wipeShown = false
    const observer = new MutationObserver(() => {
      if (getComputedStyle(wipe).display !== 'none') window.wipeShown = true
    })
    observer.observe(wipe, { attributes: true, attributeFilter: ['style'] })
    window.initialSidebar = document.getElementById('desktop-conversations')
  })
  await page.getByRole('complementary', { name: '会话侧栏' })
    .getByRole('button', { name: '室内采访', exact: true }).click()
  await expect(page.getByRole('heading', { name: '室内采访', exact: true })).toBeVisible()
  expect(await page.evaluate(() => ({
    wipeShown: window.wipeShown,
    sameSidebar: window.initialSidebar === document.getElementById('desktop-conversations'),
  }))).toEqual({ wipeShown: false, sameSidebar: true })
})

test('desktop sidebar opens settings over the conversation and starts a fresh composer', async ({ page }) => {
  const mock = await openDesktopConversation(page)
  const sidebar = page.getByRole('complementary', { name: '会话侧栏' })
  const settingsButton = page.locator('.workspace-rail__settings')
  await settingsButton.click()
  await expect(page.getByRole('menu', { name: '设置菜单' })).toHaveCount(0)
  await expect(page).toHaveURL(/#\/settings\/model$/)
  await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible()
  await expect(page.locator('#desktop-conversations')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settingsButton).toBeFocused()
  await expect(sidebar.locator('[data-current]')).toHaveText(/街头镜头/)

  await sidebar.getByRole('button', { name: '新会话', exact: true }).click()
  await expect(page.locator('.home-composer__input')).toBeVisible()
  await expect(page.locator('.home-composer__input')).toHaveValue('')
  await expect(page.locator('.home-composer__input')).toBeFocused()
  await expect(sidebar).toBeVisible()
  await expect(page.getByRole('heading', { name: '对话', exact: true })).toBeVisible()
  await expect(page.locator('.magazine-hero')).toHaveCount(0)
  expect(mock.sessions.map((session) => session.summary.id)).toEqual(['walking', 'interview'])
})

test('compact desktop sessions overlay the chat and dismiss without moving it', async ({ page }) => {
  await openDesktopConversation(page, 980)
  const sidebar = page.getByRole('complementary', { name: '会话侧栏' })
  const show = page.getByRole('button', { name: '展开会话栏' })
  const workspace = page.locator('.wireframe')
  const initialX = (await workspace.boundingBox()).x

  await expect(sidebar).toBeHidden()
  await show.click()
  await expect(sidebar.getByRole('button', { name: '收起会话侧栏' })).toBeFocused()
  expect((await workspace.boundingBox()).x).toBe(initialX)
  await page.keyboard.press('Escape')
  await expect(sidebar).toBeHidden()
  await expect(show).toBeFocused()

  await show.click()
  await page.locator('.desktop-sidebar-backdrop').click({ position: { x: 500, y: 200 } })
  await expect(sidebar).toBeHidden()
  await expect(show).toBeFocused()
})
