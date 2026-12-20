import { expect, test } from '@playwright/test'
import { openStudySection } from './study-nav.js'
import { copyFile, mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { MockApi } from './mock-api.js'

const { createLibrary } = createRequire(import.meta.url)('../../desktop/src/library.js')

// Real disposable directories, history and IndexedDB. Only the native picker,
// video fixture and AI response are supplied by the test.
test('rename → select a diagram and code → answer incorrectly → revisit the original and latest notes', async ({ page }, info) => {
  const base = await mkdtemp(path.join(tmpdir(), 'frameseek-study-roundtrip-'))
  const dirs = ['课堂', '复习'].map(group => path.join(base, group, '操作系统'))
  const [first, second] = dirs.map(dir => path.join(dir, '缓存.md'))
  const renamed = path.join(dirs[0], '缓存策略.md')
  const source = 'def evict(order):\n    return order[0]\n'
  const diagram = '<svg xmlns="http://www.w3.org/2000/svg" width="468" height="112">' +
    '<rect width="468" height="112" fill="#eff5f8"/>' +
    [2, 3, 1].map((number, i) => `<rect x="${i * 148 + 18}" y="16" width="136" height="80" fill="${i ? '#abe2dc' : '#246056'}" rx="8"/><text x="${i * 148 + 86}" y="65" font-family="sans-serif" font-size="27" text-anchor="middle" fill="${i ? '#173f3c' : '#ffffff'}">${number}</text>`).join('') + '</svg>'
  const section = [
    '## LRU 缓存替换', '容量 $C=3$。从左到右依次为最久未访问到最近访问的页面。',
    '![缓存队列](队列.svg)', '| 访问 | 1 | 2 | 3 | 1 |\n| --- | --- | --- | --- | --- |\n| 命中 | 否 | 否 | 否 | 是 |',
    '![淘汰逻辑](策略.py)', '',
  ].join('\n\n')
  const extra = [
    '## 课堂回放', '![访问过程](演示.mp4#t=2,5)',
    '```frameseek-canvas\n{"nodes":[{"id":"n1","type":"text","text":"命中后移到队尾","x":10,"y":10,"width":240,"height":120}],"edges":[]}\n```',
  ].join('\n\n')
  const original = '# 访问顺序\n\n' + section + extra
  const latest = original.replace('容量 $C=3$', '外部修订后的容量 $C=4$')
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const snap = name => page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' })
  try {
    for (const dir of dirs) await mkdir(dir, { recursive: true })
    await writeFile(first, original.replaceAll('\n', '\r\n'))
    await writeFile(second, '另一目录的同名笔记')
    await writeFile(path.join(dirs[0], '策略.py'), source)
    await writeFile(path.join(dirs[0], '队列.svg'), diagram)
    await copyFile(new URL('./fixtures/playback.mp4', import.meta.url), path.join(dirs[0], '演示.mp4'))
    let roots = []
    const library = createLibrary({
      historyDir: path.join(base, 'private-history'),
      readRoots: () => structuredClone(roots),
      storeRoots: value => { roots = structuredClone(value) },
      pickDirectories: async () => dirs,
    })
    await page.exposeFunction('libraryRequest', (method, args) => library[method](...args))
    await page.addInitScript(methods => {
      localStorage.setItem('zhenxun.guide.v1', '1')
      window.frameSeekDesktop = { library: Object.fromEntries(methods.map(action =>
        [action, (...args) => window.libraryRequest(action, args)])) }
    }, Object.keys(library))
    await new MockApi(page).install()
    await page.route('**/api/assist/status', route => route.fulfill({ json: { available: false, models: [] } }))
    const requests = []
    await page.route('**/api/study/questions/stream', route => {
      const request = route.request().postDataJSON()
      requests.push(request)
      const quiz = { title: '页面淘汰练习', sourceFile: '缓存策略.md', text: request.material.text,
        questions: [{ id: 'q-1', type: 'choice', stem: '图中页面从左到右按访问时间从早到晚排列，下一次缺页时 LRU 会淘汰哪一页？',
          answer: 'B', explanation: '页面 2 位于队首，是最久未使用的页面。', materialSection: 0, figureAssetIds: ['img1'],
          options: [{ label: 'A', text: '页面 1' }, { label: 'B', text: '页面 2' }],
          knowledgeIds: [], raw: '', confidence: 1, warnings: [], enabled: true }],
        figureAssets: [{ id: 'img1', width: 468, height: 112, mimeType: 'image/png', dataUrl: request.material.images?.[0]?.dataUrl }],
        knowledge: [], importWarnings: [] }
      return route.fulfill({ contentType: 'text/event-stream', body: 'event: result\ndata: ' + JSON.stringify(quiz) + '\n\n' })
    })
    await page.goto('/')
    const button = name => page.getByRole('button', { name, exact: true })
    await button('笔记').click()
    await button('打开文件夹').click()
    await expect(button('缓存.md')).toHaveCount(2)
    await button('缓存.md').first().click()
    const article = page.locator('.lib-reader article')
    const image = article.getByRole('img', { name: '缓存队列' })
    await expect(image).toBeVisible()
    await expect.poll(() => image.evaluate(el => el.naturalWidth)).toBe(468)
    await button('查看源码 · 淘汰逻辑').click()
    await expect(article).toContainText('return order[0]')
    await snap('01-note')
    await article.getByRole('button', { name: /加载视频 · 访问过程/ }).click()
    const video = article.getByLabel('访问过程')
    await expect(video).toBeVisible()
    await expect.poll(() => video.evaluate(el => Math.round(el.currentTime))).toBe(2)
    await expect(article.getByLabel('卡片 1', { exact: true })).toHaveValue('命中后移到队尾')
    await article.getByLabel('卡片 1', { exact: true }).scrollIntoViewIfNeeded()
    await snap('02-video-canvas')
    await button('缓存.md 的操作').first().click()
    await button('重命名或移动').click()
    const rename = page.getByRole('dialog', { name: '重命名或移动' })
    await rename.getByRole('textbox').fill('缓存策略.md')
    await rename.getByRole('button', { name: '确定' }).click()
    await expect(button('缓存策略.md')).toBeVisible()
    expect(await readFile(second, 'utf8')).toBe('另一目录的同名笔记')
    await button('思维导图').click()
    await page.getByRole('checkbox', { name: /LRU 缓存替换/ }).check()
    await snap('03-outline')
    await page.getByRole('region', { name: '章节导图' }).getByRole('button', { name: '出题', exact: true }).click()
    const confirm = page.getByRole('dialog', { name: '核对出题资料' })
    await expect(confirm).toContainText('return order[0]')
    await expect(confirm).not.toContainText('课堂回放')
    await expect(confirm.getByRole('img')).toBeVisible()
    await snap('04-materials')
    await button('确认资料，前往出题').click()
    await expect(page.locator('.study-chat__attachment')).toContainText('1 张图')
    expect(requests).toHaveLength(0)
    await button('发送').click()
    await button('打开题库').click()
    expect(requests).toHaveLength(1)
    const { material } = requests[0]
    expect(material.text).toBe(section + '\n\n' + source)
    expect(material.section_lengths).toEqual([Array.from(section).length, source.length])
    expect(material.images).toHaveLength(1)
    expect(material.images[0]).toMatchObject({ section: 0, alt: '缓存队列', dataUrl: expect.stringMatching(/^data:image\/png;base64,/) })
    expect(JSON.stringify(requests[0])).not.toContain(roots[0].id)
    expect(JSON.stringify(requests[0])).not.toContain(base)
    const embed = page.frameLocator('iframe[title="学习工作台"]')
    await embed.getByRole('button', { name: '保存并练习' }).click()
    await embed.getByRole('button', { name: '开始作答' }).click()
    const quiz = embed.locator('.quiz-page')
    await expect.poll(() => quiz.locator('.question-figure img').first().evaluate(el => el.naturalWidth)).toBe(468)
    await quiz.getByRole('radio', { name: '交卷判' }).click()
    await quiz.getByRole('button', { name: /页面 1/ }).click()
    await snap('05-question')
    await quiz.getByRole('button', { name: '交卷', exact: true }).click()
    const back = embed.locator('.result-review').getByRole('button', { name: '回到笔记' })
    await expect(back).toBeVisible()
    await back.scrollIntoViewIfNeeded()
    await snap('06-wrong-answer')
    const wrong = await back.evaluate(async () => {
      const read = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
      const db = await read(indexedDB.open('review-slide-tool'))
      try { return (await read(db.transaction('reviewStats').objectStore('reviewStats').getAll()))[0] }
      finally { db.close() }
    })
    expect(wrong).toMatchObject({ attempts: 1, lastScore: 0 })
    await writeFile(renamed, latest)
    await back.click()
    const old = page.getByRole('textbox', { name: '历史版本原文' })
    await expect(old).toHaveValue(original)
    await expect.poll(() => old.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd))).toBe(section)
    await snap('07-historical-source')
    await page.getByLabel('选择历史版本').selectOption({ index: 0 })
    await expect(old).toHaveValue(latest)
    await button('关闭版本历史').click()
    await expect(article).toContainText('外部修订后的容量')
    expect(await readFile(renamed, 'utf8')).toBe(latest)
    expect(await readFile(second, 'utf8')).toBe('另一目录的同名笔记')
    expect(errors).toEqual([])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('web multi-file practice blocks missing or changed figures and rechecks selections after disconnection', async ({ page }, info) => {
  const scope = 'account-roundtrip'
  const rootId = 'private-notes'
  const docs = [
    { rootId, documentId: 'private-algorithms', revision: 'v1', path: '算法.md', text: '第一章 📚\n\n先进先出。' },
    { rootId, documentId: 'private-memory', revision: 'v2', path: '内存.md', text: ' LRU 最近最久未使用。\n\n![页面队列](图.svg)\n' },
  ]
  const figure = { assetId: 'private-image', path: '图.svg', mime: 'image/svg+xml',
    base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="30"><rect width="80" height="30" fill="green"/></svg>').toString('base64') }
  let revision = ''
  const calls = []
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.publicDemo = true
  await mock.install()
  await page.route('**/api/health', route => route.fulfill({ json: {
    ok: true, public: true, user: { name: '练习测试' }, study_scope: scope, library_enabled: true,
  } }))
  await page.route('**/api/library/*', route => {
    const request = route.request()
    expect(request.headers()['x-study-scope']).toBe(scope)
    const { args } = request.postDataJSON()
    const reply = json => route.fulfill({ json })
    switch (request.url().split('/').pop()) {
      case 'listRoots': return reply([{ id: rootId, name: '练习范围' }])
      case 'list': return reply(docs.map(doc => ({ name: doc.path, path: doc.path, kind: 'file', editable: true, guard: doc.revision })))
      case 'read': return reply(docs.find(doc => doc.path === args[1]))
      case 'readById': return reply(docs.find(doc => doc.documentId === args[1]))
      case 'readAsset': return revision ? reply({ ...figure, revision })
        : route.fulfill({ status: 404, json: { detail: '配图缺失，请补齐附件。' } })
      default: throw new Error('unexpected notes operation')
    }
  })
  await page.route('**/api/study/recall/api/ai/organize-notes', route => {
    expect(route.request().headers()['x-study-scope']).toBe(scope)
    const data = route.request().postDataJSON()
    calls.push(data)
    if (calls.length === 1) return route.abort('internetdisconnected')
    const variant = calls.length > 2
    return route.fulfill({ json: {
      questions: [{ id: variant ? 'q-variant' : 'q-first', type: 'choice',
        stem: variant ? '最近访问的页应该放在队列哪端？' : 'LRU 首先淘汰哪一类页面？',
        materialSection: variant ? 0 : 1, figureAssetIds: ['pic-' + calls.length], answer: 'B',
        options: [{ label: 'A', text: variant ? '队首' : '最早调入的页' }, { label: 'B', text: variant ? '队尾' : '最久未使用的页' }],
        raw: '', confidence: 1, warnings: [], enabled: true, explanation: '依据访问顺序。' }],
      figureAssets: [{ id: 'pic-' + calls.length, width: 80, height: 30, mimeType: 'image/png', dataUrl: data.images[0].dataUrl }],
    } })
  })
  const button = name => page.getByRole('button', { name, exact: true })
  await page.goto('/')
  await button('笔记').click()
  await button('练习范围 的操作').click()
  await button('从文件夹出题').click()
  await button('全选 Markdown').click()
  await button('用所选文件出题').click()
  await expect(page.getByRole('alert')).toContainText('配图缺失')
  revision = 'image-v1'
  await button('用所选文件出题').click()
  await button('确认资料，前往出题').click()
  await expect(page.locator('.study-chat__attachment')).toContainText('2 篇笔记')
  await button('发送').click()
  await expect(page.locator('.study-chat__error')).toHaveCount(1)
  expect(calls).toHaveLength(1)
  revision = 'image-v2'
  await button('发送').click()
  await expect(page.locator('.study-chat__error').last()).toContainText('资料或附件已变化')
  expect(calls).toHaveLength(1)
  revision = 'image-v1'
  await button('发送').click()
  await button('打开题库').click()
  expect(calls).toHaveLength(2)
  expect(calls[1]).toEqual(calls[0])
  expect(calls[1].text).toBe(docs.map(doc => doc.text).join('\n\n'))
  expect(calls[1].section_lengths).toEqual(docs.map(doc => Array.from(doc.text).length))
  expect(calls[1].images[0].section).toBe(1)
  expect(JSON.stringify(calls[1])).not.toMatch(/account-roundtrip|private-|image-v1/)
  const embed = page.frameLocator('iframe[title="学习工作台"]')
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  const quiz = embed.locator('.quiz-page')
  await quiz.getByRole('radio', { name: '交卷判' }).click()
  await quiz.getByRole('button', { name: /最早调入的页/ }).click()
  await quiz.getByRole('button', { name: '交卷', exact: true }).click()
  const variant = embed.locator('.result-review').getByRole('button', { name: '出变式' })
  page.once('dialog', ask => ask.dismiss())
  await variant.click()
  expect(calls).toHaveLength(2)
  page.once('dialog', ask => ask.accept())
  await variant.click()
  await expect(page.getByText('笔记变式练习', { exact: true })).toBeVisible()
  expect(calls).toHaveLength(3)
  expect(calls[2].images[0].dataUrl).toBe(calls[1].images[0].dataUrl)
  expect(calls[2].text).toContain('LRU 首先淘汰')
  expect(JSON.stringify(calls[2])).not.toMatch(/account-roundtrip|private-|第一章|依据访问顺序/)
  const { sets, stats } = await embed.locator('html').evaluate(async (_, scope) => {
    const read = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
    const db = await read(indexedDB.open('study::' + scope + ':review-slide-tool'))
    const all = key => read(db.transaction(key).objectStore(key).getAll())
    try { return { sets: await all('studySets'), stats: await all('reviewStats') } }
    finally { db.close() }
  }, scope)
  expect(sets).toHaveLength(2)
  expect(stats).toHaveLength(1)
  expect(stats[0]).toMatchObject({ attempts: 1, lastScore: 0 })
  for (const set of sets) {
    expect(set.questions[0].noteSource).toEqual({
      rootId, studyScope: scope, documentId: docs[1].documentId, revision: docs[1].revision, ranges: [[0, docs[1].text.length]],
    })
    expect(set.sourceAssetId).toBeUndefined()
  }
  await page.screenshot({ path: info.outputPath('08-web-variant.png'), animations: 'disabled' })
  await openStudySection(page, 'mistakes')
  await embed.getByRole('button', { name: '回到笔记' }).click()
  const source = page.getByRole('textbox', { name: '笔记源码' })
  await expect.poll(() => source.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd))).toBe(docs[1].text)
  expect(errors).toEqual([])
})
