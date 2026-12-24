// Files on the public site: what was chosen survives the sign-in, large videos go in parts, and a photographed
// exercise can be practised right away.
import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'
import { openStudySection } from './study-nav.js'

const MB = 1 << 20
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function visit(page, { phone = false } = {}) {
  if (phone) await page.setViewportSize({ width: 360, height: 640 })
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.publicDemo = true
  await mock.install()
  await page.route('**/api/health', (route) => route.fulfill({ json: {
    ok: true, public: true, user: mock.member, oauth: [], platforms: ['bilibili', 'local'], study_scope: mock.member ? 'guest-a' : 'anonymous',
  } }))
  await page.goto('/')
  return mock
}

const enterAsGuest = async (page, chosen) => {
  const dialog = page.getByRole('dialog', { name: /^(登录|注册账号)$/ })
  await expect(dialog).toContainText(chosen)
  await dialog.getByRole('button', { name: /游客体验/ }).click()
}

for (const phone of [false, true]) test(`a video chosen before the sign-in goes on by itself (${phone ? 'phone' : 'desktop'})`, async ({ page }) => {
  const mock = await visit(page, { phone })
  await page.locator('.home-composer__box input[type=file]').setInputFiles({ name: '布光演示.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(4096) })
  await expect(page.getByRole('list', { name: '已添加内容' })).toContainText('布光演示.mp4')
  await page.locator('.import-control__submit').click()
  await enterAsGuest(page, '布光演示.mp4')
  await expect(page.locator('.chat__title, .chat__empty h1, .msg').first()).toBeVisible({ timeout: 15_000 })
  expect(mock.requests.filter((r) => r.method === 'POST' && r.path === '/api/videos')).toHaveLength(1)
})

test('a large video goes in parts, and a part that got lost is sent again', async ({ page }) => {
  const mock = await visit(page)
  mock.member = { name: '游客1234', plan: 'guest', label: '游客' }
  await page.reload()
  const arrived = []
  let lost = 0
  await page.route('**/api/uploads', (route) => route.fulfill({ json: { id: 'up1', part_size: 4 * MB, parts: 3, have: [] } }))
  await page.route('**/api/uploads/up1/*', (route) => {
    const part = Number(route.request().url().split('/').pop())
    if (part === 1 && !lost) { lost += 1; return route.abort('connectionreset') }
    arrived.push(part)
    return route.fulfill({ json: { ok: true } })
  })
  await page.locator('.home-composer__box input[type=file]').setInputFiles({ name: '建模课.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(9 * MB) })
  await page.locator('.import-control__submit').click()
  await expect.poll(() => mock.requests.filter((r) => r.path === '/api/videos').length, { timeout: 15_000 }).toBe(1)
  expect([lost, arrived.sort()]).toEqual([1, [0, 1, 2]])
})

function photographed() {
  const box = (y) => ({ x: 0, y, width: 1, height: 0.2 })
  const question = (n, stem, answer, clear) => ({
    id: `p1_q${n}`, pageNumber: 1, type: 'choice', stem, answer, explanation: '',
    options: [{ label: 'A', text: '主光' }, { label: 'B', text: '轮廓光' }],
    raw: `${n}. ${stem}\nA. 主光\nB. 轮廓光\n答案：${answer}`,
    confidence: clear ? 0.93 : 0.41, warnings: ['请对照原页核对识别内容。'], ignored: false, reviewState: 'needs_review', engine: 'vision', hasPromptFigure: false,
    visual: { source: 'ocr', assetId: 'asset_page1', pageNumber: 1, pageWidth: 1440, pageHeight: 1920, box: box(n * 0.3), lineIds: [`l${n}`], confidence: clear ? 0.93 : 0.41, engine: 'vision' },
  })
  const candidates = [question(1, '布光时最先摆放的是哪盏灯？', 'A', true), question(2, '把人物和背景分开的是哪盏灯？', 'B', true), question(3, '柔光箱主要改变什么？', '', false)]
  return {
    title: '布光测验', sourceFile: '布光测验.jpg', text: candidates.map((row) => row.raw).join('\n'),
    ocr: { mode: 'auto', sourceKind: 'image', status: 'complete', processedPages: 1, totalPages: 1,
      pages: [{ pageNumber: 1, assetId: 'asset_page1', width: 1440, height: 1920, engine: 'vision', pageReviewState: 'needs_review', candidateCount: 3, error: '', candidates,
        lines: candidates.map((row, k) => ({ id: `l${k + 1}`, text: row.stem, confidence: row.confidence, box: box(0.3 * (k + 1)) })) }],
      assets: [{ id: 'asset_page1', width: 1440, height: 1920, mimeType: 'image/png', dataUrl: PIXEL }] },
  }
}

test('a photographed exercise: sign in on the way, confirm what was read well at once, practise', async ({ page }) => {
  await visit(page, { phone: true })
  let sent = 0
  await page.route('**/api/study/recall/api/ocr/import', (route) => { sent += 1; return route.fulfill({ json: photographed() }) })
  await openStudySection(page, 'quiz')
  const frame = page.frameLocator('iframe[title="学习工作台"]')
  await frame.getByRole('button', { name: /^导入(文件|资料)$/ }).first().click()
  await frame.getByLabel('选择题库文件').setInputFiles({ name: '布光测验.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(PIXEL.split(',')[1], 'base64') })
  await enterAsGuest(page, '布光测验.jpg')
  await expect(frame.getByRole('heading', { name: '识别出 3 道题' })).toBeVisible({ timeout: 15_000 })
  await expect(frame.getByText('2 道看得清楚，可以直接练')).toBeVisible()
  expect(sent).toBe(1)
  await frame.getByRole('button', { name: '确认并开始练习' }).click()
  await frame.getByRole('button', { name: '开始作答' }).click()
  await expect(frame.locator('.quiz-page').getByRole('heading', { level: 2 })).toHaveText(/哪盏灯/)
  // One bar on top while working: the app's own, not the host's as well.
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeHidden()
})

test('somebody who comes back to a round not handed in and photographs another exercise sees its questions, and keeps the round', async ({ page }) => {
  const mock = await visit(page, { phone: true })
  mock.member = { name: '游客1234', plan: 'guest', label: '游客' }
  await page.reload()
  await page.route('**/api/study/recall/api/ocr/import', (route) => route.fulfill({ json: photographed() }))
  const frame = page.frameLocator('iframe[title="学习工作台"]'), button = (name) => frame.getByRole('button', { name, exact: true })
  const choose = async (file) => {
    await openStudySection(page, 'practice')
    await page.getByRole('button', { name: /^导入(资料出题|现成题库)$/ }).click()
    await frame.getByLabel('选择题库文件').setInputFiles(file)
  }
  await choose({ name: '布光练习.txt', mimeType: 'text/plain', buffer: Buffer.from('一、选择题\n1. 主光通常放在哪一侧？\nA. 前侧\nB. 背后\n答案：A\n2. 轮廓光放在哪里？\nA. 前侧\nB. 背后\n答案：B') })
  await frame.getByRole('button', { name: /保存并练习/ }).click()
  await button('开始作答').click()
  const answer = frame.locator('.choice-grid button').filter({ hasText: '背后' })
  await answer.click()
  await expect(answer).toHaveAttribute('aria-pressed', 'true')
  const stored = () => frame.locator('html').evaluate(async () => {
    const name = (await indexedDB.databases()).find((db) => db.name.endsWith('review-practice-drafts'))?.name
    const db = await new Promise((resolve, reject) => { const open = indexedDB.open(name); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error) })
    const draft = await new Promise((resolve) => { const get = db.transaction('drafts').objectStore('drafts').get('active'); get.onsuccess = () => resolve(get.result) })
    db.close()
    return Object.values(draft?.answers ?? {})
  })
  await expect.poll(stored).toEqual(['B'])

  await page.reload()
  await choose({ name: '布光测验.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(PIXEL.split(',')[1], 'base64') })
  await expect(frame.getByRole('heading', { name: '识别出 3 道题' })).toBeVisible({ timeout: 15_000 })

  await button('确认并开始练习').click()
  await button('回到没交卷的一轮').click()
  const quiz = frame.locator('.quiz-page')
  await expect(quiz.getByRole('heading', { level: 2 })).toHaveText(/主光通常|轮廓光放/)
  await expect(answer).toHaveAttribute('aria-pressed', 'true')
})

test('files let go anywhere on a page with 「导入文件」 are imported', async ({ page }) => {
  await visit(page)
  await openStudySection(page, 'quiz')
  const frame = page.frameLocator('iframe[title="学习工作台"]')
  await expect(frame.getByRole('button', { name: /^导入(文件|资料)$/ }).first()).toBeVisible()
  await frame.getByRole('heading', { level: 1 }).evaluate((heading) => {
    const files = new DataTransfer()
    files.items.add(new File(['一、选择题\n1. 主光通常放在哪一侧？\nA. 前侧\nB. 背后\n答案：A'], '布光.txt', { type: 'text/plain' }))
    for (const type of ['dragover', 'drop']) heading.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: files }))
  })
  await expect(frame.locator('.question-editor')).toHaveCount(1)
})
