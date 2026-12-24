import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'
import { openStudySection } from './study-nav.js'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const photo = (page, name) => page.screenshot({ path: test.info().outputPath('compact-' + name + '.png'), animations: 'disabled' })

async function openTable(page) {
  await new MockApi(page).install()
  await page.goto('/')
  await openStudySection(page, 'quiz')
  const frame = page.frameLocator('iframe[title="学习工作台"]')
  await button(frame, '进程调度').click()
  await expect(button(frame, '展开学习导航')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.study-workspace__dragbar')).toBeHidden()
  await expect(frame.locator('.app-header')).toBeHidden()
  const table = frame.getByRole('table', { name: '进程调度表' })
  const input = frame.locator('.writing .ProseMirror')
  await expect(input).toBeVisible()
  return { frame, table, input }
}

async function checkSideBySide(table, input) {
  await expect.poll(async () => {
    const rect = await table.boundingBox()
    return (await input.boundingBox()).x - (rect.x + rect.width)
  }).toBeGreaterThan(0)
}

async function checkNoOverflow(frame) {
  for (const selector of ['.quiz-bar', '.quiz-stage', '.practice-board', '.writing .ae-toolbar']) {
    await expect.poll(() => frame.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth),
      { message: selector + ' must fit the available width' }).toBeLessThanOrEqual(1)
  }
}

test('one navigation row leaves the table, calculation and grading visible on a laptop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const { frame, table, input } = await openTable(page)
  const bar = frame.locator('.quiz-bar')
  const lines = await table.getByRole('columnheader').evaluateAll(async headers => {
    await document.fonts.ready
    return headers.map(header => {
      const range = document.createRange()
      range.selectNodeContents(header)
      return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size
    })
  })
  expect(lines, 'short scheduling headers fit on one line').toEqual([1, 1, 1, 1, 1, 1])
  await expect(bar.getByRole('navigation', { name: '题目导航' })).toBeVisible()
  await expect(button(bar, '交卷')).toBeInViewport()
  await bar.getByRole('radio', { name: '逐题判' }).click()
  const field = frame.getByLabel('第 2 行 等待', { exact: true })
  await field.fill('3')
  await input.fill('平均等待时间')
  await input.press('End')
  await button(frame.locator('.writing'), '插入代码块').click()
  const block = input.locator('.calc')
  await block.getByLabel('计算语言').selectOption('javascript')
  const editor = block.locator('.cm-content')
  await editor.click()
  await editor.press('ControlOrMeta+a')
  await page.keyboard.insertText('console.log((0 + 3 + 5 + 0) / 4)')
  await button(block, '运行').click()
  await expect(block.locator('.output pre')).toHaveText('2')
  await button(block, '插入结果').click()
  await expect(frame.getByText('已在本机保存')).toBeVisible()
  const left = await table.boundingBox()
  const right = await input.boundingBox()
  expect(left.x + left.width).toBeLessThan(right.x)
  expect(right.y).toBeLessThan(360)
  await expect(frame.locator('.quiz-stage')).toHaveJSProperty('scrollTop', 0)
  for (const item of [table, input, button(block, '运行'), button(frame, '判这一题')]) {
    await expect(item).toBeInViewport({ ratio: 0.99 })
  }
  await checkNoOverflow(frame)
  await photo(page, 'laptop')

  await button(bar, '展开学习导航').click()
  await expect(button(page, '返回练习对话')).toBeVisible()
  await expect(button(frame, '核对题目')).toBeVisible()
  await expect(button(frame, '题库')).toBeVisible()
  await expect(button(frame, '设置')).toBeVisible()
  await expect(button(frame, '收起学习导航')).toHaveAttribute('aria-expanded', 'true')
  await button(bar, '收起学习导航').click()
  await expect(page.locator('.study-workspace__dragbar')).toBeHidden()
  await expect(field).toHaveValue('3')
  await expect(input).toContainText('console.log')
  await page.setViewportSize({ width: 1060, height: 780 })
  await button(bar, 'AI 答疑').click()
  await expect(frame.getByLabel('向 AI 提问')).toBeVisible()
  await expect.poll(async () => {
    const rect = await table.boundingBox()
    return (await input.boundingBox()).y - (rect.y + rect.height)
  }).toBeGreaterThan(0)
  await checkNoOverflow(frame)
  await photo(page, 'tutor')
  await button(bar, '收起答疑').click()
  await checkSideBySide(table, input)
  await expect(field).toHaveValue('3')
  await button(bar, '展开学习导航').click()
  await button(frame, '题库').click()
  await expect(frame.locator('.library-page')).toBeVisible()
  await expect(button(page, '返回练习对话')).toBeVisible()
})

test.describe('compact touch layout', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })
  test('the two fields stack without hiding navigation and rotate back with the answer intact', async ({ page }) => {
    const { frame, table, input } = await openTable(page)
    const field = frame.getByLabel('第 2 行 等待', { exact: true })
    await field.fill('3')
    for (const width of [390, 375, 360, 320]) {
      await page.setViewportSize({ width, height: 844 })
      await checkNoOverflow(frame)
      const top = await table.boundingBox()
      await expect.poll(() => frame.locator('.grid-scroll').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      expect((await input.boundingBox()).y).toBeGreaterThan(top.y + top.height)
      await expect(button(frame.locator('.quiz-bar'), '交卷')).toBeInViewport({ ratio: 0.99 })
      await expect(button(frame.locator('.quiz-mobile-nav'), '查看答案')).toBeInViewport()
      await expect(button(frame.locator('.writing'), '插入代码块')).toBeVisible()
      await photo(page, 'phone-' + width)
    }
    await button(frame, '展开学习导航').tap()
    await expect(button(frame, '题库')).toBeVisible()
    await button(frame, '收起学习导航').tap()
    await page.setViewportSize({ width: 1180, height: 820 })
    await checkSideBySide(table, input)
    await expect(field).toHaveValue('3')
    await checkNoOverflow(frame)
  })
})

for (const web of [false, true]) test(`phone: every way to begin practising can be tapped, whatever part of the site came last (${web ? 'web' : 'desktop app'})`, async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 })
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.publicDemo = web
  await mock.install()
  if (web) await page.route('**/api/health', route => route.fulfill({ json: { ok: true, public: true, user: null, oauth: [], study_scope: 'anonymous' } }))
  await page.goto('/')
  await openStudySection(page, 'practice')
  await expect(page.locator('.study-chat__composer')).toBeVisible()
  // In a build the conversation page is fetched ahead: its styles arrive after those of this page.
  await page.waitForFunction(() => !document.querySelector('link[rel=stylesheet][href*="/assets/"]') ||
    [...document.styleSheets].some((sheet) => sheet.href?.includes('ChatStage-')))
  await expect(button(page, web ? '导入现成题库' : '导入资料出题')).toBeInViewport()
  const covered = await page.locator('.study-chat').evaluate((chat) => [...chat.querySelectorAll('button, textarea, input')].flatMap((control) => {
    const { left, top, width, height, bottom } = control.getBoundingClientRect()
    if (!width || !height || bottom > innerHeight || getComputedStyle(control).visibility === 'hidden') return []
    const hit = document.elementFromPoint(left + width / 2, top + height / 2)
    return control.contains(hit) || hit?.contains(control) ? [] : [control.textContent.trim() || control.getAttribute('aria-label')]
  }))
  expect(covered).toEqual([])
})
