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
        revision: hash(data), updatedAt: Date.now(), knowledgeCount: archive.studySet.knowledge?.length ?? 0 }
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
  await button(page, '学习巩固').click()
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
    await button(phone, '学习巩固').click()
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
    await button(phone, '学习巩固').click()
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
    await button(phone, '学习巩固').click()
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
  await button(page, '学习巩固').click()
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

test('an open narrow phone library can refresh and practice an existing bank after desktop opts in', async ({ page, browser }) => {
  const service = account()
  const desktop = await open(page, service)
  await page.getByRole('checkbox', { name: 'AI 自动修复' }).uncheck()
  await page.locator('.study-chat__composer input[type=file]').setInputFiles(fixture)
  await sync(page).uncheck()
  await button(page, '发送').click()
  await expect(page.locator('.study-chat__result')).toContainText('已整理 1 道题')
  await button(page, '我的题库').click()
  await expect(desktop.locator('.account-banks')).toContainText('1 套题库仅存本机')

  const phone = await browser.newPage({ viewport: { width: 320, height: 680 } })
  try {
    const mobile = await open(phone, service)
    await expect(button(phone, '我的题库')).toBeInViewport()
    await button(phone, '我的题库').click()
    await expect(mobile.locator('.library-empty')).toContainText('同步到账号')
    await expect(button(mobile, '刷新题库')).toBeEnabled()
    expect(service.state.puts).toHaveLength(0)
    const desktopRow = desktop.locator('.library-bank')
    await button(desktopRow, '同步到账号').click()
    await expect(desktopRow).toContainText('已同步')
    await button(mobile, '刷新题库').click()
    const phoneRow = mobile.locator('.library-bank')
    await expect(phoneRow).toContainText('账号题库')
    expect(service.state.reads).toBe(0)
    await button(phoneRow, '练习').click()
    await expect(button(mobile, '开始作答')).toBeVisible()
    expect(service.state.reads).toBe(1)
    expect(service.state.puts).toHaveLength(1)
  } finally { await phone.close() }
})

async function bankForKnowledge(page, service, count) {
  const frame = await open(page, service)
  await button(page, '我的题库').click()
  const questions = Array.from({ length: count }, (_, i) => ({
    id: 'original-' + (i + 1), stem: '题干' + (i + 1), type: 'short', answer: '原答案', enabled: true,
  }))
  questions.push({ id: 'disabled', stem: '已忽略', type: 'short', answer: '忽略', enabled: false })
  const archive = { format: 'frameseek-study-bank', version: 1, exportedAt: 1, assets: [],
    studySet: { title: '整库归纳', sourceFile: '归纳.docx', questions } }
  await frame.locator('.library-page .page-head input[type=file]').setInputFiles({
    name: '复习.frameseek.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)),
  })
  await expect(frame.locator('.page-head')).toContainText('已同步')
  return frame
}

function linked(rows, id = 'k', title = '复习重点') {
  return { knowledge: [{ id, title, chapter: '第一章', summary: '要点', keyPoints: ['要点'], terms: [],
    importance: 2, related: [], prerequisites: [] }],
    questionLinks: Object.fromEntries(rows.map(q => [q.id, [id]])) }
}

test('full bank knowledge checkpoints, resumes after reload, merges and syncs one complete graph', async ({ page, browser }) => {
  const service = account()
  const desktop = await bankForKnowledge(page, service, 125)
  const calls = []
  let resume
  const gate = new Promise(resolve => { resume = resolve })
  await page.route('**/api/study/recall/api/ai/knowledge', async route => {
    const { questions, knownTitles } = route.request().postDataJSON()
    expect(route.request().headers()['x-study-scope']).toBe(scope)
    expect(questions.length).toBeLessThanOrEqual(30)
    calls.push(questions)
    if (calls.length === 1) await gate
    else expect(knownTitles).toContain('复习重点')
    const id = 'k' + calls.length
    const result = linked(questions, id, calls.length === 5 ? '拓展' : '复习重点')
    if (calls.length === 5) result.titleLinks = { [id]: { prerequisites: ['复习重点'], related: [] } }
    await route.fulfill({ json: result })
  })
  await expect(button(desktop, '归纳知识点')).toContainText('预计调用 AI 5 次')
  await button(desktop, '归纳知识点').click()
  await expect.poll(() => calls.length).toBe(1)
  await button(desktop, '暂停').click()
  resume()
  await expect(button(desktop, '继续归纳')).toContainText('30 / 125')
  expect((await localBanks(desktop))[0].knowledge).toBeUndefined()
  expect(service.state.puts).toHaveLength(1)
  await page.reload()
  await button(page, '学习巩固').click()
  await button(page, '我的题库').click()
  await desktop.locator('.library-bank [title="查看题目"]').click()
  await expect(button(desktop, '继续归纳')).toContainText('预计调用 AI 4 次')
  expect(calls).toHaveLength(1)
  await button(desktop, '继续归纳').click()
  await expect(desktop.locator('.map-overview')).toContainText('2 个知识点')
  await expect.poll(() => service.state.puts.length).toBe(2)
  expect(calls.map(q => q.length)).toEqual([30, 30, 30, 30, 5])
  expect(calls.flat().map(q => q.stem)).toEqual(Array.from({ length: 125 }, (_, i) => '题干' + (i + 1)))
  const final = service.state.puts[1].studySet
  expect(final.knowledge[1].prerequisites).toEqual([final.knowledge[0].id])
  expect(final.questions.slice(0, 120).every(q => q.knowledgeIds?.[0] === final.knowledge[0].id)).toBe(true)
  expect(final.questions[124].knowledgeIds).toEqual([final.knowledge[1].id])
  expect(final.questions[125].knowledgeIds).toBeUndefined()
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } })
  try {
    const mobile = await open(phone, service)
    await button(phone, '我的题库').click()
    await expect(mobile.locator('.library-bank')).toContainText('2 个知识点')
    await button(mobile.locator('.library-bank'), '更多操作').click()
    await button(mobile.locator('.library-bank'), '背诵').click()
    await expect.poll(() => localCount(mobile)).toBe(1)
    const [copy] = await localBanks(mobile)
    expect(copy.knowledge).toEqual(final.knowledge)
    expect(copy.questions[124].knowledgeIds).toEqual(final.questions[124].knowledgeIds)
  } finally { await phone.close() }
})

test('a partial model response and a quota error preserve valid links and never re-send completed questions', async ({ page }) => {
  const service = account()
  const desktop = await bankForKnowledge(page, service, 31)
  const calls = []
  await page.route('**/api/study/recall/api/ai/knowledge', async route => {
    const { questions } = route.request().postDataJSON()
    calls.push(questions.map(q => q.stem))
    if (calls.length === 3) return route.fulfill({ status: 429, json: { detail: '本日额度已用完' } })
    const data = linked(calls.length === 1 ? questions.slice(2) : questions)
    data.questionLinks['another-id'] = ['k']
    await route.fulfill({ json: data })
  })
  await button(desktop, '归纳知识点').click()
  await expect(desktop.getByText(/AI 漏掉了部分题目/)).toBeVisible()
  await expect(button(desktop, '继续归纳')).toContainText('29 / 31')
  await button(desktop, '继续归纳').click()
  await expect(desktop.getByText('本日额度已用完')).toBeVisible()
  await expect(button(desktop, '继续归纳')).toContainText('29 / 31')
  expect(service.state.puts).toHaveLength(1)
  await button(desktop, '继续归纳').click()
  await expect(desktop.locator('.map-overview')).toContainText('1 个知识点')
  expect(calls.map(q => q.length)).toEqual([30, 1, 2, 2])
  expect(calls[1]).toEqual(['题干31'])
  expect(calls[2]).toEqual(['题干1', '题干2'])
  expect(calls[3]).toEqual(calls[2])
  const [final] = await localBanks(desktop)
  expect(final.questions.filter(q => q.knowledgeIds?.length)).toHaveLength(31)
})

test('finishing a multi-batch graph in the background leaves the active quiz on screen', async ({ page }) => {
  const service = account()
  const desktop = await bankForKnowledge(page, service, 31)
  let release
  const gate = new Promise(resolve => { release = resolve })
  const calls = []
  await page.route('**/api/study/recall/api/ai/knowledge', async route => {
    const rows = route.request().postDataJSON().questions
    calls.push(rows.length)
    if (calls.length === 1) await gate
    await route.fulfill({ json: linked(rows) })
  })
  await button(desktop, '归纳知识点').click()
  try {
    await expect.poll(() => calls.length).toBe(1)
    await button(desktop, '保存并练习').click()
    await button(desktop, '开始作答').click()
    await expect(desktop.locator('.quiz-page')).toBeVisible()
  } finally { release() }
  await expect.poll(() => service.state.puts.length).toBe(2)
  expect(service.state.puts[1].studySet.knowledge).toHaveLength(1)
  expect(calls).toEqual([30, 1])
  await expect(desktop.locator('.quiz-page')).toBeVisible()
  await expect(desktop.locator('.map-overview')).not.toBeVisible()
})

for (const total of [30, 61]) {
  test(`${total} questions: a second tab cannot double-charge or lose a concurrent edit`, async ({ page }) => {
    const service = account()
    const first = await bankForKnowledge(page, service, total)
    const calls = []
    let release
    const gate = new Promise(resolve => { release = resolve })
    const send = async route => {
      const rows = route.request().postDataJSON().questions
      calls.push(rows)
      if (calls.length === 1) await gate
      await route.fulfill({ json: linked(rows) })
    }
    await page.route('**/api/study/recall/api/ai/knowledge', send)
    const tab = await page.context().newPage()
    try {
      const second = await open(tab, service)
      await tab.route('**/api/study/recall/api/ai/knowledge', send)
      await button(tab, '我的题库').click()
      await second.locator('.library-bank [title="查看题目"]').click()
      await button(first, '归纳知识点').click()
      await expect.poll(() => calls.length).toBe(1)
      await button(second, '归纳知识点').click()
      await expect(second.getByText(/另一窗口正在归纳/)).toBeVisible()
      expect(calls).toHaveLength(1)
      await second.getByLabel('题干', { exact: true }).first().fill('修改过的第一题')
      await button(second, '保存').click()
      await expect.poll(() => service.state.puts.length).toBe(2)
      release()
      await expect(first.getByText(/此题库在其他窗口有变动/)).toBeVisible()
      const [bank] = await localBanks(first)
      expect(bank.knowledge).toBeUndefined()
      expect(bank.questions[0].stem).toBe('修改过的第一题')
      expect(calls).toHaveLength(1)
      await button(second, '归纳知识点').click()
      await expect(second.locator('.map-overview')).toContainText('1 个知识点')
      expect(calls.map(rows => rows.length)).toEqual(total === 30 ? [30, 30] : [30, 30, 30, 1])
      expect(calls[1][0].stem).toBe('修改过的第一题')
    } finally {
      release()
      await tab.close()
    }
  })
}
