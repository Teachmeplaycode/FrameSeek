// A poor line: scripts, styles and answers of the server get lost on the way. What was chosen or written stays.
import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'
import { openStudySection } from './study-nav.js'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const rail = (page) => page.getByRole('navigation', { name: '工作区导航' })
const asset = (name, type = 'js') => new RegExp(`/assets/${name}-[\\w-]+\\.${type}(?:\\?|$)`)

async function open(page) {
  const mock = new MockApi(page)
  await mock.install()
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  return mock
}

/** Loses the first `times` requests for these files; `state.down` goes on losing them. */
async function lose(page, url, times = Infinity) {
  const state = { lost: 0, down: true }
  await page.route(url, (route) => {
    if (!state.down || state.lost >= times) return route.continue()
    state.lost += 1
    return route.abort('connectionreset')
  })
  return state
}

test('the page finds its way back by itself when the server was away for a moment', async ({ page }) => {
  await open(page)
  let down = true
  await page.route('**/api/health', (route) => (down ? route.abort('connectionrefused') : route.fallback()))
  await page.goto('/')
  await button(rail(page), '学习巩固').click()
  await expect(page.locator('.study-workspace__offline')).toContainText('暂时无法确认学习空间')
  down = false
  await expect(page.getByRole('heading', { name: '今天练什么？' })).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('.study-workspace__offline')).toHaveCount(0)
})

test.describe('files of a build', () => {
  test.beforeEach(async ({ request }) => {
    const html = await (await request.get('/')).text()
    test.skip(html.includes('/src/main.jsx'), 'the dev server has no built files to lose')
  })

  test('the script and the style of the page itself are asked for again', async ({ page }) => {
    await open(page)
    const script = await lose(page, asset('index'), 2)
    const style = await lose(page, asset('index', 'css'), 1)
    await page.goto('/').catch(() => {}) // A reload may cut the first visit short.
    await expect(page.locator('.home-composer__input')).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('.workspace-rail')).toHaveCSS('position', 'fixed')
    expect([script.lost, style.lost]).toEqual([2, 1])
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith('frameseek.boot')))).toEqual([])
  })

  test('a page that does not come at all says so and can be asked for again', async ({ page }) => {
    test.setTimeout(60_000)
    await open(page)
    const script = await lose(page, asset('index'))
    await page.goto('/').catch(() => {})
    const note = page.locator('.boot--lost')
    await expect(note).toContainText('网络不稳定，页面没有加载出来', { timeout: 25_000 })
    script.down = false
    await button(note, '重新加载').click()
    await expect(page.locator('.home-composer__input')).toBeVisible()
  })

  test('a lost chat view can be retried without importing or answering twice', async ({ page }) => {
    const mock = await open(page)
    const chat = await lose(page, asset('ChatStage'))
    await page.goto('/')
    await page.locator('.import-control__link').fill('https://www.bilibili.com/video/BV1TEST00001')
    await page.locator('.import-control__submit').click()
    const notice = page.locator('.part-lost')
    await expect(notice).toContainText('这部分没有加载出来')
    expect(chat.lost).toBeGreaterThan(0)
    chat.down = false
    await button(notice, '重试').click()
    await expect(page.locator('.composer__input')).toBeVisible()
    await expect(page.locator('.msg--assistant .streaming-text')).toHaveText('视频概览已完成。')
    await expect(notice).toHaveCount(0)
    expect(mock.requests.filter(r => r.method === 'POST' && r.path === '/api/link-jobs')).toHaveLength(1)
    expect(mock.runsSent()).toHaveLength(1)
  })

  test('a part of the page that was lost twice still comes, and the chosen file waits through it', async ({ page }) => {
    await open(page)
    const part = await lose(page, asset('StudyWorkspace'), 2)
    await page.goto('/')
    const files = page.getByRole('list', { name: '已添加内容' })
    await page.locator('.home-composer__box input[type=file]').setInputFiles({ name: '布光演示.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(2048) })
    await expect(files).toContainText('布光演示.mp4')
    await button(rail(page), '学习巩固').click()
    await expect(page.getByRole('heading', { name: '今天练什么？' })).toBeVisible()
    await expect(page.locator('.part-lost')).toHaveCount(0)
    expect(part.lost).toBe(2)
    await button(rail(page), '首页').click()
    await expect(files).toContainText('布光演示.mp4')
  })

  test('a part that does not come says so in its place, and another try brings it', async ({ page }) => {
    await open(page)
    const part = await lose(page, asset('SettingsPage'))
    await page.goto('/')
    const input = page.locator('.home-composer__input')
    await input.fill('这段布光用了几盏灯')
    await button(rail(page), '设置').click()
    const notice = page.locator('.part-lost')
    await expect(notice).toContainText('这部分没有加载出来')
    await expect(rail(page)).toBeVisible()
    part.down = false
    await button(notice, '重试').click()
    await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible()
    await expect(notice).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(input).toHaveValue('这段布光用了几盏灯')
  })

  test('the study app opens and takes a file in although parts of it were lost', async ({ page }) => {
    await open(page)
    const document = await lose(page, /\/study\/(?:index\.html)?(?:\?|$)/, 2)
    const app = await lose(page, /\/study\/assets\/index-[\w-]+\.js/, 1)
    const reader = await lose(page, /\/study\/assets\/fileImporter-[\w-]+\.js/, 2)
    await page.goto('/')
    await openStudySection(page, 'practice')
    await button(page, '导入资料出题').click()
    const frame = page.frameLocator('iframe[title="学习工作台"]')
    await frame.getByRole('radio', { name: '现成题库' }).click()
    await frame.getByRole('checkbox', { name: /用 AI/ }).uncheck()
    await frame.getByLabel('选择题库文件').setInputFiles({
      name: '布光测验.txt', mimeType: 'text/plain', buffer: Buffer.from('一、选择题\n1. 主光通常放在哪一侧？\nA. 前侧\nB. 背后\n答案：A'),
    })
    await expect(frame.locator('.question-editor')).toHaveCount(1)
    expect([document.lost, app.lost, reader.lost]).toEqual([2, 1, 2])
  })
})
