import { createHash } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

const fixture = {
  name: '运算.txt', mimeType: 'text/plain',
  buffer: Buffer.from('一、选择题\n1. 三加二等于几？\nA. 5\nB. 6\n答案：A'),
}
const explanation = 'A（正确）：把三个和两个合起来共五个。\nB（错误）：六比三与二的和多一个。'
const scope = 'account-bank-test'
const button = (root, name) => root.getByRole('button', { name, exact: true })
const sync = root => root.getByRole('checkbox', { name: /同步新题库到账号/ })
const hash = data => createHash('sha256').update(data).digest('hex')

function account() {
  const state = { puts: [], reads: 0, unavailable: false, truncate: false }
  const files = new Map()
  async function handle(route) {
    const req = route.request()
    expect(req.headers()['x-study-scope']).toBe(scope)
    const id = new URL(req.url()).pathname.split('/').at(-1)
    if (id === 'banks') return route.fulfill({ json: { items: [...files.values()].map(f => f.item) } })
    const previous = files.get(id)
    if (req.method() === 'PUT') {
      const data = req.postDataBuffer()
      const archive = JSON.parse(data.toString())
      state.puts.push(archive)
      if (state.unavailable) return route.fulfill({ status: 503, json: { detail: '同步暂不可用' } })
      if (previous) expect(req.headers()['if-match']).toBe('"' + previous.item.revision + '"')
      else expect(req.headers()['if-none-match']).toBe('*')
      const { title, sourceFile, questions, practiceCount } = archive.studySet
      const item = { id, title, sourceFile, practiceCount, questionCount: questions.length,
        types: questions.map(q => q.type), size: data.length, imageCount: archive.assets.length,
        revision: hash(data), updatedAt: Date.now(), knowledgeCount: 0 }
      files.set(id, { item, data })
      return route.fulfill({ json: item })
    }
    expect(req.headers()['if-match']).toBe('"' + previous.item.revision + '"')
    if (req.method() === 'DELETE') {
      files.delete(id)
      return route.fulfill({ json: { removed: true } })
    }
    state.reads++
    return route.fulfill({ body: state.truncate ? Buffer.alloc(previous.data.length) : previous.data })
  }
  return { state, handle }
}

async function open(page, service) {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.publicDemo = true
  mock.member = { name: '题库测试' }
  await mock.install()
  await page.route('**/api/health', route => route.fulfill({ json: {
    ok: true, public: true, user: mock.member, study_scope: scope, study_bank_sync: true,
  } }))
  await page.route(/\/api\/study\/banks(?:\/[^/]+)?$/, service.handle)
  await page.goto('/')
  await button(page, '学习练习').click()
  await expect(page.locator('.study-workspace__notice')).toContainText('同步到当前账号')
  return page.frameLocator('iframe[title="学习工作台"]')
}

async function localBanks(frame) {
  return frame.locator('html').evaluate(async (_, scope) => {
    const read = r => new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
    const db = await read(indexedDB.open('study::' + scope + ':review-slide-tool'))
    try { return await read(db.transaction('studySets').objectStore('studySets').getAll()) }
    finally { db.close() }
  }, scope)
}

const localCount = async frame => (await localBanks(frame)).length

test('saving practice keeps the revision, a real edit syncs, and a failed update never opens old questions silently', async ({ page, browser }) => {
  const service = account()
  const { state } = service
  const desktop = await open(page, service)
  await page.getByRole('checkbox', { name: 'AI 自动修复' }).uncheck()
  await page.locator('.study-chat__composer input[type=file]').setInputFiles(fixture)
  await button(page, '发送').click()
  await expect(page.locator('.study-chat__result')).toContainText('已同步')
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } })
  try {
    const mobile = await open(phone, service)
    await button(phone, '我的题库').click()
    const row = mobile.locator('.library-bank')
    await row.locator('[title="查看题目"]').click()
    const stem = root => root.getByLabel('题干', { exact: true })
    await expect(stem(mobile)).toHaveValue('三加二等于几？')
    const [first] = await localBanks(mobile)
    await button(mobile, '保存并练习').click()
    await expect(button(mobile, '开始作答')).toBeVisible()
    expect((await localBanks(mobile))[0].bankSync).toEqual({ revision: first.bankSync.revision, pending: false })
    await button(page, '我的题库').click()
    await desktop.locator('.library-bank [title="查看题目"]').click()
    await stem(desktop).fill('二加三等于几？')
    await button(desktop, '保存').click()
    await expect.poll(() => state.puts.length).toBe(2)
    expect(state.puts[1].studySet.questions[0].stem).toBe('二加三等于几？')
    await phone.reload()
    await button(phone, '学习练习').click()
    await button(phone, '我的题库').click()
    await expect(row).toContainText('账号有新版')
    state.truncate = true
    await button(row, '练习').click()
    await expect(row.getByRole('alert')).toContainText('不完整')
    await expect(button(row, '打开本机版')).toBeVisible()
    expect((await localBanks(mobile))[0].questions[0].stem).toBe('三加二等于几？')
    await button(row, '打开本机版').click()
    await expect(button(mobile, '开始作答')).toBeVisible()
    state.truncate = false
    await phone.reload()
    await button(phone, '学习练习').click()
    await button(phone, '我的题库').click()
    await expect(row).toContainText('账号有新版')
    await row.locator('[title="查看题目"]').click()
    await expect(stem(mobile)).toHaveValue('二加三等于几？')
    const banks = await localBanks(mobile)
    expect(banks).toHaveLength(1)
    expect(banks[0].id).toBe(first.id)
    expect(banks[0].bankSync.revision).not.toBe(first.bankSync.revision)
    expect(state.puts).toHaveLength(2)
  } finally { await phone.close() }
})

test('one upload after AI finishes, then lazy mobile open, integrity checks and local practice', async ({ page, browser }) => {
  const service = account()
  const { state } = service
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  await open(page, service)
  await page.route('**/api/study/recall/api/ai/answers/explain/batch', async route => {
    const question = route.request().postDataJSON().questions[0]
    await gate
    return route.fulfill({ json: { explanations: { [question.id]: explanation } } })
  })
  await page.locator('.study-chat__composer input[type=file]').setInputFiles(fixture)
  await expect(sync(page)).toBeChecked()
  await button(page, '发送').click()
  await expect(page.locator('.study-chat__reply')).toContainText('AI 正在整理')
  await button(page, '我的题库').click()
  await expect(page.frameLocator('iframe[title="学习工作台"]').getByText('整理后同步')).toBeVisible()
  const tab = await page.context().newPage()
  const other = await open(tab, service)
  await button(tab, '我的题库').click()
  await expect(other.locator('.library-bank')).toContainText('待整理完成')
  await expect(button(other, '同步已保存内容')).toBeEnabled()
  await tab.close()
  expect(state.puts).toHaveLength(0)
  finish()
  await button(page, '返回练习对话').click()
  await expect(page.locator('.study-chat__result')).toContainText('已同步')
  expect(state.puts).toHaveLength(1)
  const archive = state.puts[0]
  expect(archive.studySet.questions[0].explanation).toContain('五个')
  expect(archive.studySet).not.toHaveProperty('sourceAssetId')
  expect(archive.studySet).not.toHaveProperty('bankSync')
  expect(archive.assets).toHaveLength(0)
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
  try {
    const mobile = await open(phone, service)
    await button(phone, '我的题库').click()
    const row = mobile.locator('.library-bank')
    await expect(row).toHaveCount(1)
    await expect(row).toContainText('账号题库')
    expect(await localCount(mobile)).toBe(0)
    expect(state.reads).toBe(0)
    state.truncate = true
    await button(row, '练习').click()
    await expect(row.getByRole('alert')).toContainText('不完整')
    expect(await localCount(mobile)).toBe(0)
    state.truncate = false
    await button(row, '练习').click()
    await expect(button(mobile, '开始作答')).toBeVisible()
    await button(mobile, '开始作答').click()
    await expect(mobile.locator('.quiz-page')).toContainText('三加二等于几')
    await phone.reload()
    await button(phone, '学习练习').click()
    await button(phone, '我的题库').click()
    await expect(row).toHaveCount(1)
    await expect(row).toContainText('已同步')
    expect(await localCount(mobile)).toBe(1)
    await button(row, '练习').click()
    await expect(mobile.locator('.quiz-page')).toBeVisible()
    expect(state.reads).toBe(2)
    expect(state.puts).toHaveLength(1)
  } finally { await phone.close() }
})

test('opt out follows the account, existing banks upload explicitly, retry and removal preserve the local copy', async ({ page }) => {
  const service = account()
  const { state } = service
  const frame = await open(page, service)
  await page.getByRole('checkbox', { name: 'AI 自动修复' }).uncheck()
  await page.locator('.study-chat__composer input[type=file]').setInputFiles(fixture)
  await sync(page).uncheck()
  await button(page, '发送').click()
  await expect(page.locator('.study-chat__result')).toContainText('已整理 1 道题')
  await page.reload()
  await button(page, '学习练习').click()
  await button(page, '我的题库').click()
  await expect(sync(frame)).not.toBeChecked()
  const row = frame.locator('.library-bank')
  await expect(row).toContainText('仅本机')
  await sync(frame).check()
  expect(state.puts).toHaveLength(0)
  state.unavailable = true
  await button(row, '同步到账号').click()
  await expect(row.getByRole('alert')).toContainText('暂不可用')
  expect(await localCount(frame)).toBe(1)
  state.unavailable = false
  await page.frames().find(f => f.url().includes('/study/')).evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(row).toContainText('已同步')
  expect(state.puts).toHaveLength(2)
  expect(state.puts[1]).toEqual(state.puts[0])
  await button(row, '管理同步').click()
  await frame.getByRole('dialog', { name: '管理同步' }).getByRole('button', { name: '移除账号副本' }).click()
  await expect(row).toContainText('仅本机')
  expect(await localCount(frame)).toBe(1)
  await button(row, '练习').click()
  await expect(button(frame, '开始作答')).toBeVisible()
  expect(state.reads).toBe(0)
  expect(state.puts).toHaveLength(2)
})
