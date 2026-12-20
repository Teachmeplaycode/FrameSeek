import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'

const destinations = ['首页', '对话', '学习巩固']

async function openWorkspace(page) {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.addSession('lesson', { title: '多元函数课' })
  mock.addSession('earlier', { title: '之前的函数课' })
  await mock.install()
  await page.goto('/')
  return page.getByRole('navigation', { name: '工作区导航' })
}

test('fixed workspace navigation keeps chat and its contextual sidebar available', async ({ page }) => {
  const rail = await openWorkspace(page)
  const nav = rail.locator('.workspace-rail__nav')
  await expect(nav.getByRole('button')).toHaveCount(destinations.length)
  for (const name of destinations) await expect(rail.getByRole('button', { name, exact: true })).toBeVisible()
  await expect(rail.getByRole('button', { name: '设置', exact: true })).toBeVisible()
  await expect(rail).toHaveCSS('position', 'fixed')
  await expect(rail.getByRole('button', { name: '首页' })).toHaveAttribute('aria-current', 'page')
  const railBox = await rail.boundingBox()
  expect(railBox.x).toBe(0)
  expect((await page.locator('.app').boundingBox()).x).toBeGreaterThanOrEqual(railBox.width)

  await rail.getByRole('button', { name: '对话' }).click()
  const lesson = page.getByRole('heading', { name: '多元函数课', exact: true })
  const sidebar = page.getByRole('complementary', { name: '会话侧栏' })
  await expect(lesson).toBeVisible()
  await expect(sidebar).toBeVisible()
  await expect(page.getByRole('dialog', { name: '历史会话' })).toBeHidden()
  await expect(page.locator('.composer')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('chat-entry.png') })

  await rail.getByRole('button', { name: '学习巩固' }).click()
  await expect(rail.getByRole('button', { name: '学习巩固' })).toHaveAttribute('aria-current', 'page')
  await expect(lesson).toBeHidden()
  expect(await rail.boundingBox()).toEqual(railBox)
  const studySwitch = page.getByRole('navigation', { name: '学习模块切换' })
  for (const mode of ['知识库', '错题本', '出题']) {
    await studySwitch.getByRole('button', { name: mode, exact: true }).click()
    await expect(rail.getByRole('button', { name: '学习巩固' })).toHaveAttribute('aria-current', 'page')
    await expect(studySwitch.getByRole('button', { name: mode, exact: true })).toHaveAttribute('aria-current', 'page')
    await expect(lesson).toBeHidden()
  }

  await rail.getByRole('button', { name: '对话' }).click()
  await expect(lesson).toBeVisible()
  await expect(sidebar).toBeVisible()

  await rail.getByRole('button', { name: '首页' }).click()
  await expect(page.locator('.home-composer__input')).toBeVisible()
  await expect(page.getByRole('button', { name: '历史', exact: true })).toBeVisible()
  await rail.getByRole('button', { name: '对话' }).click()
  await expect(lesson).toBeVisible()
})

test('rail navigation uses carbon black with white icons on hover, keyboard focus, and selection', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  const rail = await openWorkspace(page)
  const pill = rail.locator('.liquid-goo__blob--lead')
  const home = rail.getByRole('button', { name: '首页', exact: true })
  const homeIcon = home.locator('.workspace-rail__glyph')
  const chat = rail.getByRole('button', { name: '对话', exact: true })
  const chatIcon = chat.locator('.workspace-rail__glyph')
  await expect(home).toHaveAttribute('aria-current', 'page')
  await expect(pill).toHaveCSS('background-color', 'rgb(25, 25, 25)')
  await expect(homeIcon).toHaveCSS('color', 'rgb(255, 255, 255)')
  await expect(chat).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')

  await chat.hover()
  await expect(chat).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(chatIcon).toHaveCSS('color', 'rgb(26, 26, 26)')
  await page.mouse.move(120, 24)
  await expect(chat).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')

  await home.focus()
  await page.keyboard.press('Tab')
  await expect(chat.and(page.locator(':focus-visible'))).toBeFocused()
  await expect(chat).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(chatIcon).toHaveCSS('color', 'rgb(26, 26, 26)')

  await page.keyboard.press('Enter')
  await expect(chat).toHaveAttribute('aria-current', 'page')
  await chat.blur()
  await expect(pill).toHaveCSS('background-color', 'rgb(25, 25, 25)')
  await expect(chatIcon).toHaveCSS('color', 'rgb(255, 255, 255)')
  await expect(page.getByRole('heading', { name: '多元函数课' })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('workspace-rail-carbon.png'), animations: 'disabled' })
})

test('chat opens an empty workspace with a way to start when there is no recent session', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  const rail = page.getByRole('navigation', { name: '工作区导航' })
  await rail.getByRole('button', { name: '对话' }).click()
  await expect(rail.getByRole('button', { name: '对话' })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('complementary', { name: '会话侧栏' }).getByText('还没有会话')).toBeVisible()
  await expect(page.getByRole('dialog', { name: '历史会话' })).toBeHidden()
  await expect(page.getByRole('region', { name: '新会话素材' }).getByRole('textbox')).toBeVisible()
})

test('clicking chat again while the recent list loads still opens the latest conversation', async ({ page }) => {
  const mock = new MockApi(page)
  mock.addSession('delayed', { title: '稍后载入的会话' })
  await mock.install()
  let release
  const pending = new Promise((resolve) => { release = resolve })
  await page.route('**/api/sessions', async (route) => {
    await pending
    await route.fallback()
  })
  await page.goto('/')
  const chat = page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '对话' })
  try {
    await chat.click()
    await expect(page.getByRole('complementary', { name: '会话侧栏' })).toBeVisible()
    await chat.click()
  } finally {
    release()
  }
  await expect(page.getByRole('heading', { name: '稍后载入的会话' })).toBeVisible()
})

test('mobile keeps the five entries visible and reserves space for them below the composer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const rail = await openWorkspace(page)
  const position = await rail.boundingBox()
  expect(position.x).toBe(0)
  expect(position.width).toBe(390)
  expect(position.y + position.height).toBe(844)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)

  await rail.getByRole('button', { name: '对话' }).click()
  await expect(page.getByRole('dialog', { name: '历史会话' })).toBeHidden()
  await expect(page.locator('.topbar__title')).toHaveText('多元函数课')
  const composer = page.locator('.composer')
  await expect(composer).toBeVisible()
  const composerBox = await composer.boundingBox()
  expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(position.y)
  expect(await rail.boundingBox()).toEqual(position)
})
