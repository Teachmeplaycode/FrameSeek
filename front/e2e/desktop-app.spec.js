import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'

test('desktop opens on the shared home screen and keeps the full-width chat composer', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.addInitScript(() => {
    localStorage.setItem('zhenxun.guide.v1', '1')
    window.frameSeekDesktop = { platform: 'darwin' }
    window.addEventListener('DOMContentLoaded', () => {
      document.documentElement.dataset.desktop = 'darwin'
    })
  })
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')

  const rail = page.getByRole('navigation', { name: '工作区导航' })
  const navButtons = rail.locator('.workspace-rail__nav').getByRole('button')
  await expect(navButtons).toHaveCount(3)
  const home = rail.getByRole('button', { name: '首页' })
  await expect(home).toHaveAttribute('aria-current', 'page')
  await rail.getByRole('button', { name: '对话' }).click()
  await expect(rail.getByRole('button', { name: '对话' })).toHaveAttribute('aria-current', 'page')

  const region = page.getByRole('region', { name: '新会话素材' })
  await expect(region).toBeVisible()
  await expect(region.locator('.home-composer__header')).toHaveCount(0)

  const box = await region.locator('.home-composer__box').boundingBox()
  const input = await region.getByRole('textbox').boundingBox()
  const send = await region.locator('.home-composer__send').boundingBox()
  expect(box.width).toBeGreaterThan(560)
  expect(input.width).toBeGreaterThan(box.width - 60)
  expect(send.x + send.width).toBeGreaterThan(box.x + box.width - 28)

  if (process.env.DESKTOP_SHOT) {
    await page.screenshot({ path: process.env.DESKTOP_SHOT })
  }

  await page.keyboard.press('Control+k')
  const dialog = page.getByRole('dialog', { name: '全局快捷搜索' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('option', { name: /^首页/ }).click()
  await expect(home).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('button', { name: '历史', exact: true })).toBeVisible()
})

for (const mode of ['desktop', 'web', 'public']) {
  test(`${mode} shares navigation, practice search and new conversation behavior`, async ({ page }) => {
    await page.addInitScript(mode => {
      localStorage.setItem('zhenxun.guide.v1', '1')
      // A public session must ignore a desktop bridge, even if one is present.
      if (mode !== 'web') window.frameSeekDesktop = { library: { listRoots: async () => [] } }
    }, mode)
    const mock = new MockApi(page)
    mock.publicDemo = mode === 'public'
    await mock.install()
    await page.goto('/')
    const rail = page.getByRole('navigation', { name: '工作区导航' })
    const button = name => rail.getByRole('button', { name, exact: true })
    const search = page.getByRole('group', { name: '常用工具' }).getByRole('button', { name: '快捷搜索', exact: true })
    const palette = page.getByRole('dialog', { name: '全局快捷搜索' })
    const labels = ['首页', '对话', '学习巩固']
    if (mode === 'desktop') labels.splice(2, 0, '笔记')
    if (mode === 'public') await expect(page.getByRole('button', { name: '登录 / 注册', exact: true })).toBeVisible()
    await expect(button('首页')).toHaveAttribute('aria-current', 'page')
    await expect(rail.locator('.workspace-rail__nav button')).toHaveCount(labels.length)
    await search.click()
    await expect(palette.locator('[id^="cmd-opt-dest:"] .command-palette__item-title')).toHaveText(labels)
    for (const label of labels) await expect(button(label)).toBeAttached()
    if (mode === 'desktop') {
      await palette.getByRole('option', { name: /^笔记/ }).click()
      await expect(page.getByRole('button', { name: '打开文件夹', exact: true })).toBeVisible()
      await search.click()
    }
    await palette.getByRole('combobox').fill('题库练习')
    await palette.getByRole('option', { name: /^学习巩固/ }).click()
    await expect(button('学习巩固')).toHaveAttribute('aria-current', 'page')
    await search.click()
    await palette.getByRole('option', { name: /^新建分析任务/ }).click()
    await expect(button('对话')).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('region', { name: '新会话素材' })).toBeVisible()
    await button('首页').click()
    await expect(button('首页')).toHaveAttribute('aria-current', 'page')
  })
}
