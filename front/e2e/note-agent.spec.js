import { expect, test } from '@playwright/test'
import { openStudySection } from './study-nav.js'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { MockApi } from './mock-api.js'

const original = '# 自然观察\n\n## 水鸟\n\n湖边的白鹭。\n\n## 水鸟\n\n起飞了。'
const button = (page, name) => page.getByRole('button', { name, exact: true })

async function hosted(page, text = original) {
  const api = new MockApi(page)
  api.publicDemo = true
  await api.install()
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const docs = [{ rootId: 'birds', documentId: 'a', path: '野外.md', text, revision: 'v1' }]
  const account = { scope: 'observer' }
  const calls = []
  await page.route('**/api/health', route => route.fulfill({ json: {
    ok: true, public: true, user: { name: '观察员' }, study_scope: account.scope, library_enabled: true,
  } }))
  await page.route('**/api/learning/note-agent', route => {
    const request = route.request()
    expect(request.headers()['x-study-scope']).toBe('observer')
    calls.push(request.postDataJSON())
    return route.fulfill({ json: { name: 'replace_text', args: { before: '白鹭', after: '灰鹭' } } })
  })
  await page.route('**/api/library/*', route => {
    const request = route.request()
    const method = request.url().split('/').pop()
    const { args } = request.postDataJSON()
    const doc = docs.at(-1)
    const respond = json => route.fulfill({ json })
    if (request.headers()['x-study-scope'] !== account.scope) {
      return route.fulfill({ status: 409, json: { detail: 'ACCOUNT_CHANGED 账号已切换' } })
    }
    if (account.scope !== 'observer') return respond([])
    switch (method) {
      case 'listRoots': return respond([{ id: 'birds', name: '目录' }])
      case 'list': return respond([{ kind: 'file', path: doc.path, name: doc.path, editable: true, guard: doc.revision }])
      case 'read': case 'readById': return respond(doc)
      case 'save':
        expect(args[3]).toBe(doc.revision)
        docs.push({ ...doc, revision: 'v' + (docs.length + 1), text: args[2] })
        return respond(docs.at(-1))
      default: throw new Error('Unexpected method ' + method)
    }
  })
  await page.goto('/')
  await button(page, '笔记').click()
  await button(page, '野外.md').click()
  await expect(page.getByRole('article')).toBeVisible()
  return { calls, docs, account }
}

const capture = async (page, name) => {
  if (process.env.NOTE_AGENT_PROOF) await page.screenshot({ path: process.env.NOTE_AGENT_PROOF + '/' + name + '.png' })
}

test('AI receives only the instruction. Preview, cancel, commit, undo and stale version refusal', async ({ page }) => {
  const { calls, docs } = await hosted(page)
  await button(page, '笔记助手').click()
  const assistant = page.getByRole('dialog', { name: '笔记助手' })
  const instruction = '白鹭改为灰鹭'
  await assistant.getByLabel('描述一个操作').fill(instruction)
  await button(assistant, '继续').click()
  await expect(assistant).toContainText('修改预览')
  expect(calls).toEqual([{ instruction, has_note: true, has_video: false }])
  await capture(page, 'agent-confirm')
  await button(assistant, '取消').click()
  expect(docs).toHaveLength(1)
  await button(assistant, '继续').click()
  await button(assistant, '确认保存').click()
  await expect(page.getByRole('article')).toContainText('湖边的灰鹭')
  await assistant.getByRole('button', { name: /撤销上次修改/ }).click()
  await expect(page.getByRole('article')).toContainText('湖边的白鹭')
  await button(assistant, '继续').click()
  await expect(assistant).toContainText('修改预览')
  docs.push({ ...docs.at(-1), text: '其他窗口的修改', revision: 'external' })
  await button(assistant, '确认保存').click()
  await expect(assistant.getByRole('alert')).toContainText('已变化')
  expect(docs).toHaveLength(4)
  expect(docs.at(-1).text).toBe('其他窗口的修改')
})

test('manual heading selection targets the second repeated heading; selected practice stays staged', async ({ page }) => {
  const { calls } = await hosted(page)
  const assistant = page.getByRole('dialog', { name: '笔记助手' })
  await button(page, '笔记助手').click()
  await assistant.getByLabel('助手工具').selectOption('locate_heading')
  await assistant.getByLabel('章节标题').fill('水鸟')
  await button(assistant, '继续').click()
  await button(assistant, '在导图中定位').nth(1).click()
  await expect(button(page, '思维导图')).toHaveAttribute('aria-pressed', 'true')
  await button(page, '笔记助手').click()
  await assistant.getByLabel('助手工具').selectOption('practice_section')
  await assistant.getByLabel(/章节标题/).fill('水鸟')
  await button(assistant, '继续').click()
  await button(assistant, '去出题').nth(1).click()
  await expect(page.locator('.study-chat__attachment')).toContainText('助手选段')
  expect(calls).toEqual([])
})

test('embed templates edit and save a connected canvas, preserve quiz results and support retry', async ({ page }) => {
  const { calls, docs } = await hosted(page, '# 观察记录')
  const insert = async name => {
    await button(page, '更多操作').click()
    await page.getByRole('menuitem', { name: '插入画布或练习' }).click()
    await button(page.getByRole('dialog'), name).click()
  }
  await insert('画布')
  await page.getByLabel('卡片 1', { exact: true }).fill('观察')
  await button(page, '卡片').click()
  await page.getByLabel('卡片 2', { exact: true }).fill('记录')
  await button(page, '连线').first().click()
  await button(page, '连线').last().click()
  await expect(page.locator('.ne-board line')).toHaveCount(1)
  await insert('随堂练习')
  await expect(button(page, '提交答案')).toBeDisabled()
  await button(page, '编辑题目').click()
  await page.getByLabel('题干', { exact: true }).fill('候鸟迁徙与什么有关？')
  await button(page, '应用到草稿').click()
  await button(page, '保存文件').click()
  await expect(button(page, '笔记助手')).toBeEnabled()
  await expect(page.locator('.ne-board line')).toHaveCount(1)
  expect(docs.at(-1).text).toContain('候鸟迁徙与什么有关？')
  await page.getByLabel('鸟巢的形状').check()
  await button(page, '提交答案').click()
  await expect(page.getByText('已答 1 次', { exact: false })).toBeVisible()
  await button(page, '阅读').click()
  await expect(page.getByText('已答 1 次', { exact: false })).toBeVisible()
  await button(page, '再答一次').click()
  await page.getByLabel('日照和季节变化').check()
  await button(page, '提交答案').click()
  await expect(page.getByText('回答正确')).toBeVisible()
  await expect(page.getByText('已答 2 次', { exact: false })).toBeVisible()
  await capture(page, 'agent-quiz-canvas')
  expect(calls).toEqual([])
  expect(docs).toHaveLength(2)
})

test('a fenced code block offers only its exact source as practice material', async ({ page }) => {
  const { calls } = await hosted(page, '不应进入\n\n```js\nalert(1)\n```\n\n不要包含')
  await button(page, '按代码出题').click()
  await expect(page.locator('.study-chat__attachment')).toContainText('18 字')
  expect(calls).toEqual([])
})

test('single-question retry opens the real scoped Recall quiz without exposing the answer to AI', async ({ page }) => {
  const { calls } = await hosted(page)
  await openStudySection(page, 'practice')
  const dbName = 'study::observer:review-slide-tool'
  await expect.poll(() => page.evaluate(async name => (await indexedDB.databases()).some(item => item.name === name), dbName)).toBe(true)
  await page.evaluate(async name => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(name)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const tx = db.transaction(['studySets', 'mistakes'], 'readwrite')
    const now = Date.now()
    const stem = '湖边观察到哪种鸟？'
    const question = {
      id: 'birds-q', type: 'choice', stem, raw: stem, enabled: true, confidence: 1, warnings: [],
      options: [{ label: 'A', text: '白鹭' }, { label: 'B', text: '灰鹭' }],
      answer: 'A', explanation: '依据观察记录。', knowledgeIds: [],
      noteSource: { studyScope: 'observer', rootId: 'birds', documentId: 'a', revision: 'v1', ranges: [[0, 5]] },
    }
    tx.objectStore('studySets').put({
      id: 'set-birds', title: '鸟类练习', sourceFile: '野外.md', createdAt: now, updatedAt: now,
      questions: [question, { ...question, id: 'other-q', stem: '不需要再练的题目' }], knowledge: [],
    })
    tx.objectStore('mistakes').put({
      id: 'set-birds::birds-q', studySetId: 'set-birds', questionId: 'birds-q', resolved: false, wrongCount: 1,
      lastWrongAt: now, firstWrongAt: now, lastAnswer: 'B', lastStatus: 'wrong', lastScore: 0, correctStreak: 0,
    })
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve
      tx.onabort = () => reject(tx.error)
    })
    db.close()
  }, dbName)
  await button(page, '笔记').click()
  await button(page, '笔记助手').click()
  const assistant = page.getByRole('dialog', { name: '笔记助手' })
  await assistant.getByLabel('助手工具').selectOption('retry_mistakes')
  await button(assistant, '继续').click()
  await expect(assistant).toContainText('鸟类练习 · 错 1 次')
  await capture(page, 'agent-retry')
  await button(assistant, '再练').click()
  const quiz = page.frameLocator('iframe[title="学习工作台"]').locator('.quiz-page')
  await expect(quiz).toContainText('湖边观察到哪种鸟？')
  await expect(quiz).not.toContainText('不需要再练的题目')
  await capture(page, 'agent-retry-target')
  expect(calls).toEqual([])
})

test('switching accounts between preview and confirmation invalidates the original tab', async ({ page }) => {
  const { account, docs } = await hosted(page)
  await button(page, '笔记助手').click()
  const assistant = page.getByRole('dialog', { name: '笔记助手' })
  await assistant.getByLabel('助手工具').selectOption('append_note')
  await assistant.getByLabel('追加文字').fill('旧账号的测试内容')
  await button(assistant, '继续').click()
  await expect(assistant).toContainText('修改预览')
  account.scope = 'another'
  await button(assistant, '确认保存').click()
  await expect(assistant).toHaveCount(0)
  await expect(button(page, '野外.md')).toHaveCount(0)
  expect(docs).toHaveLength(1)
})

test('offline desktop adapter preserves file identity across batch move, undo, and standalone canvas editing', async ({ page }) => {
  const { createLibrary } = createRequire(import.meta.url)('../../desktop/src/library.js')
  const base = await mkdtemp(join(tmpdir(), 'frameseek-assistant-'))
  try {
    const directory = join(base, '野外')
    await mkdir(join(directory, '归档'), { recursive: true })
    await writeFile(join(directory, '当天.md'), original)
    await writeFile(join(directory, '清单.md'), '湖边的白鹭')
    await writeFile(join(directory, '记录.canvas'), '{"nodes":[],"edges":[]}')
    let roots = []
    const api = createLibrary({
      readRoots: () => structuredClone(roots),
      storeRoots: value => { roots = structuredClone(value) },
      pickDirectories: async () => [directory],
    })
    await page.exposeFunction('notesInvoke', (name, args) => api[name](...args))
    await page.addInitScript(methods => {
      localStorage.setItem('zhenxun.guide.v1', '1')
      window.frameSeekDesktop = { library: Object.fromEntries(methods.map(key => [key, (...args) => window.notesInvoke(key, args)])) }
    }, Object.keys(api))
    await new MockApi(page).install()
    await page.goto('/')
    await button(page, '笔记').click()
    await button(page, '打开文件夹').click()
    await button(page, '当天.md').click()
    await expect(page.getByRole('article')).toContainText('水鸟')
    await page.context().setOffline(true)
    const file = await api.read(roots[0].id, '当天.md')
    await button(page, '笔记助手').click()
    const assistant = page.getByRole('dialog', { name: '笔记助手' })
    await assistant.getByLabel('助手工具').selectOption('batch_move')
    await assistant.getByLabel('关键词').fill('白鹭')
    await assistant.getByLabel(/目标文件夹/).fill('归档')
    await button(assistant, '继续').click()
    await expect(assistant).toContainText('已选 2 篇')
    await capture(page, 'agent-desktop-move')
    expect(await readFile(join(directory, '当天.md'), 'utf8')).toBe(original)
    await button(assistant, '确认移动').click()
    await expect(assistant).toContainText('已移动 2 篇')
    expect((await api.readById(file.rootId, file.documentId)).path).toBe('归档/当天.md')
    await assistant.getByRole('button', { name: /撤销上次移动/ }).click()
    await expect(assistant).toContainText('已撤销上次修改')
    expect(await api.readById(file.rootId, file.documentId)).toEqual(file)
    await button(assistant, '关闭助手').click()
    await button(page, '记录.canvas').click()
    await button(page, '卡片').click()
    await page.getByLabel('卡片 1', { exact: true }).fill('记录鸟类的种类')
    await page.getByRole('button', { name: '移动卡片 1' }).press('ArrowRight')
    await button(page, '保存文件').click()
    await expect(button(page, '笔记助手')).toBeEnabled()
    const saved = JSON.parse(await readFile(join(directory, '记录.canvas'), 'utf8'))
    expect(saved.nodes[0]).toMatchObject({ type: 'text', text: '记录鸟类的种类', x: 10 })
  } finally {
    await page.context().setOffline(false)
    await rm(base, { recursive: true, force: true })
  }
})

test('closing a pending AI request discards any late response', async ({ page }) => {
  const { docs } = await hosted(page)
  let release
  const wait = new Promise(resolve => { release = resolve })
  await page.route('**/api/learning/note-agent', async route => {
    await wait
    await route.fulfill({ json: { name: 'append_note', args: { text: '迟到的结果' } } })
  })
  await button(page, '笔记助手').click()
  const assistant = page.getByRole('dialog', { name: '笔记助手' })
  await assistant.getByLabel('描述一个操作').fill('追加一条记录')
  const request = page.waitForRequest('**/api/learning/note-agent')
  await button(assistant, '继续').click()
  await request
  await button(assistant, '关闭助手').click()
  await expect(assistant).toHaveCount(0)
  release()
  await button(page, '笔记助手').click()
  await expect(assistant).not.toContainText('迟到的结果')
  expect(docs).toHaveLength(1)
})

test('inserting a canvas while editing a paragraph preserves all later paragraphs', async ({ page }) => {
  const { docs } = await hosted(page, '第一段\n\n第二段不能丢失')
  await button(page, '即时编辑').click()
  await button(page, '编辑第 1 段').click()
  const textarea = page.getByLabel('笔记源码')
  await textarea.fill('首段已修改')
  await button(page, '更多操作').click()
  await page.getByRole('menuitem', { name: '插入画布或练习' }).click()
  await button(page, '画布').click()
  await expect(textarea).toHaveCount(0)
  await button(page, '编辑第 1 段').click()
  await expect(textarea).toHaveValue('首段已修改')
  await textarea.fill('再次修改')
  await button(page, '完成本段').click()
  await button(page, '保存文件').click()
  await expect.poll(() => docs.at(-1).text).toContain('再次修改\n\n第二段不能丢失\n\n' + String.fromCharCode(96).repeat(3) + 'frameseek-canvas')
})
