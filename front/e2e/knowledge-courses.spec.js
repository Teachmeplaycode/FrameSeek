import { expect, test } from '@playwright/test'
import { openStudySection } from './study-nav.js'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { MockApi } from './mock-api.js'

const { createLibrary } = createRequire(import.meta.url)('../../desktop/src/library.js')

for (const [action, change] of [['关联概念', '撤权'], ['关联概念', '改版'], ['用笔记出题', '改版']]) {
  test(`课程${action}时切出窗口，${change}后不沿用旧选择`, async ({ page }) => {
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.addInitScript(() => {
      localStorage.setItem('zhenxun.guide.v1', '1')
      localStorage.setItem('frameseek.knowledge.v1', JSON.stringify([{
        id: 'course', name: '操作系统', documents: [{ rootId: 'root', documentId: 'doc' }],
      }]))
      window.frameSeekDesktop = { library: {
        listRoots: async () => window.revoked ? [] : [{ id: 'root', name: '笔记' }],
        readById: async (rootId, documentId) => ({
          rootId, documentId, path: window.renamed ? '新名称.md' : '内存.md', revision: window.revised ? 'v2' : 'v1',
          text: '# FIFO\n\n' + (window.revised ? '新版本' : '原版本') + '\n\n# LRU',
        }),
      } }
    })
    await new MockApi(page).install()
    await page.goto('/')
    const button = name => page.getByRole('button', { name, exact: true })
    await openStudySection(page, 'knowledge')
    await button(action).click()
    const dialog = page.getByRole('dialog', { name: action })
    await expect(dialog).toBeVisible()
    if (action === '用笔记出题') await dialog.getByRole('checkbox').check()
    await page.evaluate(() => {
      window.renamed = true
      window.dispatchEvent(new Event('focus'))
    })
    await expect(page.locator('.kw')).toContainText('新名称.md')
    await expect(dialog).toBeVisible()
    if (action === '用笔记出题') await expect(dialog.getByRole('checkbox')).toBeChecked()
    await page.evaluate(change => {
      window.revoked = change === '撤权'
      window.revised = change === '改版'
      window.dispatchEvent(new Event('focus'))
    }, change)
    await expect(dialog).toBeHidden()
    expect(errors).toEqual([])
    await expect(page.getByRole('alert')).toHaveText('课程资料已变化，请重新选择。')
    await expect(page.locator('.kw')).toContainText(change === '撤权' ? '部分笔记已移除或未授权' : '新版本')
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('frameseek.knowledge.v1'))[0].links ?? [])).toEqual([])
    await expect(page.locator('.kw')).not.toContainText('原版本')
  })
}

test('从目录建课、跨课引用、视频定位、笔记回跳与撤权', async ({ page }) => {
  const base = await mkdtemp(path.join(tmpdir(), 'fs-knowledge-'))
  const root = path.join(base, '操作系统')
  const text = '# 存储管理\r\n\r\n📖 每个进程都有独立的页表。\r\n\r\n[[例题/置换]]\r\n[视频](frameseek://video/job1?ms=12500)'
  let roots = []
  try {
    await mkdir(path.join(root, '例题'), { recursive: true })
    await writeFile(path.join(root, '内存.md'), text)
    await writeFile(path.join(root, '例题/置换.md'), '# 页面置换\n\n优先淘汰最近最久未使用的页面。')
    const library = createLibrary({
      readRoots: () => structuredClone(roots), storeRoots: v => { roots = structuredClone(v) },
      pickDirectories: async () => [root],
    })
    await library.pickRoots()
    await page.exposeFunction('libraryRequest', (method, args) => library[method](...args))
    await page.addInitScript(actions => {
      localStorage.setItem('zhenxun.guide.v1', '1')
      window.frameSeekDesktop = { library: Object.fromEntries(actions.map(method =>
        [method, (...args) => window.libraryRequest(method, args)])) }
    }, Object.keys(library))
    const mock = new MockApi(page)
    mock.addSession('job1', { title: '虚拟内存实例' })
    await mock.install()
    await page.goto('/')
    const button = name => page.getByRole('button', { name, exact: true })
    const dialog = page.getByRole('dialog')
    await openStudySection(page, 'knowledge')
    await button('从目录建立').click()
    await dialog.getByLabel('课程名称').fill('操作系统')
    await button('确定').click()
    await expect(page.getByRole('heading', { name: '存储管理' })).toBeVisible()
    await button('关联概念').click()
    await button('确定').click()
    await expect(page.getByText('手动关联')).toBeVisible()
    await button('添加资料').click()
    await dialog.getByRole('button', { name: '视频' }).click()
    await dialog.getByLabel('定位时间（秒）').fill('1150')
    await button('确定').click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await dialog.getByLabel('定位时间（秒）').fill('18')
    await button('确定').click()
    await expect(button('资料 3')).toBeVisible()
    await expect(page.getByText('原文链接')).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('knowledge-desktop.png') })
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(button('回看 00:12')).toBeVisible()
    expect(await page.locator('.kw').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: test.info().outputPath('knowledge-mobile.png') })
    await page.setViewportSize({ width: 1440, height: 960 })
    await button('回看 00:12').click()
    await expect(page.getByRole('dialog', { name: '回看视频片段' })).toBeVisible()
    await page.keyboard.press('Escape')
    await button('新建课程').click()
    await dialog.getByLabel('课程名称').fill('第二门课')
    await button('确定').click()
    await button('添加资料').click()
    await dialog.getByRole('checkbox', { name: '内存.md' }).check()
    await button('确定').click()
    await button('资料 1').click()
    await page.getByRole('button', { name: /移除引用.*内存/ }).click()
    await expect(button('资料 0')).toBeVisible()
    expect(await readFile(path.join(root, '内存.md'), 'utf8')).toBe(text)
    await button('撤销').click()
    await page.getByLabel('切换课程').selectOption({ label: '操作系统' })
    await page.getByRole('button', { name: /内存.md.*每个进程/ }).click()
    await expect.poll(() => page.locator('.lib-source').evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)))
      .toBe('📖 每个进程都有独立的页表。')
    await library.forgetRoot(roots[0].id)
    await openStudySection(page, 'knowledge')
    await expect(page.getByText(/部分笔记已移除或未授权/)).toBeVisible()
    await expect(page.locator('.kw')).not.toContainText('页表')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('只读索引只提取当前账号未解决的错题和对应出处', async ({ page }) => {
  await new MockApi(page).install()
  await page.goto('/')
  const result = await page.evaluate(async () => {
    const { listNoteMistakes, readRecall } = await import('/src/library/knowledge/recall.js')
    const api = { hosted: true, scope: 'test-a', listRoots: async () => [] }
    const stored = await new Promise((resolve, reject) => {
      const req = indexedDB.open('study::test-a:review-slide-tool', 5)
      req.onupgradeneeded = () => {
        for (const name of ['studySets', 'mistakes', 'knowledgeStats', 'reviewStats']) req.result.createObjectStore(name, { keyPath: 'id' })
      }
      req.onerror = () => reject(req.error)
      req.onsuccess = () => resolve(req.result)
    })
    const tx = stored.transaction(['studySets', 'mistakes'], 'readwrite')
    const questions = ['a', 'b', 'c'].map(id => ({
      id, enabled: true, stem: 'hidden', answer: 'hidden', noteSource: {
        rootId: 'r', documentId: 'd', revision: 'v1', ranges: [[0, 5]], studyScope: id === 'c' ? 'test-b' : 'test-a',
      },
    }))
    tx.objectStore('studySets').put({ id: 'bank', title: '练习', questions })
    for (const { id } of questions) tx.objectStore('mistakes').put({
      id, studySetId: 'bank', questionId: id, resolved: id === 'b', lastWrongAt: 10, wrongCount: 1, lastAnswer: 'hidden',
    })
    await new Promise(resolve => { tx.oncomplete = resolve })
    stored.close()
    return [await listNoteMistakes(api), await readRecall({ ...api, scope: 'test-b' }), await readRecall(api)]
  })
  expect(result[0]).toHaveLength(1)
  expect(result[0][0]).toMatchObject({ setId: 'bank', questionId: 'a', noteSource: { documentId: 'd' } })
  expect(result[1]).toEqual([])
  expect(JSON.stringify(result)).not.toContain('hidden')
})

test('课程图谱通过现有学习工作台定位指定原题与错题，保留以前的题库图谱入口', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('zhenxun.guide.v1', '1')
    window.frameSeekDesktop = { library: { listRoots: async () => [] } }
  })
  await new MockApi(page).install()
  await page.goto('/')
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('review-slide-tool', 5)
    request.onupgradeneeded = () => {
      for (const table of ['studySets', 'attempts', 'reviewStats', 'knowledgeStats', 'assets', 'mistakes', 'snapshots']) {
        const store = request.result.createObjectStore(table, { keyPath: 'id' })
        if (table !== 'studySets') store.createIndex('studySetId', 'studySetId')
        if (table === 'attempts') store.createIndex('createdAt', 'createdAt')
        if (table === 'reviewStats' || table === 'studySets') store.createIndex('updatedAt', 'updatedAt')
      }
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction(['studySets', 'reviewStats', 'mistakes'], 'readwrite')
      const time = Date.now()
      const row = { id: 'set::q4', studySetId: 'set', questionId: 'q4', wrongCount: 1, correctStreak: 0, lastStatus: 'wrong', lastScore: 0 }
      tx.objectStore('studySets').put({
        id: 'set', title: '操作系统练习', sourceFile: '系统.md', createdAt: time, updatedAt: time,
        knowledge: [{ id: 'memory', title: '内存回收', chapter: '内存', summary: '复习', terms: [], keyPoints: [],
          importance: 2, prerequisites: [], related: [] }],
        questions: [1, 2, 3, 4].map(i => ({
          id: 'q' + i, type: 'choice', stem: '第 ' + i + ' 组页面采用哪种置换算法？', answer: 'A',
          options: [{ label: 'A', text: 'LRU' }, { label: 'B', text: 'FIFO' }], knowledgeIds: i === 4 ? ['memory'] : [],
          raw: '', warnings: [], enabled: true, confidence: 1,
        })),
      })
      tx.objectStore('reviewStats').put({ ...row, attempts: 1, correctCount: 0, reviewCount: 0, lastAttemptAt: time, updatedAt: time })
      tx.objectStore('mistakes').put({ ...row, firstWrongAt: time, lastWrongAt: time, lastAnswer: 'B', resolved: false, note: '' })
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
  }))
  const button = name => page.getByRole('button', { name, exact: true })
  const embed = page.frameLocator('iframe[title="学习工作台"]')
  await openStudySection(page, 'knowledge')
  await button('新建课程').click()
  await page.getByRole('dialog').getByLabel('课程名称').fill('操作系统')
  await button('确定').click()
  await button('添加资料').click()
  await page.getByRole('dialog').getByRole('button', { name: '题库' }).click()
  await page.getByRole('checkbox', { name: '操作系统练习' }).check()
  await button('确定').click()
  await expect(page.getByRole('heading', { name: '内存回收' })).toBeVisible()
  await expect(page.locator('.kw-detail progress')).toHaveAttribute('value', '0.25')
  await button('原题').click()
  await expect(embed.locator('[data-jump-id="q4"]')).toHaveClass(/active/)
  await openStudySection(page, 'knowledge')
  await button('错题').click()
  await expect(embed.locator('#mistake-q4')).toContainText('第 4 组页面')
  await openStudySection(page, 'knowledge')
  await button('课程操作').click()
  await page.getByRole('menuitem', { name: '题库图谱' }).click()
  await expect(embed.getByRole('button', { name: '知识图谱', exact: true })).toBeVisible()
})
