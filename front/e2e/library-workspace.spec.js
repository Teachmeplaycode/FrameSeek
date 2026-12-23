import { expect, test } from '@playwright/test'
import { openStudySection } from './study-nav.js'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { MockApi } from './mock-api.js'
import { verifyReviewPlayback } from './review-playback.js'

const { createLibrary } = createRequire(import.meta.url)('../../desktop/src/library.js')

async function gradedNote(page, stem, verify) {
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('console', msg => {
    if (['warning', 'error'].includes(msg.type())) console.log(msg.type(), msg.text().slice(0, 200), msg.location().url)
  })
  const base = await mkdtemp(path.join(tmpdir(), 'frameseek-chapters-'))
  const dir = path.join(base, '操作系统复习')
  const first = '## 页面置换 📚\n\nLRU 优先淘汰最近最久未使用的页面。\n\n'
  const second = '## 分段管理\n\n段表记录每个段的基址和长度。'
  const text = '# 操作系统\n\n' + first + '## 不参与出题\n\n跳过本节。\n\n' + second
  let roots = []
  try {
    await mkdir(dir)
    await writeFile(path.join(dir, '内存管理.md'), text.replaceAll('\n', '\r\n'))
    const library = createLibrary({
      readRoots: () => structuredClone(roots),
      storeRoots: value => { roots = structuredClone(value) },
      pickDirectories: async () => [dir],
    })
    await page.exposeFunction('libraryRequest', (method, args) => library[method](...args))
    await page.addInitScript(actions => {
      localStorage.setItem('zhenxun.guide.v1', '1')
      window.frameSeekDesktop = { library: Object.fromEntries(actions.map(action =>
        [action, (...args) => window.libraryRequest(action, args)])) }
    }, Object.keys(library))
    await new MockApi(page).install()
    await page.route('**/api/assist/status', route => route.fulfill({ json: { available: false, models: [] } }))
    let sent
    await page.route('**/api/study/questions/stream', route => {
      sent = route.request().postDataJSON()
      const quiz = { title: '存储管理练习', sourceFile: '内存管理.md', text: sent.material.text,
        questions: [{ id: 'q-2', type: 'choice', stem, answer: 'B',
          explanation: '请结合原文复习。', materialSection: stem.includes('LRU') ? 0 : 1,
          options: [{ label: 'A', text: '调入顺序' }, { label: 'B', text: stem.includes('LRU') ? '最近访问顺序' : '基址和长度' }],
          knowledgeIds: [], raw: '', confidence: 1, warnings: [], enabled: true }],
        knowledge: [], importWarnings: [] }
      return route.fulfill({ contentType: 'text/event-stream', body: 'event: result\ndata: ' + JSON.stringify(quiz) + '\n\n' })
    })
    await page.goto('/')
    await expect(page).toHaveTitle(/帧寻|FrameSeek/)
    const button = name => page.getByRole('button', { name, exact: true })
    await button('笔记').click()
    await button('打开文件夹').click()
    await button('内存管理.md').click()
    await button('思维导图').click()
    await page.getByRole('checkbox', { name: /页面置换/ }).check()
    await page.getByRole('checkbox', { name: /分段管理/ }).check()
    await page.getByRole('region', { name: '章节导图' }).getByRole('button', { name: '出题', exact: true }).click()
    await expect(page.getByLabel('练习要求')).toHaveValue(/笔记/)
    await button('发送').click()
    await button('打开题库').click()
    expect(sent.material.section_lengths).toEqual([Array.from(first).length, second.length])
    expect(sent.material.text).toBe(first + '\n\n' + second)
    expect(JSON.stringify(sent)).not.toContain(roots[0].id)
    const embed = page.frameLocator('iframe[title="学习工作台"]')
    await embed.getByRole('button', { name: '保存并练习' }).click()
    await embed.getByRole('button', { name: '开始作答' }).click()
    const quiz = embed.locator('.quiz-page')
    await quiz.getByRole('radio', { name: '交卷判' }).click()
    await quiz.getByRole('button', { name: /调入顺序/ }).click()
    await quiz.getByRole('button', { name: '交卷', exact: true }).click()
    await verify({ embed, button, dir, second })
    await expect(page.locator('vite-error-overlay')).toHaveCount(0)
    expect(errors).toEqual([])
    console.log('verified', page.url(), await page.title(), page.viewportSize(), stem)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

test('a question sourced from the second selected chapter returns there after grading', async ({ page }, info) => {
  await gradedNote(page, '段表记录了哪些信息？', async ({ embed, second }) => {
    const back = embed.locator('.result-review').getByRole('button', { name: '回到笔记' })
    await expect(back).toBeVisible()
    await back.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath('review.png'), animations: 'disabled' })
    await back.click()
    const source = page.getByRole('textbox', { name: '笔记源码' })
    await expect.poll(() => source.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd))).toBe(second)
    await page.screenshot({ path: info.outputPath('second-chapter.png'), animations: 'disabled' })
  })
})

test('two real folders → edit with outline → send one section → protect an external change', async ({ page }, info) => {
  const base = await mkdtemp(path.join(tmpdir(), 'frameseek-notes-'))
  const dirs = ['复习', '课堂'].map(group => path.join(base, group, '操作系统'))
  const documents = dirs.map(dir => path.join(dir, '内存管理.md'))
  const original = '# 内存管理\n\n## 页面置换\n\n访问序列 1、2、3、1、4。\n\n## 分段管理\n\n本节不参与出题。'
  try {
    for (const dir of dirs) await mkdir(dir, { recursive: true })
    await writeFile(documents[0], original)
    await writeFile(documents[1], '其他目录中的同名资料')
    let roots = []
    const library = createLibrary({
      readRoots: () => structuredClone(roots),
      storeRoots: items => { roots = structuredClone(items) },
      pickDirectories: async () => dirs,
    })
    // Use real file management on disposable directories, with a mock native picker.
    await page.exposeFunction('libraryRequest', (method, args) => library[method](...args))
    await page.addInitScript(actions => {
      localStorage.setItem('zhenxun.guide.v1', '1')
      window.frameSeekDesktop = { library: Object.fromEntries(actions.map(action =>
        [action, (...args) => window.libraryRequest(action, args)])) }
    }, Object.keys(library))
    const mock = new MockApi(page)
    await mock.install()
    const requests = []
    await page.route('**/api/study/questions/stream', route => {
      requests.push(route.request().postDataJSON())
      const quiz = { title: '页面置换练习', sourceFile: '内存管理.md', text: '访问序列',
        questions: [{ id: 'q-1', type: 'short', stem: '何时发生缺页？', answer: '访问的页不在内存时',
          explanation: '检查当前内存', options: [], knowledgeIds: [], raw: '', confidence: 0.9, warnings: [], enabled: true }],
        knowledge: [], importWarnings: [] }
      return route.fulfill({ contentType: 'text/event-stream', body: 'event: result\ndata: ' + JSON.stringify(quiz) + '\n\n' })
    })
    await page.goto('/')
    const button = name => page.getByRole('button', { name, exact: true })
    await button('笔记').click()
    await button('打开文件夹').click()
    await expect(button('内存管理.md')).toHaveCount(2)
    await button('内存管理.md').first().click()
    await expect(page.getByRole('article')).toContainText('访问序列')
    await button('思维导图').click()
    await button('修改标题 页面置换').click()
    await page.getByLabel('新标题').fill('LRU 页面置换')
    await button('应用到草稿').click()
    expect(await readFile(documents[0], 'utf8')).toBe(original)
    await button('保存文件').click()
    await expect(button('保存文件')).toBeDisabled()
    await expect.poll(() => readFile(documents[0], 'utf8')).toContain('## LRU 页面置换')
    expect(await readFile(documents[1], 'utf8')).toBe('其他目录中的同名资料')
    await page.screenshot({ path: info.outputPath('library-map.png') })
    await button('LRU 页面置换').click()
    const source = page.getByRole('textbox', { name: '笔记源码' })
    await expect(source).toBeVisible()
    expect(await source.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd))).toBe('## LRU 页面置换')
    await button('思维导图').click()
    await page.getByRole('checkbox', { name: /LRU 页面置换/ }).check()
    await page.getByRole('region', { name: '章节导图' }).getByRole('button', { name: '出题', exact: true }).click()
    await expect(page.getByLabel('练习要求')).toHaveValue(/笔记/)
    expect(requests).toEqual([])
    await button('发送').click()
    await expect.poll(() => requests.length).toBe(1)
    expect(requests[0].material.text).toContain('访问序列')
    expect(requests[0].material.text).not.toContain('分段管理')
    expect(JSON.stringify(requests[0])).not.toContain(roots[0].id)
    await expect(page.getByText('页面置换练习').first()).toBeVisible()
    // The real study frame persists the versioned reference. Simulate its return
    // message to exercise the same origin, sender and document identity checks.
    const frame = page.frameLocator('iframe[title="学习工作台"]').locator('html')
    const ref = await frame.evaluate(async () => {
      const read = request => new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const db = await read(indexedDB.open('review-slide-tool'))
      try {
        const sets = await read(db.transaction('studySets').objectStore('studySets').getAll())
        return sets.find(set => set.title === '页面置换练习')?.questions[0]?.noteSource
      } finally { db.close() }
    })
    expect(ref?.rootId).toBe(roots[0].id)
    await frame.evaluate((_, noteRef) => {
      window.parent.postMessage({ channel: 'frameseek-study', type: 'open-note', noteRef }, location.origin)
    }, ref)
    await expect(source).toBeVisible()
    await expect.poll(() => source.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd))).toContain('访问序列')
    await source.fill('本地未保存草稿')
    await writeFile(documents[0], '外部编辑器更新的正文')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.getByText(/磁盘上的版本已变化/)).toBeVisible()
    await expect(source).toHaveValue('本地未保存草稿')
    await expect(button('保存文件')).toBeDisabled()
    await openStudySection(page, 'practice')
    await button('笔记').click()
    await expect(source).toHaveValue('本地未保存草稿')
    expect(await readFile(documents[0], 'utf8')).toBe('外部编辑器更新的正文')
    page.once('dialog', dialog => dialog.accept())
    await button('更多操作').click()
    await page.getByRole('menuitem', { name: '重新读入' }).click()
    await expect(page.getByRole('article')).toContainText('外部编辑器更新的正文')
    await button('操作系统 · 1 的操作').click()
    await button('移除入口，保留原文件').click()
    await expect(button('内存管理.md')).toHaveCount(1)
    expect(await readFile(documents[0], 'utf8')).toBe('外部编辑器更新的正文')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('wrong answer → check LRU steps → play, retry and cite without overwriting the note', async ({ page }, info) => {
  const stem = 'LRU 页面置换，3 个物理块，访问序列为 1,2,3,1,4。淘汰页面时应依据什么顺序？'
  await gradedNote(page, stem, async ({ embed, dir, button }) => {
    const requests = []
    const local = { title: 'LRU 页面置换', source: 'library', video_id: 'job1', seconds: 50,
      url: '', platform: 'local', evidence_type: 'speech', evidence: '页面命中后移到队尾。', reason: '本地转写命中访问顺序' }
    const web = { title: 'LRU 与 FIFO 对比', source: 'web', platform: 'bilibili', evidence_type: 'metadata',
      url: 'https://www.bilibili.com/video/BV1234567890', reason: '依据平台标题，未核实片段', evidence: 'FIFO 调入顺序' }
    await page.route('**/api/study/recommendations', route => {
      const req = route.request().postDataJSON()
      requests.push(req)
      const fifo = req.attempt.policy === 'fifo'
      const steps = req.attempt.orders
      const diagnosis = steps
        ? { code: fifo ? 'fifo_confusion' : 'missed_refresh', reason: fifo ? '第 4 次访问时 FIFO 与 LRU 不同。' : '第 4 次访问命中后未更新顺序。' }
        : { code: 'insufficient', reason: '现有记录不足以区分访问顺序和置换策略。' }
      return route.fulfill({ json: { diagnosis, videos: !steps ? [] : req.allow_web ? [local, web] : [local],
        web_status: !steps ? 'skipped' : req.allow_web ? 'ok' : 'off' } })
    })
    const panel = embed.locator('.result-review .learn')
    const action = name => panel.getByRole('button', { name, exact: typeof name === 'string' })
    const snapshot = async file => {
      await panel.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await page.screenshot({ path: info.outputPath(file), animations: 'disabled' })
    }
    await action(/错因与视频讲解/).click()
    await expect(panel).toContainText('现有记录不足')
    expect(requests).toEqual([{ attempt: { topic: 'LRU', capacity: 3, accesses: [1, 2, 3, 1, 4] },
      allow_web: false, include_library: true }])
    await expect(panel.getByRole('link')).toHaveCount(0)
    await panel.getByLabel(/每次访问后的顺序/).fill('1; 1 2; 1 2 3; 1 2 3; 2 3 4')
    await action('核对过程').click()
    await expect(panel).toContainText('第 4 次访问命中后未更新顺序')
    expect(requests[1].attempt.policy).toBeUndefined()
    await action('核对步骤').click()
    await panel.getByLabel('我实际使用的策略').selectOption('fifo')
    await action('核对过程').click()
    await expect(panel).toContainText('FIFO 与 LRU 不同')
    expect(requests.every(r => !r.allow_web)).toBe(true)
    await action('联网找讲解').click()
    await expect(panel.getByRole('link')).toHaveAttribute('href', web.url)
    expect(requests.at(-1).allow_web).toBe(true)
    expect(requests.at(-1).attempt.policy).toBe('fifo')
    await snapshot('recommendations.png')
    await verifyReviewPlayback(page, action(/00:50 · LRU/))
    await expect(panel.getByText('已播放')).toBeVisible()
    await panel.locator('.clip').first().getByRole('button', { name: '有帮助' }).click()
    await expect(action('有帮助').first()).toHaveAttribute('aria-pressed', 'true')
    const stat = () => panel.evaluate(async () => {
      const read = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
      const db = await read(indexedDB.open('review-slide-tool'))
      try { return (await read(db.transaction('reviewStats').objectStore('reviewStats').getAll()))[0] }
      finally { db.close() }
    })
    expect(await stat()).toMatchObject({ attempts: 1, lastScore: 0, followUp: { retries: 0, videos: [{ feedback: 'helpful', playedAt: expect.any(Number) }] } })
    await action('再练一道变式').click()
    await action('第 2 页').click()
    await expect(panel).toContainText('变式答对 1 / 1 道')
    expect(await stat()).toMatchObject({ attempts: 1, lastScore: 0, followUp: { retries: 1, passed: 1 } })
    await snapshot('retry.png')
    const file = path.join(dir, '内存管理.md')
    const before = await readFile(file, 'utf8')
    await action('加入笔记').first().click()
    await expect(page.getByRole('region', { name: '视频引用预览' })).toBeVisible()
    await button('追加到草稿').click()
    expect(await readFile(file, 'utf8')).toBe(before)
    const editor = page.getByRole('textbox', { name: '笔记源码' })
    await expect.poll(() => editor.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)))
      .toContain('frameseek://video/job1?ms=50000')
    await button('保存文件').click()
    await expect.poll(() => readFile(file, 'utf8')).toContain('frameseek://video/job1?ms=50000')
    await button('阅读').click()
    await expect(button('回看 00:50')).toBeVisible()
    await page.screenshot({ path: info.outputPath('citation.png'), animations: 'disabled' })
  })
})

test('variant composer keeps search off, starts from a teaching example and waits for confirmation', async ({ page }, info) => {
  await gradedNote(page, '银行家算法如何判断系统安全？', async ({ embed, button }) => {
    const sent = []
    await page.route('**/api/study/questions/stream', route => {
      sent.push(route.request().postDataJSON())
      const quiz = { title: '银行家算法变式', sourceFile: '通用例题', text: sent[0].material.text,
        questions: [{ id: 'q-3', type: 'short', stem: '进程结束后 Available 如何变化？', answer: '归还 Allocation',
          explanation: '可用资源数加上已分配量。', options: [], knowledgeIds: [], raw: '', confidence: 1, warnings: [], enabled: true }],
        knowledge: [], importWarnings: [] }
      return route.fulfill({ contentType: 'text/event-stream', body: 'event: result\ndata: ' + JSON.stringify(quiz) + '\n\n' })
    })
    await page.route('**/api/study/recommendations', route => {
      const { attempt } = route.request().postDataJSON()
      return route.fulfill({ json: {
        diagnosis: attempt.mistake ? { code: attempt.mistake, reason: attempt.evidence } :
          { code: 'insufficient', reason: '尚缺能定位错误的作答步骤。' },
        videos: [], web_status: attempt.mistake ? 'off' : 'skipped',
      } })
    })
    const panel = embed.locator('.result-review .learn')
    const first = page.viewportSize()
    await page.setViewportSize({ width: 390, height: 844 })
    await panel.getByRole('button', { name: /错因与视频讲解/ }).click()
    await panel.getByRole('button', { name: '解题步骤' }).click()
    await panel.getByRole('button', { name: '联网找讲解' }).click()
    await expect(panel).toContainText('未启用联网检索')
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await panel.evaluate(el => el.scrollIntoView({ block: 'center' }))
    await page.screenshot({ path: info.outputPath('mobile.png'), animations: 'disabled' })
    await page.setViewportSize(first)
    await panel.getByRole('button', { name: '准备变式练习' }).click()
    await expect(page.getByLabel('练习要求')).toHaveValue(/银行家算法的解题步骤/)
    await expect(button('联网')).toHaveAttribute('aria-pressed', 'false')
    expect(sent).toEqual([])
    await button('发送').click()
    await expect.poll(() => sent.length).toBe(1)
    expect(sent[0].question_count).toBe(1)
    expect(sent[0].material.text).toContain('Allocation')
    for (const field of ['web', 'topic', 'previous_bank', 'session_id', 'session_ids', 'history']) {
      expect(sent[0]).not.toHaveProperty(field)
    }
    expect(JSON.stringify(sent)).not.toContain('内存管理')
    await expect(page.getByText('银行家算法变式').first()).toBeVisible()
    await expect(button('打开题库')).toHaveCount(2)
  })
})
