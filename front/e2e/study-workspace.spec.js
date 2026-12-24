import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { MockApi, zipFiles } from './mock-api.js'
import { openStudySection } from './study-nav.js'
import { VIDEO_IMPORT_OVERVIEW } from '../src/lib/importProgress.js'

const VIDEO = 'https://www.bilibili.com/video/BV1TEST00001'
const POINT = {
  id: 'video-01', title: '观察操作顺序', chapter: '视频教程', summary: '先对齐物体，再应用变换。',
  keyPoints: ['选中物体', '确认变换'], terms: ['变换'], importance: 2, prerequisites: [], related: [],
}

function draft(count) {
  return {
    title: '测试视频练习',
    sourceFile: '测试视频',
    text: '先对齐物体，再应用变换。',
    knowledge: [POINT],
    importWarnings: [],
    questions: Array.from({ length: count }, (_, index) => ({
      id: `q-${index + 1}`, type: 'short', stem: `第 ${index + 1} 道，先做什么？`,
      answer: '选中并对齐物体', explanation: '对齐后再应用变换。', options: [], knowledgeIds: [POINT.id], raw: '', confidence: 0.9, warnings: [], enabled: true,
    })),
  }
}

function openPractice(page) {
  const rail = page.getByRole('navigation', { name: '工作区导航' })
  return rail.getByRole('button', { name: '学习巩固' }).click().then(() => ({
    rail,
    study: page.getByRole('region', { name: '学习练习' }),
    embed: page.frameLocator('iframe[title="学习工作台"]'),
  }))
}

async function captureQuestions(page, makeDraft = draft, observation = '') {
  const requests = []
  await page.route('**/api/study/questions/stream', async (route) => {
    const body = route.request().postDataJSON()
    requests.push(body)
    const events = [
      ['step', { id: 'read', tool: 'read_sources', status: 'running', text: '读取资料' }],
      ['step', { id: 'read', tool: 'read_sources', status: 'done', text: '已读取当前资料' }],
      ...(observation ? [['observation', { id: 'focus', text: observation }]] : []),
      ['result', makeDraft(body.question_count, body)],
    ]
    await route.fulfill({ contentType: 'text/event-stream', body: events.map(([name, data]) =>
      `event: ${name}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`).join('') })
  })
  await page.route('**/api/study/models', (route) => route.fulfill({ json: { models: [
    { id: 'frameseek', label: '帧寻默认模型', model: 'deepseek-chat', configured: true },
    { id: 'recall-api', label: 'Recall 云端 API', model: 'qwen-plus', configured: true },
    { id: 'recall-ollama', label: 'Recall 本地 Ollama', model: 'qwen3:8b', configured: true },
  ] } }))
  await page.route('**/api/study/recall/api/ai/settings', (route) => route.fulfill({ json: {
    provider: 'openai', baseUrl: 'https://example.test/v1', model: 'qwen-plus', hasApiKey: false,
    ollamaUrl: 'http://127.0.0.1:11434', ollamaModel: 'qwen3:8b',
  } }))
  await page.route('**/api/study/recall/api/ai/ollama?*', (route) => route.fulfill({ json: {
    available: true, url: 'http://127.0.0.1:11434', version: '0.20.0', models: [{ name: 'qwen3:8b' }],
  } }))
  return requests
}

// Keep the real client response reader active between chunks while a Playwright route supplies the backend events.
async function pauseMockStreamBefore(page, path, marker, command) {
  await page.addInitScript(({ path, marker, command }) => {
    const original = window.fetch.bind(window)
    window.fetch = async (url, options) => {
      const response = await original(url, options)
      if (new URL(url, location.href).pathname !== path || !options?.body
        || (command && JSON.parse(options.body).command !== command)) return response
      const chunks = (await response.text()).trim().split(/\r?\n\r?\n/)
      const cutoff = chunks.findIndex(chunk => chunk.includes(marker))
      if (cutoff < 1) throw new Error('Missing progress events in the SSE fixture')
      const encode = batch => new TextEncoder().encode(batch.join('\n\n') + '\n\n')
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encode(chunks.slice(0, cutoff)))
          window.finishQuiz = () => { controller.enqueue(encode(chunks.slice(cutoff))); controller.close() }
        },
      }), { headers: response.headers })
    }
  }, { path, marker, command })
}

async function storedQuestionFields(embed, title, stem) {
  return embed.locator('html').evaluate(async (_root, { title, stem }) => {
    const read = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await read(indexedDB.open('review-slide-tool'))
    try {
      const banks = await read(db.transaction('studySets').objectStore('studySets').getAll())
      const question = banks.find((bank) => bank.title === title)?.questions.find((item) => item.stem === stem)
      return question ? { answer: question.answer, explanation: question.explanation } : null
    } finally { db.close() }
  }, { title, stem })
}

async function openQuestionSettings(study, embed, trigger = '出题设置') {
  await study.getByRole('button', { name: trigger, exact: true }).click()
  const dialog = embed.getByRole('dialog', { name: '出题设置', exact: true })
  await expect(dialog).toBeVisible()
  return dialog
}

test('video questions and follow-up instructions run in the same conversation', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  const requests = await captureQuestions(page)
  await page.goto('/')
  await page.locator('.import-control__link').fill(VIDEO)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.composer__input')).toBeVisible()

  const { rail, study, embed } = await openPractice(page)
  const settings = await openQuestionSettings(study, embed)
  await settings.getByRole('checkbox', { name: /测试视频：柚子与药物/ }).check()
  await settings.getByLabel('题目数量').fill('3')
  await page.screenshot({ path: test.info().outputPath('question-settings-desktop.png'), animations: 'disabled' })
  await settings.getByRole('button', { name: '确认', exact: true }).click()
  await expect(settings).toBeHidden()
  await expect(page.getByRole('dialog', { name: '学习设置窗口' })).toBeHidden()
  expect(requests).toHaveLength(0)
  await study.getByLabel('练习要求').fill('优先考操作顺序')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 3 道题')).toBeVisible()
  expect(requests[0]).toMatchObject({ session_id: 'job1', question_count: 3, instruction: '优先考操作顺序' })
  expect(requests[0]).not.toHaveProperty('session_ids')

  await study.getByLabel('练习要求').fill('难度提高，改成 4 道')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已调整题库 · 共 4 道题')).toBeVisible()
  expect(requests[1]).toMatchObject({ session_id: 'job1', question_count: 4, instruction: '难度提高，改成 4 道',
    history: [{ role: 'user', content: '优先考操作顺序' }, { role: 'assistant' }] })
  expect(requests[1].previous_bank.questions).toHaveLength(3)
  expect(requests[1].previous_bank.questions[0]).toMatchObject({ answer: '选中并对齐物体' })
  const railBackground = await rail.evaluate((node) => getComputedStyle(node).backgroundColor)
  await expect(study).toHaveCSS('background-color', railBackground)
  await page.screenshot({ path: test.info().outputPath('study-conversation.png') })

  await study.getByRole('button', { name: '打开题库' }).last().click()
  await expect(embed.getByRole('textbox', { name: '题干' }).first()).toHaveValue(/先做什么/)
  await study.getByRole('button', { name: '返回练习对话' }).click()
  await expect(study.getByText('已调整题库 · 共 4 道题')).toBeVisible()

  await openStudySection(page, 'knowledge')
  await expect(embed.getByRole('button', { name: '知识图谱', exact: true })).toBeVisible()
  await openStudySection(page, 'mistakes')
  await expect(embed.getByRole('heading', { name: '错题本' })).toBeVisible()
  await expect(embed.getByRole('button', { name: '记忆曲线', exact: true })).toBeVisible()
  await rail.getByRole('button', { name: '对话' }).click()
  await expect(page.locator('.composer__input')).toBeVisible()
})

test('stopping a live study step leaves one stopped turn and saves no draft', async ({ page }) => {
  await new MockApi(page).install()
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    window.fetch = (url, options) => {
      if (!String(url).endsWith('/api/study/questions/stream')) return original(url, options)
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          const event = { id: 'work', tool: 'read_sources', status: 'running', text: '正在读取练习资料' }
          controller.enqueue(new TextEncoder().encode('event: step\ndata: ' + JSON.stringify(event) + '\n\n'))
          options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } }))
    }
  })
  await page.goto('/')
  const { study } = await openPractice(page)
  await study.getByLabel('练习要求').fill('出两道进程调度题')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('正在读取练习资料', { exact: true })).toBeVisible()
  await study.getByRole('button', { name: '停止' }).click()
  await expect(study.getByText('已停止本轮任务')).toBeVisible()
  await expect(study.getByRole('button', { name: '发送' })).toBeVisible()
  await expect(study.locator('.study-chat__turn')).toHaveCount(1)
  await expect(study.getByRole('button', { name: '打开题库' })).toHaveCount(0)
})

test('a targeted follow-up revises the requested question and carries the untouched picture into its own bank', async ({ page }) => {
  await new MockApi(page).install()
  const jpeg = readFileSync(new URL('./fixtures/frame.jpg', import.meta.url)).toString('base64')
  const requests = await captureQuestions(page, (count, body) => {
    if (body.previous_bank) {
      const previous = body.previous_bank
      return { ...draft(count), title: '修订后', questions: previous.questions.map((q, i) =>
        i === 1 ? { ...q, stem: '在有约束的情况下如何完成第二步？' } : q) }
    }
    const quiz = draft(count)
    quiz.questions[0].figureAssetIds = ['frame-A']
    return { ...quiz, title: '初稿', figureAssets: [{ id: 'frame-A', mimeType: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,' + jpeg, width: 160, height: 90 }] }
  })
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  const prompt = study.getByLabel('练习要求')
  const send = study.getByRole('button', { name: '发送' })
  await prompt.fill('出三道操作顺序练习题')
  await send.click()
  const banks = study.getByRole('button', { name: '打开题库' })
  await expect(banks).toHaveCount(1)
  await prompt.fill('只把第2题改难一点，保留其他题目和配图')
  await send.click()
  await expect(banks).toHaveCount(2)
  expect(requests[1].question_count).toBe(3)
  expect(requests[1].previous_bank.questions[0].figureAssetIds).toEqual(['frame-A'])
  expect(JSON.stringify(requests[1])).not.toContain('base64')
  for (const version of [1, 0]) {
    await banks.nth(version).click()
    const editors = embed.locator('.question-editor')
    await expect(editors).toHaveCount(3)
    await expect.poll(() => editors.first().getByRole('img', { name: '题图 1' }).evaluate((el) => el.naturalWidth)).toBe(160)
    await expect(editors.nth(1).getByRole('textbox', { name: '题干' })).toHaveValue(version ? '在有约束的情况下如何完成第二步？' : '第 2 道，先做什么？')
    await study.getByRole('button', { name: '返回练习对话' }).click()
  }
})

test('video question frames stay with the right question through practice and reload', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  const title = '视频关键帧练习'
  const pictureStem = '看图判断，应该先执行哪个操作？'
  const plainStem = '对齐完成后应执行什么操作？'
  const stemId = 'video-figure-stem'
  const solutionId = 'video-figure-explanation'
  const jpeg = readFileSync(new URL('./fixtures/frame.jpg', import.meta.url)).toString('base64')
  const png = readFileSync(new URL('./fixtures/ocr-course.png', import.meta.url)).toString('base64')
  const requests = await captureQuestions(page, (count) => {
    const quiz = draft(count)
    return {
      ...quiz,
      title,
      figureAssets: [
        { id: stemId, mimeType: 'image/jpeg', dataUrl: `data:image/jpeg;base64,${jpeg}`, width: 160, height: 90 },
        { id: solutionId, mimeType: 'image/png', dataUrl: `data:image/png;base64,${png}`, width: 960, height: 300 },
      ],
      questions: quiz.questions.map((question, index) => ({
        ...question,
        type: 'choice',
        options: [{ label: 'A', text: '选中物体' }, { label: 'B', text: '应用变换' }],
        answer: index === 0 ? 'A' : 'B',
        ...(index === 0
          ? { stem: pictureStem, figureAssetIds: [stemId], explanationFigureAssetIds: [solutionId] }
          : { stem: plainStem }),
      })),
    }
  })

  await page.goto('/')
  await page.locator('.import-control__link').fill(VIDEO)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.composer__input')).toBeVisible()
  const { rail, study, embed } = await openPractice(page)
  const settings = await openQuestionSettings(study, embed)
  await settings.getByRole('checkbox', { name: /测试视频：柚子与药物/ }).check()
  await settings.getByLabel('题目数量').fill('2')
  await settings.getByRole('button', { name: '确认', exact: true }).click()
  await expect(settings).toBeHidden()
  await expect(page.getByRole('dialog', { name: '学习设置窗口' })).toBeHidden()
  await study.getByLabel('练习要求').fill('根据操作画面出题')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 2 道题')).toBeVisible()
  await expect(study.getByText(title, { exact: true }).first()).toBeVisible()
  await expect(study.getByText('1 道含题图', { exact: true })).toBeVisible()
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ session_id: 'job1', question_count: 2, instruction: '根据操作画面出题' })
  await study.locator('.study-chat__result').screenshot({ path: test.info().outputPath('video-question-summary.png'), animations: 'disabled' })

  const figureName = /^题图 \d+$/
  const explanationName = /^解析图 \d+$/
  const editors = embed.locator('.question-editor')
  const first = editors.nth(0)
  const second = editors.nth(1)
  const stemFigure = first.locator('.question-stem-block').getByRole('img', { name: figureName })
  const solutionFigure = first.locator('.question-explanation-block').getByRole('img', { name: explanationName })
  await study.getByRole('button', { name: '打开题库' }).click()
  await expect(first.getByRole('textbox', { name: '题干' })).toHaveValue(pictureStem)
  await expect(second.getByRole('textbox', { name: '题干' })).toHaveValue(plainStem)
  await expect.poll(() => stemFigure.evaluate((image) => image.naturalWidth)).toBe(160)
  await expect.poll(() => solutionFigure.evaluate((image) => image.naturalWidth)).toBe(960)
  await expect(second.getByRole('img', { name: /^(题图|解析图) \d+$/ })).toHaveCount(0)

  await embed.getByRole('button', { name: '保存并练习' }).click()
  await expect(embed.getByRole('slider', { name: '题量' })).toHaveValue('2')
  await embed.getByRole('button', { name: '开始作答' }).click()
  const quiz = embed.locator('.quiz-page')
  const heading = quiz.getByRole('heading', { level: 2 })
  await expect(heading).toBeVisible()
  if (await heading.textContent() === plainStem) {
    await expect(quiz.getByRole('img', { name: figureName })).toHaveCount(0)
    await quiz.getByRole('button', { name: '下一题', exact: true }).click()
  }
  await expect(heading).toHaveText(pictureStem)
  await expect.poll(() => quiz.getByRole('img', { name: figureName }).evaluate((image) => image.naturalWidth)).toBe(160)
  await expect(quiz.getByRole('img', { name: explanationName })).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('video-frame-question.png'), animations: 'disabled' })
  const zoom = quiz.getByRole('button', { name: '放大题图 1' })
  await zoom.click()
  await expect(embed.getByRole('dialog', { name: '题图 1原图' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(zoom).toBeFocused()

  await quiz.getByRole('button', { name: '交卷', exact: true }).click()
  await quiz.getByRole('button', { name: '仍然交卷', exact: true }).click()
  const result = embed.locator('.result-review').filter({ hasText: pictureStem })
  const resultSolution = result.locator('.answer-explanation').getByRole('img', { name: explanationName })
  await expect.poll(() => resultSolution.evaluate((image) => image.naturalWidth)).toBe(960)
  await result.screenshot({ path: test.info().outputPath('video-frame-review.png'), animations: 'disabled' })
  await embed.getByRole('button', { name: '隐藏答案', exact: true }).click()
  await expect(resultSolution).toHaveCount(0)
  await expect(result.getByRole('img', { name: figureName })).toHaveCount(1)

  await page.reload()
  await openStudySection(page, 'knowledge')
  await embed.getByRole('navigation', { name: '工作区' }).getByRole('button', { name: '题库', exact: true }).click()
  await embed.getByRole('listitem').filter({ hasText: title }).getByRole('button', { name: '查看题目', exact: true }).click()
  await expect.poll(() => stemFigure.evaluate((image) => image.naturalWidth)).toBe(160)
  await expect.poll(() => solutionFigure.evaluate((image) => image.naturalWidth)).toBe(960)
  await expect(second.getByRole('img', { name: /^(题图|解析图) \d+$/ })).toHaveCount(0)
})

test('a chat upload is inspected before its repaired questions are opened', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  const requests = await captureQuestions(page)
  const title = '预编题库'
  const sourceFile = `${title}.txt`
  const text = '一、选择题\n1.\n三加二等于几？\nA. 4\nB. 5\nC. 6\n答案：B'
  const stem = '三加二等于几？'
  const phases = []
  await page.route('**/api/study/documents/inspect', (route) => {
    expect(route.request().postDataJSON().material.text).toBe(text)
    phases.push('inspect')
    return route.fulfill({ json: { kind: 'bank' } })
  })
  const job = {
    id: 'chat-bank-job', status: 'processing', stage: 'AI 正在检查原文', mode: 'questions', sourceFile,
    totalBatches: 1, completedBatches: 0, questionCount: 0,
  }
  await page.route('**/api/study/recall/api/ai/imports', (route) => {
    phases.push('organize')
    expect(route.request().postData()).toContain(text)
    return route.fulfill({ status: 202, json: job })
  })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  await page.route(`**/api/study/recall/api/ai/imports/${job.id}`, async (route) => {
    await gate
    return route.fulfill({ json: { ...job, status: 'complete', result: { title, sourceFile, text, questions: [{
      id: 'repaired', type: 'choice', stem, options: [{ label: 'A', text: '4' }, { label: 'B', text: '5' }, { label: 'C', text: '6' }],
      raw: stem, answer: 'B', explanation: '3 加 2 得到 5。', answerSource: 'source', enabled: true, warnings: [], confidence: 1,
    }] } } })
  })
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.locator('input[type="file"]').setInputFiles({ name: sourceFile, mimeType: 'text/plain', buffer: Buffer.from(text) })
  await study.getByRole('button', { name: '发送' }).click()
  try {
    await expect.poll(() => phases).toEqual(['inspect', 'organize'])
    await expect(embed.getByRole('textbox', { name: '题干' })).toHaveCount(0)
    await expect(study.getByRole('button', { name: '返回练习对话' })).toBeVisible()
  } finally { release() }
  await expect(embed.getByRole('textbox', { name: '题干' })).toHaveValue(stem)
  await expect(embed.getByRole('textbox', { name: '标准答案' })).toHaveValue('B')
  await study.getByRole('button', { name: '返回练习对话' }).click()
  await expect(study.getByText('已整理 1 道题')).toBeVisible()
  expect(requests).toHaveLength(0)
})

test('direct Recall import opens a saved bank for practice and preserves the chat draft', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  const requests = await captureQuestions(page)
  const aiImports = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/api/study/recall/api/ai/imports')) {
      aiImports.push(request)
    }
  })
  await page.goto('/')
  const { rail, study, embed } = await openPractice(page)
  const prompt = study.getByLabel('练习要求')
  await prompt.fill('稍后根据视频调整题目')

  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await expect(embed.getByRole('heading', { name: '导入资料出题' })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('recall-direct-import-desktop.png'), animations: 'disabled' })
  await embed.getByRole('radio', { name: '现成题库' }).click()
  const aiReview = embed.getByRole('checkbox', { name: '用 AI 整理题干、选项和答案' })
  await aiReview.uncheck()
  await embed.getByLabel('选择题库文件').setInputFiles({
    name: '直导练习题库.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('1. 三加二等于几？\nA. 4\nB. 5\nC. 6\n答案：B\n'),
  })

  await expect(embed.getByRole('textbox', { name: '题干' })).toHaveValue(/三加二等于几/)
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await expect(embed.getByRole('heading', { name: '开始一轮练习' })).toBeVisible()
  await embed.getByRole('button', { name: '开始作答' }).click()
  await expect(embed.getByText('三加二等于几？', { exact: true })).toBeVisible()
  expect(requests).toHaveLength(0)
  expect(aiImports).toHaveLength(0)

  await expect(study.getByRole('button', { name: '返回练习对话' })).toBeHidden()
  await embed.getByRole('button', { name: '展开学习导航' }).click()
  await study.getByRole('button', { name: '返回练习对话' }).click()
  await expect(prompt).toHaveValue('稍后根据视频调整题目')
  await expect(embed.getByText('三加二等于几？', { exact: true })).toBeHidden()
  await page.reload()
  await openStudySection(page, 'knowledge')
  await expect(embed.getByRole('heading', { name: /直导练习题库/ })).toBeVisible()
})

test('Recall saves the original bank before AI responds and retries from the saved file after reload', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  const title = '先保存的原始题库'
  const sourceFile = `${title}.txt`
  const stem = '三加二等于几？'
  const explanation = '把 2 加到 3 上得到 5，因此答案是 B。'
  const source = `1. ${stem}\nA. 4\nB. 5\nC. 6\n答案：B\n`
  const calls = []
  let releaseFirstUpload
  const firstUploadGate = new Promise((resolve) => { releaseFirstUpload = resolve })
  const job = {
    id: 'organize-first', status: 'processing', stage: '正在识别题库', mode: 'questions',
    completedBatches: 0, totalBatches: 1, questionCount: 0, sourceFile, error: '',
  }
  await page.route('**/api/study/recall/api/ai/imports', async (route) => {
    calls.push(route.request().postData() ?? '')
    if (calls.length === 1) {
      await firstUploadGate
      await route.fulfill({ status: 202, json: job })
      return
    }
    await route.fulfill({ status: 202, json: { ...job, id: 'organize-retry' } })
  })
  let pollsBeforeFailure = 0
  await page.route('**/api/study/recall/api/ai/imports/organize-first', (route) => {
    pollsBeforeFailure += 1
    if (pollsBeforeFailure === 1) return route.fulfill({ status: 502, json: { detail: '模拟临时断线' } })
    return route.fulfill({ json: { ...job, status: 'failed', error: '模拟模型服务不可用' } })
  })
  await page.route('**/api/study/recall/api/ai/imports/organize-retry', (route) => route.fulfill({
    json: {
      ...job, id: 'organize-retry', status: 'complete', stage: '已完成', questionCount: 1,
      result: { title, sourceFile, text: source, questions: [{
        id: 'ai-retry-result', type: 'choice', stem, raw: stem, enabled: true,
        options: [{ label: 'A', text: '4' }, { label: 'B', text: '5' }, { label: 'C', text: '6' }],
        answer: 'B', explanation, answerSource: 'source', confidence: 0.85, warnings: [],
      }] },
    },
  }))

  await page.goto('/')
  const { rail, study, embed } = await openPractice(page)
  const knowledge = page.getByRole('navigation', { name: '学习模块切换' }).getByRole('button', { name: '知识库', exact: true })
  const bank = embed.getByRole('listitem').filter({ hasText: title })
  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await embed.getByRole('radio', { name: '现成题库' }).click()
  await embed.getByRole('checkbox', { name: '用 AI 整理题干、选项和答案' }).check()
  try {
    await embed.getByLabel('选择题库文件').setInputFiles({ name: sourceFile, mimeType: 'text/plain', buffer: Buffer.from(source) })
    await expect.poll(() => calls.length).toBe(1)
    await expect(embed.getByText('原文件已保存，AI 正在检查文档', { exact: true })).toBeVisible()
    await expect(embed.getByRole('textbox', { name: '题干' })).toHaveCount(0)
    const savedSource = await embed.locator('html').evaluate(async (_root, filename) => {
      const read = (request) => new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const db = await read(indexedDB.open('review-slide-tool'))
      try {
        const banks = await read(db.transaction('studySets').objectStore('studySets').getAll())
        const bank = banks.find((candidate) => candidate.sourceFile === filename)
        if (!bank?.sourceAssetId) return null
        const asset = await read(db.transaction('assets').objectStore('assets').get(bank.sourceAssetId))
        return asset?.blob?.text()
      } finally {
        db.close()
      }
    }, sourceFile)
    expect(savedSource).toBe(source)
    await expect(embed.getByRole('button', { name: '保存并练习' })).toHaveCount(0)
    await knowledge.click()
    await expect(bank.getByText('原文件已保存，AI 正在检查文档', { exact: true })).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('recall-bank-before-ai.png'), animations: 'disabled' })
  } finally {
    releaseFirstUpload()
  }

  await expect(bank.getByText('文档检查未完成，原文件已保留', { exact: true })).toBeVisible()
  await expect(bank.getByText('模拟模型服务不可用', { exact: true })).toBeVisible()
  expect(pollsBeforeFailure).toBeGreaterThanOrEqual(2)
  expect(calls).toHaveLength(1)
  await page.reload()
  await openStudySection(page, 'knowledge')
  await expect(bank.getByRole('button', { name: '重试 AI 整理', exact: true })).toBeVisible()
  await bank.getByRole('button', { name: '查看进度', exact: true }).click()
  await expect(embed.getByRole('textbox', { name: '标准答案' })).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('recall-bank-ai-failed.png'), animations: 'disabled' })
  await embed.getByRole('button', { name: '重试 AI 整理', exact: true }).click()
  await expect(embed.getByText(/^AI 整理完成/)).toBeVisible()
  await expect(embed.getByRole('textbox', { name: '解析', exact: true })).toHaveValue(explanation)
  expect(calls).toHaveLength(2)
  expect(calls[0]).toContain(source)
  expect(calls[1]).toContain(source)
  await expect(embed.getByRole('textbox', { name: '题干' })).toHaveValue(stem)
  await embed.getByRole('navigation', { name: '工作区' }).getByRole('button', { name: '题库', exact: true }).click()
  await expect(bank).toHaveCount(1)
})

test('direct Recall material import submits the chosen per-point count and question type', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const mock = new MockApi(page)
  await mock.install()
  const requests = await captureQuestions(page)
  const result = { ...draft(1), title: '直导讲义练习', sourceFile: '直导讲义.txt' }
  const job = {
    id: 'recall-import-test', status: 'complete', stage: '已完成', mode: 'material',
    completedBatches: 1, totalBatches: 1, questionCount: 1, knowledgeCount: 1, sourceFile: result.sourceFile, error: '', result,
  }
  let uploaded = ''
  await page.route('**/api/study/recall/api/ai/imports', async (route) => {
    uploaded = route.request().postData() || ''
    await route.fulfill({ json: job })
  })
  await page.route(`**/api/study/recall/api/ai/imports/${job.id}`, (route) => route.fulfill({ json: job }))

  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await expect(embed.getByRole('radio', { name: '学习资料' })).toBeChecked()
  const importer = embed.getByRole('region', { name: '上传资料' })
  await expect(importer.getByRole('button', { name: '设置', exact: true })).toBeVisible()
  const count = embed.getByRole('group', { name: '每个知识点出题数' })
  await count.getByRole('button', { name: '增加' }).click()
  await expect(count.locator('output')).toHaveText('3')
  await embed.getByRole('button', { name: '选择出题题型' }).click()
  const types = embed.getByRole('dialog', { name: '出题题型' })
  await types.getByRole('button', { name: '清空', exact: true }).click()
  await types.getByRole('checkbox', { name: '简答题' }).check()
  await types.getByRole('button', { name: '确认' }).click()
  await expect(types).toBeHidden()
  await expect(embed.getByLabel('选择题库文件')).toHaveAttribute('multiple', '')
  await page.screenshot({ path: test.info().outputPath('recall-direct-import-mobile.png'), animations: 'disabled' })
  await embed.getByLabel('选择题库文件').setInputFiles({
    name: result.sourceFile,
    mimeType: 'text/plain',
    buffer: Buffer.from('讲义：对齐物体，再应用变换。'),
  })

  await expect(embed.getByRole('heading', { name: result.title })).toBeVisible()
  expect(uploaded).toContain('name="mode"\r\n\r\nmaterial')
  expect(uploaded).toContain('name="perPoint"\r\n\r\n3')
  expect(uploaded).toContain('name="types"\r\n\r\nshort')
  expect(requests).toHaveLength(0)
})

test('Recall keeps Word figures with the right question and shows solution figures only after practice', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  const stems = ['读题图，选择符合图示的选项。', '这一题只有文字内容。']
  const assignedIds = ['word-figure-a', 'word-figure-b']
  const unassignedId = 'word-figure-c'
  const solutionId = 'word-figure-solution'
  const jpeg = readFileSync(new URL('./fixtures/frame.jpg', import.meta.url)).toString('base64')
  const png = readFileSync(new URL('./fixtures/ocr-course.png', import.meta.url)).toString('base64')
  const figureAssets = [
    { id: assignedIds[0], mimeType: 'image/jpeg', dataUrl: `data:image/jpeg;base64,${jpeg}`, width: 160, height: 90 },
    { id: assignedIds[1], mimeType: 'image/png', dataUrl: `data:image/png;base64,${png}`, width: 960, height: 300 },
    { id: unassignedId, mimeType: 'image/jpeg', dataUrl: `data:image/jpeg;base64,${jpeg}`, width: 160, height: 90 },
    { id: solutionId, mimeType: 'image/jpeg', dataUrl: `data:image/jpeg;base64,${jpeg}`, width: 160, height: 90 },
  ]
  const questions = stems.map((stem, index) => ({
    id: `word-question-${index + 1}`, type: 'choice', stem, raw: stem, enabled: true,
    options: [{ label: 'A', text: '选项甲' }, { label: 'B', text: '选项乙' }],
    answer: 'A', answerSource: 'source', confidence: 0.85, warnings: [],
    ...(index === 0 ? { figureAssetIds: assignedIds, explanationFigureAssetIds: [solutionId] } : {}),
  }))
  const title = 'Word 配图题库'
  const sourceFile = `${title}.docx`
  const job = {
    id: 'recall-word-figures', status: 'complete', stage: '已完成', mode: 'questions',
    completedBatches: 1, totalBatches: 1, questionCount: questions.length, sourceFile, error: '',
    result: { title, text: '', sourceFile, questions, figureAssets, unassignedFigureAssetIds: [unassignedId] },
  }
  await page.route('**/api/study/recall/api/ai/imports', (route) => route.fulfill({ json: job }))
  await page.route(`**/api/study/recall/api/ai/imports/${job.id}`, (route) => route.fulfill({ json: job }))

  await page.goto('/')
  const { rail, study, embed } = await openPractice(page)
  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await embed.getByRole('radio', { name: '现成题库' }).click()
  await embed.getByRole('checkbox', { name: '用 AI 整理题干、选项和答案' }).check()
  await embed.getByLabel('选择题库文件').setInputFiles({
    name: sourceFile,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: Buffer.from('DOCX upload for the mocked Recall API'),
  })

  const editors = embed.locator('.question-editor')
  const first = editors.nth(0)
  const second = editors.nth(1)
  const figureName = /^题图 \d+$/
  const firstFigures = first.getByRole('img', { name: figureName })
  const secondFigures = second.getByRole('img', { name: figureName })
  const firstStemBlock = first.locator('.question-stem-block')
  const explanationName = /^解析图 \d+$/
  await expect(firstStemBlock.getByRole('textbox', { name: '题干' })).toHaveValue(stems[0])
  await expect(second.getByRole('textbox', { name: '题干' })).toHaveValue(stems[1])
  await expect(firstFigures).toHaveCount(2)
  await expect(firstStemBlock.getByRole('img', { name: figureName })).toHaveCount(2)
  await expect.poll(() => firstFigures.evaluateAll((images) => images.map((image) => image.naturalWidth))).toEqual([160, 960])
  await expect(secondFigures).toHaveCount(0)
  await expect(first.locator('.question-explanation-block').getByRole('img', { name: explanationName })).toHaveCount(1)
  await expect(embed.getByRole('button', { name: '关联到所选题', exact: true })).toHaveCount(0)
  await expect(embed.getByText(/^待分配题图/)).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('recall-word-figures-preview.png'), animations: 'disabled' })

  await embed.getByRole('button', { name: '保存并练习' }).click()
  await expect(embed.getByRole('slider', { name: '题量' })).toHaveValue('2')
  await embed.getByRole('button', { name: '开始作答' }).click()
  const quiz = embed.locator('.quiz-page')
  const quizHeading = quiz.getByRole('heading', { level: 2 })
  const quizFigures = quiz.getByRole('img', { name: figureName })
  const nextQuestion = quiz.getByRole('button', { name: '下一题', exact: true })
  await expect(quizHeading).toBeVisible()
  const startsWithPlainQuestion = await quizHeading.textContent() === stems[1]
  if (startsWithPlainQuestion) {
    await expect(quizFigures).toHaveCount(0)
    await nextQuestion.click()
  }
  await expect(quizHeading).toHaveText(stems[0])
  await expect(quizFigures).toHaveCount(2)
  await expect(quiz.locator('.question-stem-block').getByRole('img', { name: figureName })).toHaveCount(2)
  await expect(quiz.getByRole('img', { name: explanationName })).toHaveCount(0)
  await expect.poll(() => quizFigures.evaluateAll((images) => images.map((image) => image.naturalWidth))).toEqual([160, 960])
  await page.screenshot({ path: test.info().outputPath('recall-word-figures-quiz.png'), animations: 'disabled' })
  if (!startsWithPlainQuestion) {
    await nextQuestion.click()
    await expect(quizHeading).toHaveText(stems[1])
    await expect(quizFigures).toHaveCount(0)
  }

  await quiz.getByRole('button', { name: '交卷', exact: true }).click()
  await quiz.getByRole('button', { name: '仍然交卷', exact: true }).click()
  const picturedResult = embed.locator('.result-review').filter({ hasText: stems[0] })
  await expect(picturedResult.locator('.answer-explanation').getByRole('img', { name: explanationName })).toHaveCount(1)
  await embed.getByRole('button', { name: '隐藏答案', exact: true }).click()
  await expect(picturedResult.getByRole('img', { name: explanationName })).toHaveCount(0)
  await expect(picturedResult.getByRole('img', { name: figureName })).toHaveCount(2)

  await page.reload()
  await openStudySection(page, 'knowledge')
  const bank = embed.getByRole('listitem').filter({ hasText: title })
  await bank.getByRole('button', { name: '查看题目', exact: true }).click()
  await expect.poll(() => firstFigures.evaluateAll((images) => images.map((image) => image.naturalWidth))).toEqual([160, 960])
  await expect(secondFigures).toHaveCount(0)
  await expect(first.getByRole('img', { name: explanationName })).toHaveCount(1)
})

function wordParagraphs(paragraphs) {
  const body = paragraphs.map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('')
  return zipFiles([
    ['[Content_Types].xml', `
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      </Types>`],
    ['_rels/.rels', `
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`],
    ['word/document.xml', `
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>${body}</w:body>
      </w:document>`],
  ])
}

test('Word intake restores the skipped question, isolates a key conflict and a missing figure, and grades only the usable row', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  const sourceFile = '进程与调度.docx'
  const stem = '哪一项询问进程的定义？'
  const skipped = '什么是进程？'
  const wordFile = wordParagraphs([
    '一、选择题', `1. ${stem}`, `A. ${skipped}`, 'B. 什么是线程？', '答案：A',
    `2. ${skipped}`, 'A. 一条指令', 'B. 运行的程序', '答案：B',
    '3. 据图 2-1 计算周转时间。', 'A. 1 秒', 'B. 2 秒', '答案：A',
  ])
  const job = {
    id: 'partial-choice-result', status: 'complete', mode: 'questions', sourceFile,
    result: { title: '进程与调度', sourceFile, text: '', questions: [{
      id: 'first', type: 'choice', stem, raw: stem, answer: 'B', answerSource: 'source', enabled: true,
      options: [{ label: 'A', text: skipped }, { label: 'B', text: '什么是线程？' }], confidence: 1, warnings: [],
    }] },
  }
  await page.route('**/api/study/recall/api/ai/imports', route => route.fulfill({ json: job }))
  await page.route(`**/api/study/recall/api/ai/imports/${job.id}`, route => route.fulfill({ json: job }))
  await page.route('**/api/study/recall/api/ai/answers/explain/batch', route => {
    const rows = route.request().postDataJSON().questions
    expect(rows.map(row => row.stem)).toEqual([skipped])
    return route.fulfill({ json: { explanations: { [rows[0].id]: '进程是程序的一次执行过程。' } } })
  })
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await embed.getByRole('radio', { name: '现成题库' }).click()
  await embed.getByRole('checkbox', { name: '用 AI 整理题干、选项和答案' }).check()
  await embed.getByLabel('选择题库文件').setInputFiles({
    name: sourceFile, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: wordFile,
  })
  await expect(embed.locator('.organization-status')).toContainText('补回 2 道')
  await expect(embed.locator('.question-editor')).toHaveCount(3)
  await expect(embed.getByRole('button', { name: '查看 2 道待核对题' })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('bank-checked.png'), animations: 'disabled' })
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await expect(embed.getByRole('slider', { name: '题量' })).toHaveValue('1')
  await embed.getByRole('button', { name: '开始作答' }).click()
  const quiz = embed.locator('.quiz-page')
  await expect(quiz.getByRole('heading', { level: 2 })).toHaveText(skipped)
  await quiz.getByRole('radio', { name: '交卷判' }).click()
  await quiz.getByRole('button', { name: /运行的程序/ }).click()
  await quiz.getByRole('button', { name: '交卷', exact: true }).click()
  await expect(embed.locator('.result-hero__score .metric-xxl')).toHaveText('100')
  await expect(embed.locator('.result-review')).toContainText(skipped)
  await page.screenshot({ path: test.info().outputPath('bank-submitted.png'), animations: 'disabled' })
})

test('a click as the study frame reports ready opens import exactly once', async ({ page }) => {
  await new MockApi(page).install()
  await captureQuestions(page)
  await page.addInitScript(() => {
    if (window === window.parent) return
    window.importCommands = 0
    window.addEventListener('message', ({ source, origin, data }) => {
      if (source === window.parent && origin === location.origin &&
          data?.channel === 'frameseek-study' && data.type === 'open-import') window.importCommands++
    })
  })
  // Attach after the host listener but before the real iframe can announce readiness.
  // Click in the same event dispatch, before React commits the host's new ready state.
  await page.route('**/study/index.html', async route => {
    await page.getByRole('button', { name: '导入资料出题', exact: true }).evaluate(button => {
      window.addEventListener('message', function onReady({ source, origin, data }) {
        if (source !== document.querySelector('iframe[title="学习工作台"]')?.contentWindow ||
            origin !== location.origin || data?.channel !== 'frameseek-study' || data.type !== 'ready') return
        window.removeEventListener('message', onReady)
        button.click()
      })
    })
    await route.continue()
  })
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await expect(embed.getByRole('radio', { name: '现成题库' })).toBeVisible()
  await expect(study.getByRole('button', { name: '正在打开导入' })).toHaveCount(0)
  expect(await embed.locator('html').evaluate(() => window.importCommands)).toBe(1)
})

test('Recall keeps Word source sections and automatically suggests an answer with an explanation for a blank', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  const choice = '哪种资源由操作系统分配？'
  const blank = '管理进程和内存的软件称为____。'
  const short = '简述时间片轮转的用途。'
  const application = '计算 2 秒和 4 秒两个作业的平均周转时间。'
  const title = '按原文题型分组示例'
  const sourceFile = `${title}.docx`
  const paragraphs = [
    '第一章 示例', '一．选择题', `1．${choice}`, 'A．内存', 'B．源代码', '答案：A',
    '二．填空题', `1．${blank}`,
    '三．简答题', `1．${short}`, '答：轮流给就绪进程分配处理机时间。',
    '四．应用题', `1．${application}`, '解：(2 + 4) / 2 = 3 秒。',
  ]
  const wordFile = wordParagraphs(paragraphs)

  // Even when upstream calls the blank a short-answer item, the Word section is authoritative.
  const job = {
    id: 'word-sections-job', status: 'complete', stage: '整理完成', mode: 'questions',
    sourceFile, completedBatches: 1, totalBatches: 1, questionCount: 1,
    result: {
      title, sourceFile, text: '', questions: [{
        id: 'upstream-blank', type: 'short', stem: blank, raw: blank, options: [], answer: '',
        answerSource: 'missing', confidence: 0.75, warnings: [], enabled: true,
      }],
    },
  }
  await page.route('**/api/study/recall/api/ai/imports', (route) => route.fulfill({ json: job }))
  await page.route(`**/api/study/recall/api/ai/imports/${job.id}`, (route) => route.fulfill({ json: job }))
  const suggestions = []
  const answer = '操作系统'
  const explanation = '操作系统统一管理进程、内存和设备资源。'
  await page.route('**/api/study/recall/api/ai/answers/suggest', (route) => {
    const payload = route.request().postDataJSON()
    suggestions.push(payload)
    const proposed = Object.fromEntries(payload.questions.filter(({ stem }) => stem === blank).map(({ id }) =>
      [id, { suggestedAnswer: answer, answerRepairNote: explanation }],
    ))
    return route.fulfill({ json: { suggestions: proposed } })
  })

  await page.goto('/')
  const { rail, study, embed } = await openPractice(page)
  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await embed.getByRole('radio', { name: '现成题库' }).click()
  await embed.getByRole('checkbox', { name: '用 AI 整理题干、选项和答案' }).check()
  await embed.getByLabel('选择题库文件').setInputFiles({
    name: sourceFile, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: wordFile,
  })

  const categories = embed.getByRole('group', { name: '按原文题型筛选' })
  const cards = embed.locator('article')
  const titleInputs = embed.getByRole('textbox', { name: '题干', exact: true })
  await expect(categories.getByRole('button')).toHaveText(['全部题型', '选择题 1', '填空题 1', '简答题 1', '应用题 1'])
  await expect(cards).toHaveCount(4)
  await expect(titleInputs).toHaveCount(3)
  expect(await titleInputs.evaluateAll((inputs) => inputs.map((input) => input.value))).toEqual([choice, blank, short])
  await expect(cards.nth(3)).toContainText(application)

  await categories.getByRole('button', { name: '应用题 1', exact: true }).click()
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText(application)
  await expect(embed.getByRole('combobox', { name: '题型', exact: true })).toHaveText('计算题')

  await categories.getByRole('button', { name: '填空题 1', exact: true }).click()
  await expect(titleInputs).toHaveValue(blank)
  await expect(embed.getByRole('textbox', { name: '标准答案', exact: true })).toHaveValue('')
  await expect(embed.getByText(`AI 建议答案：${answer}`, { exact: true })).toBeVisible()
  await expect(embed.getByText(explanation, { exact: true })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('recall-word-source-sections.png'), animations: 'disabled' })
  expect(suggestions).toHaveLength(1)
  expect(suggestions[0].questions).toEqual([expect.objectContaining({ stem: blank, type: 'blank', options: [] })])

  const practiceTypes = embed.getByRole('dialog', { name: '练习题型', exact: true })
  await embed.getByRole('button', { name: '保存并练习', exact: true }).click()
  await embed.getByRole('button', { name: '选择练习题型', exact: true }).click()
  await expect(practiceTypes.getByRole('checkbox')).toHaveCount(3)
  await expect(practiceTypes.getByRole('checkbox', { name: '填空题', exact: true })).toHaveCount(0)
  await expect(practiceTypes.getByRole('checkbox', { name: '应用题', exact: true })).toBeVisible()
  await practiceTypes.getByRole('button', { name: '取消', exact: true }).click()
  await embed.getByRole('button', { name: '核对题目', exact: true }).click()
  await categories.getByRole('button', { name: '填空题 1', exact: true }).click()
  await embed.getByRole('button', { name: '待确认 1', exact: true }).click()
  await expect(categories.getByRole('button', { name: '填空题 1', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(categories.getByRole('button', { name: '应用题 0', exact: true })).toBeVisible()

  await embed.getByRole('button', { name: '确认 AI 建议', exact: true }).click()
  await expect(embed.getByRole('button', { name: '待确认 0', exact: true })).toBeVisible()
  await embed.getByRole('button', { name: '全部 4', exact: true }).click()
  await expect(embed.getByRole('textbox', { name: '标准答案', exact: true })).toHaveValue(answer)
  await expect(embed.getByRole('textbox', { name: '解析', exact: true })).toHaveValue(explanation)
  await expect.poll(() => storedQuestionFields(embed, title, blank)).toEqual({ answer, explanation })

  await page.reload()
  await openStudySection(page, 'knowledge')
  const bank = embed.getByRole('listitem').filter({ hasText: title })
  await bank.getByRole('button', { name: '查看题目', exact: true }).click()
  await categories.getByRole('button', { name: '填空题 1', exact: true }).click()
  await expect(embed.getByRole('textbox', { name: '标准答案', exact: true })).toHaveValue(answer)
  await expect(embed.getByRole('textbox', { name: '解析', exact: true })).toHaveValue(explanation)
  expect(suggestions).toHaveLength(1)

  await embed.getByRole('button', { name: '保存并练习', exact: true }).click()
  await embed.getByRole('button', { name: '选择练习题型', exact: true }).click()
  await expect(practiceTypes.getByRole('checkbox')).toHaveCount(4)
  for (const section of ['选择题', '填空题', '简答题', '应用题']) {
    const checkbox = practiceTypes.getByRole('checkbox', { name: section, exact: true })
    await expect(checkbox.locator('..')).toContainText('1 题')
  }
  await page.screenshot({ path: test.info().outputPath('recall-practice-source-sections.png'), animations: 'disabled' })
  await practiceTypes.getByRole('button', { name: '清空', exact: true }).click()
  await practiceTypes.getByRole('checkbox', { name: '应用题', exact: true }).check()
  await practiceTypes.getByRole('button', { name: '确认', exact: true }).click()
  await expect(embed.getByRole('slider', { name: '题量' })).toHaveAttribute('max', '1')
  await embed.getByRole('button', { name: '开始作答', exact: true }).click()
  const quiz = embed.locator('.quiz-page')
  await expect(quiz.getByRole('heading', { level: 2 })).toHaveText(application)
  await expect(quiz.getByRole('textbox', { name: '计算过程' })).toBeVisible()
})

test('Recall honors the local-only import setting without offering per-card model requests', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  const requests = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/api\/ai\/answers\//.test(new URL(request.url()).pathname)) requests.push(request.url())
  })
  const source = [
    '一、选择题',
    '1. 哪一项是质数？', 'A. 4', 'B. 5',
    '2. 三加二等于几？', 'A. 5', 'B. 6', '答案：A',
  ].join('\n')
  const title = '本地导入缺答案练习'

  await page.goto('/')
  const { rail, study, embed } = await openPractice(page)
  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await embed.getByRole('radio', { name: '现成题库' }).click()
  await embed.getByRole('checkbox', { name: '用 AI 整理题干、选项和答案' }).uncheck()
  await embed.getByLabel('选择题库文件').setInputFiles({
    name: `${title}.txt`, mimeType: 'text/plain', buffer: Buffer.from(source),
  })

  const editors = embed.locator('.question-editor')
  await expect(editors).toHaveCount(2)
  await expect(editors.first().getByRole('textbox', { name: '标准答案', exact: true })).toHaveValue('')
  await expect(editors.last().getByRole('textbox', { name: '标准答案', exact: true })).toHaveValue('A')

  await page.reload()
  await openStudySection(page, 'knowledge')
  const bank = embed.getByRole('listitem').filter({ hasText: title })
  await bank.getByRole('button', { name: '查看题目', exact: true }).click()
  await expect(editors.first().getByRole('textbox', { name: '标准答案', exact: true })).toHaveValue('')
  await expect(editors.last().getByRole('textbox', { name: '解析', exact: true })).toHaveValue('')
  await expect(embed.getByRole('button', { name: 'AI 给答案', exact: true })).toHaveCount(0)
  await expect(embed.getByRole('button', { name: 'AI 生成解析', exact: true })).toHaveCount(0)
  expect(requests).toHaveLength(0)
})

test('Recall supplements existing banks automatically and keeps explanations through review', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  const title = '旧版题库自动补全'
  const missing = {
    id: 'old-missing', type: 'choice', stem: '哪一项是质数？', answer: '', answerSource: 'missing',
    options: [{ label: 'A', text: '4' }, { label: 'B', text: '5' }],
  }
  const known = {
    id: 'old-known', type: 'choice', stem: '三加二等于几？', answer: 'B', answerSource: 'source',
    options: [{ label: 'A', text: '4' }, { label: 'B', text: '5' }],
  }
  const handEdited = {
    id: 'old-manual', type: 'choice', stem: '五减二等于几？', answer: 'A', answerSource: 'source', explanation: '我已经写好的解析。',
    options: [{ label: 'A', text: '3' }, { label: 'B', text: '5' }],
  }
  const explanation = '从 3 开始数 2 个数，得到 5。'
  const reason = '5 的正因数只有 1 和 5。'
  const suggestions = []
  const explanations = []
  let releaseExplanations
  const explanationGate = new Promise((resolve) => { releaseExplanations = resolve })
  await page.route('**/api/study/recall/api/ai/answers/suggest', (route) => {
    suggestions.push(route.request().postDataJSON())
    return route.fulfill({ json: { suggestions: { [missing.id]: { suggestedAnswer: 'B', answerRepairNote: reason } } } })
  })
  await page.route('**/api/study/recall/api/ai/answers/explain/batch', async (route) => {
    explanations.push(route.request().postDataJSON())
    await explanationGate
    await route.fulfill({ json: { explanations: { [known.id]: explanation } } })
  })

  await page.goto('/')
  const { rail, study, embed } = await openPractice(page)
  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await expect(embed.getByRole('heading', { name: '导入资料出题' })).toBeVisible()
  await embed.locator('html').evaluate(async (_root, seed) => {
    const opened = indexedDB.open('review-slide-tool')
    const db = await new Promise((resolve, reject) => {
      opened.onsuccess = () => resolve(opened.result)
      opened.onerror = () => reject(opened.error)
    })
    try {
      const tx = db.transaction('studySets', 'readwrite')
      const timestamp = Date.now()
      tx.objectStore('studySets').put({
        id: 'legacy-mixed-bank', title: seed.title, sourceFile: `${seed.title}.txt`,
        origin: 'questions', createdAt: timestamp, updatedAt: timestamp,
        questions: seed.questions.map((question) => ({
          ...question, raw: question.stem, warnings: [], enabled: true, confidence: 0.95,
        })),
      })
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve
        tx.onerror = () => reject(tx.error)
      })
    } finally { db.close() }
  }, { title, questions: [missing, known, handEdited] })

  await page.reload()
  await openStudySection(page, 'knowledge')
  const bank = embed.getByRole('listitem').filter({ hasText: title })
  await bank.getByRole('button', { name: '查看题目', exact: true }).click()
  const editors = embed.locator('.question-editor')
  const missingEditor = editors.nth(0)
  const knownEditor = editors.nth(1)
  const knownAnswerInput = knownEditor.getByRole('textbox', { name: '标准答案', exact: true })
  const knownAnalysisInput = knownEditor.getByRole('textbox', { name: '解析', exact: true })
  try {
    await expect(knownAnswerInput).toHaveValue('B')
    await expect(knownAnalysisInput).toHaveValue('')
    await expect.poll(() => explanations.length).toBe(1)
    await expect(embed.getByRole('button', { name: 'AI 给答案', exact: true })).toHaveCount(0)
    await expect(embed.getByRole('button', { name: 'AI 生成解析', exact: true })).toHaveCount(0)
  } finally {
    releaseExplanations()
  }
  await expect(knownAnalysisInput).toHaveValue(explanation)
  await expect(knownAnswerInput).toHaveValue('B')
  await expect(editors.nth(2).getByRole('textbox', { name: '解析', exact: true })).toHaveValue(handEdited.explanation)
  expect(explanations[0].questions).toEqual([expect.objectContaining({
    id: known.id, stem: known.stem, options: known.options, answer: 'B',
  })])

  await expect(missingEditor.getByText('AI 建议答案：B', { exact: true })).toBeVisible()
  await expect(missingEditor.getByText(reason, { exact: true })).toBeVisible()
  await expect(missingEditor.getByRole('textbox', { name: '标准答案', exact: true })).toHaveValue('')
  expect(suggestions).toHaveLength(1)
  expect(suggestions[0].questions).toEqual([expect.objectContaining({
    id: missing.id, type: 'choice', stem: missing.stem, options: missing.options,
  })])
  await missingEditor.getByRole('button', { name: '确认 AI 建议', exact: true }).click()
  await expect(missingEditor.getByRole('textbox', { name: '标准答案', exact: true })).toHaveValue('B')
  await expect(missingEditor.getByRole('textbox', { name: '解析', exact: true })).toHaveValue(reason)
  await expect.poll(() => storedQuestionFields(embed, title, missing.stem)).toEqual({ answer: 'B', explanation: reason })

  await page.reload()
  await openStudySection(page, 'knowledge')
  await bank.getByRole('button', { name: '查看题目', exact: true }).click()
  await expect(knownAnalysisInput).toHaveValue(explanation)
  await expect(knownAnswerInput).toHaveValue('B')
  await expect(missingEditor.getByRole('textbox', { name: '解析', exact: true })).toHaveValue(reason)
  await page.screenshot({ path: test.info().outputPath('recall-existing-bank-auto-explanations.png'), animations: 'disabled' })
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  const quiz = embed.locator('.quiz-page')
  await expect(quiz.getByText(explanation, { exact: true })).toHaveCount(0)
  await quiz.getByRole('button', { name: '交卷', exact: true }).click()
  await quiz.getByRole('button', { name: '仍然交卷', exact: true }).click()
  const result = embed.locator('.result-review').filter({ hasText: known.stem })
  await expect(result.locator('.answer-explanation').getByText(explanation, { exact: true })).toBeVisible()
  await embed.getByRole('button', { name: '隐藏答案', exact: true }).click()
  await expect(result.getByText(explanation, { exact: true })).toHaveCount(0)
  expect(suggestions).toHaveLength(1)
  expect(explanations).toHaveLength(1)
})

test('Recall keeps conflicting keys and incomplete choices out of practice until confirmed', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  const stems = [
    '第一题：哪一项是进程状态？',
    '第二题：哪一项是内存管理策略？',
    '第三题：哪一项是调度算法？',
    '第四题：哪一项是文件系统？',
    '第五题：哪一项是常见调度策略？',
  ]
  const questions = stems.map((stem, index) => ({
    id: `import-${index + 1}`, type: 'choice', stem, raw: stem, enabled: true,
    options: [{ label: 'A', text: '选项甲' }, { label: 'B', text: '选项乙' }],
    answer: 'A', answerSource: 'source', confidence: 0.85, warnings: [],
  }))
  Object.assign(questions[1], {
    answer: '', answerSource: 'missing', answerNeedsReview: true,
    suggestedAnswer: 'B', answerRepairNote: '原文参考答案标明 B',
    warnings: ['答案与选项不匹配：整理结果为「D」，请对照原文确认标准答案'],
  })
  Object.assign(questions[3], {
    answer: '', answerSource: 'missing', answerNeedsReview: true,
    warnings: ['答案与选项不匹配：整理结果为「E」，请对照原文确认标准答案'],
  })
  Object.assign(questions[4], {
    options: [{ label: 'A', text: '原文选项甲' }],
    answer: '', answerSource: 'missing', answerNeedsReview: true, optionNeedsReview: true,
    suggestedOptions: [{ label: 'A', text: '原文选项甲' }, { label: 'B', text: '找回的原文选项乙' }],
    suggestedAnswer: 'B', answerRepairNote: '原文列出了两个选项，参考答案为 B',
    warnings: ['选项不完整或重复，请对照原文核对选项'],
  })
  const sourceFile = '待核对答案的题库.docx'
  const job = {
    id: 'recall-answer-conflict', status: 'complete', stage: '已完成', mode: 'questions',
    completedBatches: 1, totalBatches: 1, questionCount: questions.length, sourceFile, error: '',
    result: { title: '待核对答案的题库', text: '', sourceFile, questions },
  }
  await page.route('**/api/study/recall/api/ai/imports', (route) => route.fulfill({ json: job }))
  await page.route(`**/api/study/recall/api/ai/imports/${job.id}`, (route) => route.fulfill({ json: job }))

  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await embed.getByRole('radio', { name: '现成题库' }).click()
  await embed.getByRole('checkbox', { name: '用 AI 整理题干、选项和答案' }).check()
  await embed.getByLabel('选择题库文件').setInputFiles({
    name: sourceFile,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: Buffer.from('Unreadable Word file for the mocked AI fallback'),
  })

  const stemInputs = embed.getByRole('textbox', { name: '题干' })
  await expect(stemInputs).toHaveCount(5)
  expect(await stemInputs.evaluateAll((inputs) => inputs.map((input) => input.value))).toEqual(stems)
  await embed.getByRole('button', { name: '批量', exact: true }).click()
  await embed.getByRole('button', { name: '全部启用', exact: true }).click()
  await expect(embed.getByText(/5 题 · 启用 2/)).toBeVisible()
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await expect(embed.getByRole('slider', { name: '题量' })).toHaveAttribute('max', '2')
  await embed.getByRole('button', { name: '核对题目', exact: true }).click()

  await embed.getByRole('button', { name: '待确认 3' }).click()
  await expect(stemInputs).toHaveCount(3)
  await expect(stemInputs.first()).toHaveValue(stems[1])
  const suggested = embed.locator('.question-editor').filter({ hasText: /答案与选项不匹配.*D/ })
  await expect(suggested.getByText(/AI 建议答案[：:]\s*B/)).toBeVisible()
  await expect(suggested.getByText('原文参考答案标明 B')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('recall-answer-conflict.png'), animations: 'disabled' })
  const suggestedAnswer = suggested.getByRole('textbox', { name: '标准答案' })
  const confirmSuggestion = suggested.getByRole('button', { name: '确认 AI 建议', exact: true })
  await expect(suggestedAnswer).toHaveValue('')
  await suggestedAnswer.fill('D')
  await expect(suggested.getByRole('button', { name: '确认答案', exact: true })).toBeDisabled()
  await suggestedAnswer.fill('')
  await expect(embed.getByText(/5 题 · 启用 2/)).toBeVisible()
  await confirmSuggestion.click()
  await expect(embed.getByRole('button', { name: '待确认 2' })).toBeVisible()
  await expect(embed.getByText(/5 题 · 启用 3/)).toBeVisible()

  const manual = embed.locator('.question-editor').filter({ hasText: /答案与选项不匹配.*E/ })
  const manualAnswer = manual.getByRole('textbox', { name: '标准答案' })
  await expect(manual.getByRole('textbox', { name: '题干' })).toHaveValue(stems[3])
  await expect(manualAnswer).toHaveValue('')
  await expect(manual.getByRole('button', { name: '确认 AI 建议', exact: true })).toHaveCount(0)
  await manualAnswer.fill('A')
  await manual.getByRole('button', { name: '确认答案', exact: true }).click()
  await expect(embed.getByRole('button', { name: '待确认 1' })).toBeVisible()
  await expect(embed.getByText(/5 题 · 启用 4/)).toBeVisible()

  const incomplete = embed.locator('.question-editor')
  await expect(incomplete.getByRole('textbox', { name: '题干' })).toHaveValue(stems[4])
  await expect(incomplete.getByRole('textbox', { name: '选项 1 内容' })).toHaveValue('原文选项甲')
  await expect(incomplete.getByRole('textbox', { name: '选项 2 内容' })).toHaveCount(0)
  await expect(incomplete.getByRole('textbox', { name: '标准答案' })).toHaveValue('')
  await expect(incomplete.getByRole('list', { name: 'AI 建议选项' })).toContainText('找回的原文选项乙')
  await expect(incomplete.getByText(/AI 建议答案[：:]\s*B/)).toBeVisible()
  await expect(incomplete.getByText('原文列出了两个选项，参考答案为 B')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('recall-incomplete-options.png'), animations: 'disabled' })
  await incomplete.getByRole('button', { name: '确认 AI 建议', exact: true }).click()
  await expect(embed.getByRole('button', { name: '待确认 0' })).toBeVisible()
  await expect(embed.getByText(/5 题 · 启用 5/)).toBeVisible()
  await embed.getByRole('button', { name: '全部 5' }).click()
  await expect(embed.getByRole('textbox', { name: '标准答案' }).nth(1)).toHaveValue('B')
  const repaired = embed.locator('.question-editor').nth(4)
  await expect(repaired.getByRole('textbox', { name: '选项 2 标号' })).toHaveValue('B')
  await expect(repaired.getByRole('textbox', { name: '选项 2 内容' })).toHaveValue('找回的原文选项乙')
  await expect(repaired.getByRole('textbox', { name: '标准答案' })).toHaveValue('B')
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await expect(embed.getByRole('slider', { name: '题量' })).toHaveAttribute('max', '5')
})

test('lecture notes generate questions and a new topic can search the web', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  const requests = await captureQuestions(page)
  await page.route('**/api/study/documents/inspect', (route) => route.fulfill({ json: { kind: 'material' } }))
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.locator('input[type="file"]').setInputFiles({
    name: '归一化讲义.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('第一章 归一化\n归一化把特征值映射到指定区间。最大最小值会影响这个过程。'),
  })
  const settings = await openQuestionSettings(study, embed)
  await settings.getByLabel('题目数量').fill('2')
  await settings.getByRole('button', { name: '确认', exact: true }).click()
  await expect(settings).toBeHidden()
  await expect(page.getByRole('dialog', { name: '学习设置窗口' })).toBeHidden()
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 2 道题')).toBeVisible()
  expect(requests[0]).toMatchObject({ question_count: 2, material: { text: expect.stringContaining('归一化把特征值映射') } })
  expect(requests[0]).not.toHaveProperty('topic')

  await study.getByRole('button', { name: '新对话' }).click()
  await study.getByLabel('练习要求').fill('线性方程怎么解？')
  await expect(study.getByRole('button', { name: '联网' })).toHaveAttribute('aria-pressed', 'true')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 2 道题')).toBeVisible()
  expect(requests[1]).toMatchObject({ question_count: 2, topic: '线性方程怎么解？', web: true })
  expect(requests[1]).not.toHaveProperty('previous_bank')
  expect(requests[1]).not.toHaveProperty('material')
})

test('question settings fit on mobile and cancel preserves the applied source and count', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const mock = new MockApi(page)
  mock.addSession('history-alpha', { title: '第一堂视频课' })
  mock.addSession('history-beta', { title: '第二堂视频课' })
  await mock.install()
  const requests = await captureQuestions(page)
  await page.goto('/')
  const { study, embed } = await openPractice(page)

  const dialog = await openQuestionSettings(study, embed, '从历史对话出题')
  await expect(dialog).toHaveAttribute('aria-modal', 'true')
  const count = dialog.getByLabel('题目数量')
  const firstVideo = dialog.getByRole('checkbox', { name: /第一堂视频课/ })
  const secondVideo = dialog.getByRole('checkbox', { name: /第二堂视频课/ })
  await expect(firstVideo).not.toBeChecked()
  await expect(secondVideo).not.toBeChecked()
  await expect(count).toHaveValue('8')
  await dialog.getByRole('button', { name: '增加题目' }).click()
  await expect(count).toHaveValue('9')
  await dialog.getByRole('button', { name: '减少题目' }).click()
  await expect(count).toHaveValue('8')

  await firstVideo.check()
  await count.fill('5')
  await dialog.getByRole('button', { name: '确认', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('dialog', { name: '学习设置窗口' })).toBeHidden()
  expect(requests).toHaveLength(0)

  await openQuestionSettings(study, embed)
  await dialog.getByRole('button', { name: '清空已选', exact: true }).click()
  await expect(firstVideo).not.toBeChecked()
  await secondVideo.check()
  await count.fill('11')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('dialog', { name: '学习设置窗口' })).toBeHidden()

  await openQuestionSettings(study, embed)
  await expect(firstVideo).toBeChecked()
  await expect(secondVideo).not.toBeChecked()
  await expect(count).toHaveValue('5')
  await expect.poll(async () => {
    const box = await dialog.boundingBox()
    const { width, height } = page.viewportSize()
    return Boolean(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height)
  }).toBe(true)
  await expect(dialog.getByRole('button', { name: '确认', exact: true })).toBeInViewport()
  await page.screenshot({ path: test.info().outputPath('question-settings-mobile.png'), animations: 'disabled' })
  await dialog.getByRole('button', { name: '确认', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('dialog', { name: '学习设置窗口' })).toBeHidden()

  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 5 道题')).toBeVisible()
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ session_id: 'history-alpha', question_count: 5 })
})

test('generation sends selected history, multiple question types, and the chosen model', async ({ page }) => {
  const mock = new MockApi(page)
  mock.addSession('history-alpha', { title: '第一堂视频课' })
  mock.addSession('history-beta', { title: '第二堂视频课' })
  await mock.install()
  const requests = await captureQuestions(page)
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  const dialog = await openQuestionSettings(study, embed)
  const quizView = dialog.getByRole('button', { name: '出题', exact: true })
  const cloudView = dialog.getByRole('button', { name: '云端 API', exact: true })
  const ollamaView = dialog.getByRole('button', { name: '本地 Ollama', exact: true })
  const firstVideo = dialog.getByRole('checkbox', { name: /第一堂视频课/ })
  const secondVideo = dialog.getByRole('checkbox', { name: /第二堂视频课/ })
  const count = dialog.getByLabel('题目数量')
  const singleChoice = dialog.getByRole('checkbox', { name: '单选题', exact: true })
  const multipleChoice = dialog.getByRole('checkbox', { name: '多选题', exact: true })
  const ollamaChoice = dialog.getByRole('radio', { name: '本地 Ollama', exact: true })

  await expect(quizView).toHaveAttribute('aria-current', 'page')
  await firstVideo.check()
  await secondVideo.check()
  await count.fill('4')
  await singleChoice.check()
  await dialog.getByRole('button', { name: '自动选题型', exact: true }).click()
  await expect(singleChoice).not.toBeChecked()
  await singleChoice.check()
  await multipleChoice.check()
  await page.screenshot({ path: test.info().outputPath('question-settings-types.png'), animations: 'disabled' })

  await expect(dialog.getByRole('radio', { name: '帧寻默认', exact: true })).toBeChecked()
  await expect(dialog.getByRole('radio', { name: '云端 API', exact: true })).toBeEnabled()
  await ollamaChoice.check()
  await page.screenshot({ path: test.info().outputPath('question-settings-models.png'), animations: 'disabled' })

  await cloudView.click()
  await expect(cloudView).toHaveAttribute('aria-current', 'page')
  await expect(dialog.getByRole('heading', { name: '云端 API', exact: true })).toBeVisible()
  await expect(dialog.getByLabel('模型名', { exact: true })).toHaveValue('qwen-plus')
  await expect(singleChoice).toBeHidden()
  await ollamaView.click()
  await expect(ollamaView).toHaveAttribute('aria-current', 'page')
  await expect(dialog.getByRole('heading', { name: '本地 Ollama', exact: true })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('question-settings-ollama.png'), animations: 'disabled' })
  await quizView.click()
  await expect(quizView).toHaveAttribute('aria-current', 'page')
  await expect(firstVideo).toBeChecked()
  await expect(secondVideo).toBeChecked()
  await expect(singleChoice).toBeChecked()
  await expect(multipleChoice).toBeChecked()
  await expect(ollamaChoice).toBeChecked()
  await expect(count).toHaveValue('4')
  await dialog.getByRole('button', { name: '确认', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('dialog', { name: '学习设置窗口' })).toBeHidden()
  expect(requests).toHaveLength(0)

  await study.getByLabel('练习要求').fill('比较两堂课里的操作顺序')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 4 道题')).toBeVisible()
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({
    session_ids: expect.arrayContaining(['history-alpha', 'history-beta']),
    question_types: expect.arrayContaining(['single_choice', 'multiple_choice']),
    model_source: 'recall-ollama',
    question_count: 4,
    instruction: '比较两堂课里的操作顺序',
  })
  expect(requests[0].session_ids).toHaveLength(2)
  expect(requests[0].question_types).toHaveLength(2)
  expect(requests[0]).not.toHaveProperty('session_id')
})

// The dark theme mirrors the ink: a control is ink on the page itself, a choice is told by its weight, and
// only the main action is a solid shape.
const DARK_INK = 'rgb(239, 239, 235)'
const NO_FILL = 'rgba(0, 0, 0, 0)'

test('study controls are ink without a fill in the dark theme, the main action is the only solid', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  const guide = study.getByRole('button', { name: '从历史对话出题', exact: true })
  await guide.hover()
  await expect(guide).toHaveCSS('background-color', NO_FILL)
  await expect(guide).toHaveCSS('color', DARK_INK)
  await page.screenshot({ path: test.info().outputPath('study-hover-dark.png'), animations: 'disabled' })
  const dialog = await openQuestionSettings(study, embed, '从历史对话出题')
  await expect(embed.locator('html')).toHaveAttribute('data-frameseek-theme', 'dark')
  const choice = dialog.locator('.study-quiz-settings__type', { hasText: '多选题' })
  await choice.hover()
  await expect(choice).toHaveCSS('background-color', NO_FILL)
  await expect(choice).toHaveCSS('color', DARK_INK)
  await dialog.getByRole('checkbox', { name: '多选题', exact: true }).check()
  await page.mouse.move(0, 0)
  await expect(choice).toHaveCSS('background-color', NO_FILL)
  await expect(choice).toHaveCSS('color', DARK_INK)
  await expect(choice).toHaveCSS('font-weight', '600')
  await expect(dialog.getByRole('button', { name: '出题', exact: true })).toHaveCSS('font-weight', '600')
  await expect(dialog.getByRole('button', { name: '确认', exact: true })).toHaveCSS('background-color', DARK_INK)
  await page.screenshot({ path: test.info().outputPath('question-settings-dark.png'), animations: 'disabled' })
})

test('Ollama settings mark the selection by weight and link to the sources of installed models', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  await page.route('**/api/study/recall/api/ai/ollama?*', (route) => route.fulfill({ json: {
    available: true, url: 'http://127.0.0.1:11434', version: '0.20.0', models: [
      { name: 'qwen3.5:9b', size: 6_000_000_000, parameterSize: '9B', family: 'qwen' },
      { name: 'alibayram/medgemma:4b', size: 3_000_000_000, parameterSize: '4B', family: 'gemma' },
      { name: 'private-local:test', size: 1_000_000_000, parameterSize: '1B', family: 'custom' },
    ],
  } }))
  await page.route('**/api/study/recall/api/local-models/status', (route) => route.fulfill({ json: {
    installed: true, running: true, setupSupported: true, setupHint: '', job: null,
    machine: { platform: 'macos', arch: 'arm64', memoryBytes: 24 * 1024 ** 3, freeDiskBytes: 60_000_000_000, profile: 'balanced' },
    recommendations: [{
      model: 'qwen3.5:9b', label: 'Qwen 3.5', sizeBytes: 6_000_000_000, minMemoryBytes: 8 * 1024 ** 3,
      roles: ['generator'], recommendedFor: ['generator'], fits: true,
    }],
  } }))
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  const dialog = await openQuestionSettings(study, embed)
  await expect(embed.locator('html')).toHaveAttribute('data-frameseek-theme', 'dark')

  const ollamaChoice = dialog.getByRole('radio', { name: '本地 Ollama', exact: true })
  const ollamaChoiceCard = dialog.locator('.study-quiz-settings__model', { hasText: '本地 Ollama' })
  await ollamaChoice.check()
  await page.mouse.move(0, 0)
  await expect(ollamaChoiceCard).toHaveCSS('color', DARK_INK)
  await expect(ollamaChoiceCard).toHaveCSS('font-weight', '600')
  await expect(ollamaChoiceCard.locator('.study-quiz-settings__check')).toBeVisible()

  const settingsNav = dialog.getByRole('navigation', { name: '设置分类' })
  const cloudTab = settingsNav.getByRole('button', { name: '云端 API', exact: true })
  const ollamaTab = settingsNav.getByRole('button', { name: '本地 Ollama', exact: true })
  await cloudTab.focus()
  await page.keyboard.press('Tab')
  await expect(ollamaTab).toBeFocused()
  expect(await ollamaTab.evaluate((button) => button.matches(':focus-visible'))).toBe(true)
  await expect(ollamaTab).toHaveCSS('outline-style', 'solid')
  await page.keyboard.press('Enter')
  await expect(ollamaTab).toHaveAttribute('aria-current', 'page')
  await ollamaTab.blur()
  await expect(ollamaTab).toHaveCSS('color', DARK_INK)
  await expect(ollamaTab).toHaveCSS('font-weight', '600')

  const library = dialog.getByRole('link', { name: '浏览 Ollama 模型库', exact: true })
  await expect(library).toBeVisible()
  await expect(library).toHaveAttribute('href', 'https://ollama.com/search')
  const installed = dialog.getByRole('region', { name: '已下载的模型' })
  await expect(installed.getByRole('listitem')).toHaveCount(3)
  await expect(installed.getByRole('combobox')).toHaveCount(0)
  await expect(installed.getByRole('link', { name: '查看 qwen3.5:9b 的 Ollama 模型页' }))
    .toHaveAttribute('href', 'https://ollama.com/library/qwen3.5:9b')
  await expect(installed.getByRole('link', { name: '查看 alibayram/medgemma:4b 的 Ollama 模型页' }))
    .toHaveAttribute('href', 'https://ollama.com/alibayram/medgemma')
  await expect(installed.getByRole('link', { name: '前往 Ollama 模型库查找 private-local:test 的来源' }))
    .toHaveAttribute('href', 'https://ollama.com/search')
  await installed.scrollIntoViewIfNeeded()
  await page.screenshot({ path: test.info().outputPath('ollama-model-sources.png'), animations: 'disabled' })
})

test('the video chat quiz command streams its tools and reopens the saved quiz from history', async ({ page }) => {
  const mock = new MockApi(page)
  const quiz = draft(2)
  const persistId = 'a1234567-1234-4123-8123-123456789abc'
  const url = `/api/link-jobs/job1/study-quizzes/${persistId}`
  mock.runs.push([
    { type: 'tool_call.started', call_id: 'read1', tool_name: 'study.read_sources' },
    { type: 'tool_call.input', call_id: 'read1', input: { kind: 'params', params: { label: '正在读取出题素材' } } },
    { type: 'tool_call.output', call_id: 'read1', stdout: '读取了教程中的操作顺序', exit_code: 0 },
    { type: 'tool_call.completed', call_id: 'read1', result_count: 1 },
    { type: 'study.quiz', url, persistId, title: quiz.title, count: 2, preview: quiz.questions.map(q => q.stem) },
    { type: 'assistant.message.delta', delta: '已经根据当前视频生成了两道题。' },
    { type: 'run.completed', elapsed_ms: 900, steps: 1 },
  ])
  await mock.install()
  await page.route('**' + url, route => route.fulfill({ json: quiz }))
  await pauseMockStreamBefore(page, '/api/agent/runs', '"type":"tool_call.output"', '出题')

  await page.goto('/')
  await page.locator('.import-control__link').fill(VIDEO)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.msg--assistant .msg-footer')).toHaveCount(1)
  const input = page.locator('.composer__input')
  await input.fill('/出题 2道题，重点是对齐')
  await input.press('Enter')
  await expect(page.locator('.msg--assistant').last()).toContainText('正在读取出题素材')
  await expect(page.getByRole('button', { name: '打开题库' })).toHaveCount(0)
  expect(mock.explicitRunsSent()).toMatchObject([{ command: '出题', question_count: 2, video_id: 'job1', question: '2道题，重点是对齐' }])
  await page.screenshot({ path: test.info().outputPath('chat-quiz-running.png'), animations: 'disabled' })
  await page.evaluate(() => window.finishQuiz())
  const resultButton = page.getByRole('button', { name: '打开题库' })
  await expect(resultButton).toBeVisible()
  await expect(page.locator('.msg--assistant').last()).toContainText(quiz.title)
  await page.screenshot({ path: test.info().outputPath('chat-quiz-result.png'), animations: 'disabled' })

  await page.reload()
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item', { hasText: '测试视频：柚子与药物' }).locator('.session-item__open').click()
  await expect(resultButton).toBeVisible()
  await resultButton.click()
  const embed = page.frameLocator('iframe[title="学习工作台"]')
  const stems = embed.getByRole('textbox', { name: '题干' })
  await expect(stems).toHaveCount(2)
  await expect(stems.first()).toHaveValue(quiz.questions[0].stem)
  await page.screenshot({ path: test.info().outputPath('chat-quiz-open-bank.png'), animations: 'disabled' })
})

test('a link alone in practice starts the normal video overview without generating a bank', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  const questions = await captureQuestions(page)
  await page.goto('/')
  const { study } = await openPractice(page)
  await study.getByLabel('练习要求').fill(VIDEO)
  await study.getByRole('button', { name: '发送' }).click()

  await expect(page.locator('.app--chat .composer__input')).toBeVisible()
  await expect(page.locator('.import-activity__source')).toContainText('解析完成')
  await expect(page.locator('.msg--assistant')).toContainText('视频概览已完成。')
  expect(mock.runsSent()).toMatchObject([{ video_id: 'job1', question: VIDEO_IMPORT_OVERVIEW }])
  expect(mock.requests.filter(r => r.path === '/api/link-jobs' && r.method === 'POST')).toMatchObject([{ body: { url: VIDEO } }])
  expect(questions).toHaveLength(0)
  await page.screenshot({ path: test.info().outputPath('practice-video-overview.png'), animations: 'disabled' })
})

test('a video question from practice is answered with the normal chat observations', async ({ page }) => {
  const question = '教程开场做了什么？'
  const observation = '第一帧里物体已经选中。'
  const mock = new MockApi(page)
  mock.runs.push([
    { type: 'assistant.observation.delta', id: 'first', title: '顺序观看发现', delta: observation },
    { type: 'assistant.observation.completed', id: 'first', status: 'done' },
    { type: 'assistant.message.delta', delta: '开场先选中了物体。' },
    { type: 'run.completed', elapsed_ms: 500 },
  ])
  await mock.install()
  const questions = await captureQuestions(page)
  await page.goto('/')
  const { study } = await openPractice(page)
  await study.getByLabel('练习要求').fill(`${VIDEO} ${question}`)
  await study.getByRole('button', { name: '发送' }).click()

  await expect(page.getByRole('region', { name: '顺序观看发现' })).toContainText(observation)
  await expect(page.locator('.msg--assistant')).toContainText('开场先选中了物体。')
  expect(mock.runsSent()).toMatchObject([{ video_id: 'job1', question }])
  expect(questions).toHaveLength(0)
})

test('multiple links from practice share one video conversation and keep the viewing instruction', async ({ page }) => {
  const mock = new MockApi(page)
  mock.batch = {}
  await mock.install()
  await page.goto('/')
  const { study } = await openPractice(page)
  const question = '分别总结这两个视频'
  const links = [VIDEO, 'https://www.bilibili.com/video/BV1TEST00002']
  await study.getByLabel('练习要求').fill([...links, question].join('\n'))
  await study.getByRole('button', { name: '发送' }).click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toHaveCount(2)
  await expect.poll(() => mock.runsSent().map(run => run.video_id).sort()).toEqual(['multi1', 'multi2'])
  expect(mock.batchUrls).toEqual(links)
  const runs = mock.runsSent()
  expect(runs.every(run => run.question === question && run.session_id === 'multi1')).toBe(true)
  expect(new Set(runs.map(run => run.turn_id)).size).toBe(1)
  await expect(page.locator('.msg--user .bubble__text', { hasText: question })).toHaveCount(1)
})

test('an uploaded video from practice uses the standard local video importer', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  const { study } = await openPractice(page)
  await study.locator('input[type=file]').setInputFiles({
    name: '教程.mp4', mimeType: 'video/mp4', buffer: readFileSync(new URL('./fixtures/playback.mp4', import.meta.url)),
  })
  await study.getByLabel('练习要求').fill('视频里先做了什么？')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(page.locator('.app--chat .composer__input')).toBeVisible()
  await expect(page.locator('.import-activity__source')).toContainText('解析完成')
  await expect.poll(() => mock.runsSent()).toMatchObject([{ video_id: 'upload1', question: '视频里先做了什么？' }])
  expect(mock.requests.filter(r => r.path === '/api/videos' && r.method === 'POST')).toHaveLength(1)
})

test('a video quiz shows frame and speech tool progress before generating questions and retains it on stop', async ({ page }) => {
  const mock = new MockApi(page)
  mock.frames = 3
  await mock.install()
  const spoken = '先对齐物体，再应用变换。'
  await page.route('**/api/link-jobs/job1/transcript', route => route.fulfill({ json: {
    segments: [{ start: 8, end: 12, text: spoken }],
  } }))
  const questions = await captureQuestions(page)
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    window.fetch = (url, options) => {
      if (new URL(url, location.href).pathname !== '/api/link-jobs/job1/events') return original(url, options)
      const stream = new ReadableStream({
        start(controller) {
          window.publishVideoEvents = (events) => {
            controller.enqueue(new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')))
          }
          options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }))
    }
  })
  await page.goto('/')
  const { study } = await openPractice(page)
  await study.getByLabel('练习要求').fill(`${VIDEO} 根据这个出题`)
  await study.getByRole('button', { name: '发送' }).click()
  await expect.poll(() => page.evaluate(() => typeof window.publishVideoEvents)).toBe('function')
  await page.evaluate(() => window.publishVideoEvents([
    { seq: 1, type: 'frame', index: 0, time: 15 },
    { seq: 2, type: 'transcript', status: 'done', count: 12, message: '已转写 12 句' },
  ]))
  const steps = study.locator('.study-steps__list')
  await expect(steps).toBeVisible()
  await expect(steps).toContainText('抽取视频帧')
  await expect(steps).toContainText(/1\/3 帧.*00:15/)
  const frame = study.getByRole('list', { name: '阶段发现' }).getByRole('img', { name: '视频取帧 00:15' })
  await expect(frame).toHaveAttribute('src', /job1\/frames\/0\.jpg$/)
  await expect.poll(() => frame.evaluate(image => image.naturalWidth)).toBeGreaterThan(0)
  const signature = study.locator('.study-chat__reply[data-active] .study-chat__signature')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect(signature).toHaveCSS('animation-name', 'study-breathe')
  const animation = await signature.evaluate(async node => {
    const first = getComputedStyle(node).opacity
    await new Promise(resolve => setTimeout(resolve, 150))
    return { first, next: getComputedStyle(node).opacity }
  })
  expect(animation.first).not.toBe(animation.next)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(signature).toHaveCSS('animation-name', 'none')
  await expect(steps).toContainText('读取视频语音')
  await expect(study.getByRole('list', { name: '阶段发现' })).toContainText(spoken)
  await expect(steps).toContainText(/12\s*句/)
  await page.screenshot({ path: test.info().outputPath('practice-video-evidence-running.png'), animations: 'disabled' })
  await study.getByRole('button', { name: '停止' }).click()
  await expect(study.getByText('已停止本轮任务')).toBeVisible()
  if (!(await steps.isVisible())) await study.getByRole('button', { name: /工具步骤/ }).click()
  await expect(steps).toContainText(/12\s*句/)
  await expect(steps.locator('[data-state="running"]')).toHaveCount(0)
  expect(questions).toHaveLength(0)
  await page.screenshot({ path: test.info().outputPath('practice-video-evidence-stopped.png'), animations: 'disabled' })
})

test('a pasted video is parsed and used without leaving the study conversation', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  const focus = '本轮出题重点 · 根据视频比较对齐与应用变换的先后顺序。'
  const requests = await captureQuestions(page, draft, focus)
  await pauseMockStreamBefore(page, '/api/study/questions/stream', 'event: result')
  await page.goto('/')
  const { study } = await openPractice(page)
  await study.getByLabel('练习要求').fill(`${VIDEO} 出 2 道题`)
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText(focus, { exact: true })).toBeVisible()
  await expect(study.getByRole('button', { name: '打开题库' })).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('practice-video-quiz-observation.png'), animations: 'disabled' })
  await page.evaluate(() => window.finishQuiz())
  await expect(study.getByText('已生成 2 道题')).toBeVisible()
  expect(requests[0]).toMatchObject({ session_id: 'job1', question_count: 2 })
})

for (const [layout, width] of [['desktop', 1440], ['mobile', 390]]) {
  test(`inline calculation steps can be edited, restored and reviewed on ${layout}`, async ({ page }) => {
    await page.setViewportSize({ width, height: layout === 'desktop' ? 960 : 844 })
    const mock = new MockApi(page)
    await mock.install()
    const formula = String.raw`\frac{4\pi}{5}`
    const stem = '设区域 D 由 y=x²（0≤x≤1）、y 轴及 y=1 围成，求 D 绕 x 轴旋转一周所得旋转体的体积。'
    const explanation = String.raw`外半径为 1，内半径为 $x^2$，故体积为 $\pi\int_0^1(1-x^4)\,dx$。`
    await captureQuestions(page, () => {
      const bank = draft(1)
      return {
        ...bank, title: '微积分 · 旋转体体积', sourceFile: '旋转体体积练习', text: stem,
        knowledge: [{ id: 'washer', title: '垫片法', chapter: '定积分应用', summary: '利用截面积积分求旋转体体积。',
          keyPoints: ['内半径与外半径'], terms: ['旋转体'], importance: 2, prerequisites: [], related: [] }],
        questions: [{ ...bank.questions[0], type: 'calculation', stem, answer: `$${formula}$`, explanation, knowledgeIds: ['washer'] }],
      }
    })
    const graded = []
    await page.route('**/api/study/recall/api/language/review', (route) => {
      graded.push(route.request().postDataJSON())
      return route.fulfill({ json: { score: 100, summary: '积分式与结果均正确。', referenceAnswer: `$${formula}$`, issues: [], model: 'test' } })
    })
    await page.goto('/')
    const { rail, study, embed } = await openPractice(page)
    await study.getByLabel('练习要求').fill('出一道旋转体体积计算题')
    await study.getByRole('button', { name: '发送', exact: true }).click()
    await study.getByRole('button', { name: '打开题库', exact: true }).click()
    await embed.getByRole('button', { name: '保存并练习', exact: true }).click()
    await embed.getByRole('button', { name: '开始作答', exact: true }).click()

    const quiz = embed.locator('.quiz-page')
    await expect(quiz.getByRole('heading', { level: 2 }).locator('.katex').first()).toBeVisible()
    const editor = quiz.getByRole('textbox', { name: '计算过程', exact: true })
    const toolbar = quiz.getByRole('group', { name: '公式工具' })
    const fractionButton = toolbar.getByRole('button', { name: '插入分数', exact: true })
    const touch = test.info().project.use.hasTouch
    const insertFraction = () => touch ? fractionButton.tap() : fractionButton.click()
    const fields = editor.locator('math-field')
    const field = fields.first()
    const fieldLatex = (locator) => locator.evaluate((element) => element.getValue('latex'))
    const latex = () => fieldLatex(field)
    await expect(quiz.getByRole('textbox', { name: '最终结果', exact: true })).toHaveCount(0)
    await expect(quiz.getByRole('button', { name: '插入图片', exact: true })).toBeVisible()

    // A first-time click must insert and focus a fraction before the answer area has ever had focus.
    await insertFraction()
    await expect(field).toBeVisible()
    await page.keyboard.type('1')
    await page.keyboard.press('Tab')
    await page.keyboard.type('2')
    await page.keyboard.press('Escape')
    await expect.poll(latex).toMatch(/\\frac\{?1\}?\{?2\}?/)
    await editor.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await expect(field).toHaveCount(0)
    await editor.press('ControlOrMeta+z')
    await expect.poll(latex).toMatch(/\\frac\{?1\}?\{?2\}?/)
    await editor.press('ControlOrMeta+Shift+z')
    await expect(field).toHaveCount(0)

    await page.keyboard.insertText('左4π右')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('Shift+ArrowLeft')
    await page.keyboard.press('Shift+ArrowLeft')
    await insertFraction()
    await page.keyboard.type('5')
    await page.keyboard.press('Escape')
    await expect.poll(latex).toMatch(/\\frac\{4(?:\\pi\s*|π)\}\{?5\}?/)
    expect(await editor.locator('p').evaluate((p) => [...p.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent))).toEqual(['左', '右'])
    await editor.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await expect(field).toHaveCount(0)

    const firstLine = '由垫片法，外半径为 1，内半径为 x²。'
    const secondLine = '所以旋转体体积为'
    const unit = '（立方单位）'
    await editor.click()
    await page.keyboard.insertText(firstLine)
    await page.keyboard.press('Enter')
    await page.keyboard.insertText(secondLine + '。')
    // A collapsed caret in the middle of existing prose must also survive the toolbar click.
    await page.keyboard.press('ArrowLeft')
    await insertFraction()
    await expect(field).toBeVisible()
    await page.keyboard.type('4')
    const piButton = toolbar.getByRole('button', { name: '插入圆周率', exact: true })
    if (touch) await piButton.tap()
    else await piButton.click()
    await expect(fields).toHaveCount(1)
    await page.keyboard.press('Tab')
    await page.keyboard.type('6')
    await expect.poll(latex).toMatch(/\\frac\{4(?:\\pi\s*|π)\}\{?6\}?/)
    await page.screenshot({ path: test.info().outputPath(`math-${layout}-formula-editor.png`), animations: 'disabled' })
    if (touch) await quiz.getByRole('button', { name: '返回正文' }).tap()
    else await page.keyboard.press('Escape')
    await page.keyboard.insertText(unit)
    await expect(editor).toContainText(secondLine)
    await expect(editor).toContainText(unit + '。')

    // MathLive routes pointer events through its own layer over the typeset glyph.
    const denominator = field.getByText('6', { exact: true }).last()
    await field.scrollIntoViewIfNeeded()
    const digit = await denominator.boundingBox()
    expect(digit).toBeTruthy()
    await page.mouse.dblclick(digit.x + digit.width / 2, digit.y + digit.height / 2)
    await page.keyboard.type('5')
    await page.keyboard.press('Escape')
    const fractionLatex = await latex()
    expect(fractionLatex).toMatch(/\\frac\{4(?:\\pi\s*|π)\}\{?5\}?/)
    const line = editor.locator('p').last()
    const box = await line.boundingBox()
    const endOfLine = { position: { x: Math.floor(box.width) - 2, y: Math.floor(box.height) - 2 } }
    if (touch) await line.tap(endOfLine)
    else await line.click(endOfLine)
    await page.keyboard.press('Enter')
    const check = '核对积分：π 乘以'
    await page.keyboard.insertText(check)
    const integralButton = toolbar.getByRole('button', { name: '插入定积分', exact: true })
    if (touch) await integralButton.tap()
    else await integralButton.click()
    const integral = fields.nth(1)
    await expect(integral).toBeVisible()
    await page.keyboard.type('0')
    await page.keyboard.press('Tab')
    await page.keyboard.type('1')
    await page.keyboard.press('Tab')
    await page.keyboard.type('1-x^4')
    await page.keyboard.press('Escape')
    await page.keyboard.insertText('。')
    const integralLatex = await fieldLatex(integral)
    expect(integralLatex).toMatch(/\\int_\{?0\}?\^\{?1\}?/)
    expect(integralLatex).toMatch(/1-x\^\{?4\}?/)
    expect(await editor.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= el.ownerDocument.documentElement.clientWidth
    })).toBe(true)
    await quiz.locator('.quiz-stage').screenshot({ path: test.info().outputPath(`math-${layout}-answer.png`), animations: 'disabled' })

    await page.reload()
    await openStudySection(page, 'quiz')
    await expect(editor).toContainText(firstLine)
    await expect(editor).toContainText(unit + '。')
    await expect.poll(latex).toBe(fractionLatex)
    await expect.poll(() => fieldLatex(integral)).toBe(integralLatex)
    await quiz.locator('.submit-btn').click()

    const review = embed.locator('.result-review')
    await expect(review.locator('.math-answer-view dd').first().locator('math mfrac')).toHaveCount(1)
    await expect(review.locator('.math-answer-view dd').last()).toContainText('由垫片法')
    await expect(review.locator('.math-answer-view dd').last().locator('.katex').last()).toBeVisible()
    await expect(review.locator('.math-answer-view math mo').filter({ hasText: '∫' })).toHaveCount(1)
    await expect(review.locator('.compare-grid > section').last().locator('math mfrac')).toHaveCount(1)
    // The accessible MathML can be correct even when application CSS moves both numbers below the fraction bar.
    for (const fraction of await review.locator('.compare-grid .katex-html .mfrac').all()) {
      const positions = await fraction.evaluate((el) => {
        const glyphCenter = (text) => {
          const digit = [...el.querySelectorAll('span')].find((span) => !span.childElementCount && span.textContent === text)
          const box = digit.getBoundingClientRect()
          return box.top + box.height / 2
        }
        return { numerator: glyphCenter('4'), denominator: glyphCenter('5'), bar: el.querySelector('.frac-line').getBoundingClientRect().top }
      })
      expect(positions.numerator).toBeLessThan(positions.bar)
      expect(positions.denominator).toBeGreaterThan(positions.bar)
    }
    await expect(review.locator('.answer-explanation .katex').last()).toBeVisible()
    expect(graded).toHaveLength(1)
    expect(graded[0].answer).toBe(`${firstLine}\n${secondLine}\\(${fractionLatex}\\)${unit}。\n${check}\\(${integralLatex}\\)。`)
    await review.screenshot({ path: test.info().outputPath(`math-${layout}-review.png`), animations: 'disabled' })
  })
}

test('switching away from an active practice page and returning keeps the user on that page', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  await page.goto('/')
  const { rail, study, embed } = await openPractice(page)

  // Generate a quiz and open its active review/check page inside the study iframe
  await study.getByLabel('练习要求').fill('出两道操作系统分页题')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 2 道题')).toBeVisible()
  await study.getByRole('button', { name: '打开题库' }).last().click()
  await expect(embed.getByRole('textbox', { name: '题干' }).first()).toHaveValue(/先做什么/)
  await expect(study.getByRole('button', { name: '返回练习对话' })).toBeVisible()

  // Switch to 对话 and back -> still on the active practice page, not reset to 今天练什么？
  await rail.getByRole('button', { name: '对话' }).click()
  await expect(page.locator('#import-question')).toBeVisible()
  await rail.getByRole('button', { name: '学习巩固' }).click()
  await expect(study.getByRole('button', { name: '返回练习对话' })).toBeVisible()
  await expect(embed.getByRole('textbox', { name: '题干' }).first()).toHaveValue(/先做什么/)

  // Switch to 个人知识库 -> 错题本 -> back to 学习练习 -> restores the exact active practice page
  await openStudySection(page, 'knowledge')
  await expect(embed.getByRole('button', { name: '知识图谱', exact: true })).toBeVisible()
  await openStudySection(page, 'mistakes')
  await expect(embed.getByRole('heading', { name: '错题本' })).toBeVisible()
  await rail.getByRole('button', { name: '学习巩固' }).click()
  await expect(study.getByRole('button', { name: '返回练习对话' })).toBeVisible()
  await expect(embed.getByRole('textbox', { name: '题干' }).first()).toHaveValue(/先做什么/)

  // Explicitly clicking 返回练习对话 still exits back to the conversation list
  await study.getByRole('button', { name: '返回练习对话' }).click()
  await expect(study.getByText('已生成 2 道题')).toBeVisible()
  await expect(study.getByRole('button', { name: '返回练习对话' })).toHaveCount(0)
})

test('verification badges, warnings, and one-click regenerate close the loop from check page to study chat', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  let callIndex = 0
  const requests = await captureQuestions(page, () => {
    callIndex += 1
    if (callIndex === 1) {
      return {
        title: '微积分校验示例',
        sourceFile: '微积分校验示例.txt',
        text: '中值定理与求导规则。',
        knowledge: [POINT],
        importWarnings: ['1 道题在自动复核中存在分歧或条件疑点，请在「核对题目」查看并确认。'],
        verificationSummary: { verified: 1, autoFixed: 1, needsReview: 1 },
        questions: [
          {
            id: 'q-v1', type: 'short', stem: '第 1 题：简述闭区间连续的含义。',
            answer: '区间内每点左右极限等于函数值。', explanation: '定义明确。', options: [],
            knowledgeIds: [POINT.id], raw: '', confidence: 0.96, warnings: [], enabled: true,
            verification: { status: 'verified', blindSolved: true, blindMatch: true, selfSufficient: true },
          },
          {
            id: 'q-v2', type: 'short', stem: '第 2 题：求导步骤说明。',
            answer: '先套用幂函数求导法则。', explanation: '已修正系数。', options: [],
            knowledgeIds: [POINT.id], raw: '', confidence: 0.88, warnings: [], enabled: true,
            verification: { status: 'auto_fixed', repaired: true, initialIssues: ['SymPy 导数验算不一致'] },
          },
          {
            id: 'q-v3', type: 'short', stem: '第 3 题：直接用罗尔定理证明存在驻点。',
            answer: '直接套用。', explanation: '缺少前提条件。', options: [],
            knowledgeIds: [POINT.id], raw: '', confidence: 0.55, answerNeedsReview: true,
            warnings: ['题干涉及中值定理但未给出连续/可导等必要前提条件'], enabled: true,
            verification: { status: 'needs_review', selfSufficient: false, blindMatch: false },
          },
        ],
      }
    }
    return {
      title: '微积分校验示例',
      sourceFile: '微积分校验示例.txt',
      text: '中值定理与求导规则。',
      knowledge: [POINT],
      importWarnings: [],
      revisionSummary: '已修订第 3 题，沿用 2 道原题。本版共 3 题。',
      verificationSummary: { verified: 3, autoFixed: 0, needsReview: 0 },
      questions: [
        {
          id: 'q-v1', type: 'short', stem: '第 1 题：简述闭区间连续的含义。',
          answer: '区间内每点左右极限等于函数值。', explanation: '定义明确。', options: [],
          knowledgeIds: [POINT.id], raw: '', confidence: 0.96, warnings: [], enabled: true,
          verification: { status: 'verified' },
        },
        {
          id: 'q-v2', type: 'short', stem: '第 2 题：求导步骤说明。',
          answer: '先套用幂函数求导法则。', explanation: '已修正系数。', options: [],
          knowledgeIds: [POINT.id], raw: '', confidence: 0.88, warnings: [], enabled: true,
          verification: { status: 'verified' },
        },
        {
          id: 'q-v3-fixed', type: 'short', stem: '第 3 题：设函数在 [a,b] 连续、(a,b) 可导且 f(a)=f(b)，说明罗尔定理结论。',
          answer: '存在 ξ∈(a,b) 使 f\'(ξ)=0。', explanation: '条件完备。', options: [],
          knowledgeIds: [POINT.id], raw: '', confidence: 0.96, warnings: [], enabled: true,
          verification: { status: 'verified', blindSolved: true, blindMatch: true, selfSufficient: true },
        },
      ],
    }
  })

  await page.goto('/')
  const { study, embed } = await openPractice(page)

  await study.getByLabel('练习要求').fill('出 3 道中值定理练习题')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 3 道题')).toBeVisible()
  await expect(study.getByText('已验证 1 · 已自动修正 1 · 待确认 1')).toBeVisible()
  expect(requests[0].verify).toBe(true)

  // Open check page and verify badges + warning callout
  await study.getByRole('button', { name: '打开题库' }).last().click()
  await expect(embed.locator('.verification-badge--verified')).toHaveText('已验证')
  await expect(embed.locator('.verification-badge--auto_fixed')).toHaveText('已自动修正')
  await expect(embed.locator('.verification-badge--needs_review')).toHaveText('待确认')
  await expect(embed.locator('.verification-callout')).toContainText('连续/可导')

  // Click one-click regenerate -> exits check page, auto-submits single-question fix request with bank context
  await embed.getByRole('button', { name: '一键重出此题' }).click()
  await expect(study.getByText('已修订第 3 题，沿用 2 道原题。本版共 3 题。')).toBeVisible()
  expect(requests).toHaveLength(2)
  expect(requests[1].verify).toBe(true)
  expect(requests[1].instruction).toContain('第 3 题')
  expect(requests[1].instruction).toContain('连续/可导')
  expect(requests[1].previous_bank.questions).toHaveLength(3)
})

async function seedVariantPreference(page, allowVariants) {
  await page.addInitScript((value) => {
    if (window === window.top) {
      localStorage.setItem('frameseek.study.quiz-prefs.v1', JSON.stringify({ allowVariants: value }))
    }
  }, allowVariants)
}

test('source mode switch sends prefer_authoritative and renders source provenance badges across check and practice views', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await seedVariantPreference(page, 'false')
  const requests = await captureQuestions(page, () => ({
    title: '双轨题源练习',
    sourceFile: '双轨题源练习.txt',
    text: '二分查找与排序。',
    knowledge: [POINT],
    importWarnings: [],
    questions: [
      {
        id: 'q-auth-1', type: 'short', stem: '第 1 题：说明二分查找的区间不变式。',
        answer: '保持目标在闭区间 [l, r] 内。', explanation: '每次折半缩小范围。', options: [],
        knowledgeIds: [POINT.id], raw: '', confidence: 1, warnings: [], enabled: true,
        originKind: 'authoritative', sourceTag: '公开题源 · Codeforces', sourceLicense: 'Codeforces Public API',
      },
      {
        id: 'q-ai-2', type: 'short', stem: '第 2 题：说明归并排序的分治步骤。',
        answer: '先拆分子序列再有序归并。', explanation: '稳定排序。', options: [],
        knowledgeIds: [POINT.id], raw: '', confidence: 0.96, warnings: [], enabled: true,
        originKind: 'ai_generated', sourceTag: 'AI 生成',
      },
    ],
  }))

  await page.goto('/')
  const { study, embed } = await openPractice(page)

  // Switch source mode to authoritative-first inside 出题设置
  const settings = await openQuestionSettings(study, embed)
  await settings.getByRole('radio', { name: '优先匹配权威题源，不足由 AI 补充' }).check()
  await settings.getByRole('button', { name: '确认', exact: true }).click()
  await expect(settings).toBeHidden()
  await expect(page.getByRole('dialog', { name: '学习设置窗口' })).toBeHidden()

  await study.getByLabel('练习要求').fill('出 2 道二分查找与排序题')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 2 道题')).toBeVisible()
  expect(requests[0].source_mode).toBe('prefer_authoritative')
  expect(requests[0]).not.toHaveProperty('allow_variants')

  // Open check page and verify distinct source provenance badges
  await study.getByRole('button', { name: '打开题库' }).last().click()
  await expect(embed.locator('.source-origin-badge--authoritative')).toHaveText('公开题源 · Codeforces')
  await expect(embed.locator('.source-origin-badge--ai_generated')).toHaveText('AI 生成')

  // Start practice and verify QuizCard shows source provenance pill too
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  await expect(embed.locator('.source-origin-pill')).toHaveText(/公开题源 · Codeforces|AI 生成/)
})

test('source mode switch sends an explicit variant opt-in only with authoritative sources', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await seedVariantPreference(page, true)
  const requests = await captureQuestions(page)
  await page.goto('/')
  const { study, embed } = await openPractice(page)

  const settings = await openQuestionSettings(study, embed)
  await settings.getByLabel('题目数量').fill('2')
  await settings.getByRole('button', { name: '确认', exact: true }).click()
  await expect(settings).toBeHidden()
  await expect(page.getByRole('dialog', { name: '学习设置窗口' })).toBeHidden()
  await study.getByLabel('练习要求').fill('出 2 道排序题')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 2 道题')).toBeVisible()
  expect(requests[0]).not.toHaveProperty('allow_variants')

  const updated = await openQuestionSettings(study, embed)
  await updated.getByRole('radio', { name: '优先匹配权威题源，不足由 AI 补充' }).check()
  await updated.getByRole('button', { name: '确认', exact: true }).click()
  await expect(updated).toBeHidden()
  await expect(page.getByRole('dialog', { name: '学习设置窗口' })).toBeHidden()
  await study.getByLabel('练习要求').fill('换成 2 道二分查找题')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已调整题库 · 共 2 道题')).toBeVisible()
  expect(requests[1]).toMatchObject({ source_mode: 'prefer_authoritative', allow_variants: true })
})

test('local blank keys require every slot and preserve partial credit when review is offline', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await captureQuestions(page)
  const errors = []
  const reviews = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/api/study/recall/api/language/review', (route) => {
    reviews.push(route.request().postDataJSON())
    return route.fulfill({ status: 503, json: { detail: '模拟复核暂不可用' } })
  })
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await embed.getByRole('radio', { name: '现成题库' }).click()
  await embed.getByRole('checkbox', { name: '用 AI 整理题干、选项和答案' }).uncheck()
  await embed.getByLabel('选择题库文件').setInputFiles({
    name: '数据结构.txt', mimeType: 'text/plain',
    buffer: Buffer.from('填空题\n1. 栈的出入顺序是____，队列的出入顺序是____。\n答：后进先出'),
  })
  const key = embed.getByRole('textbox', { name: '标准答案', exact: true })
  const confirm = embed.getByRole('button', { name: '确认答案', exact: true })
  const practice = embed.getByRole('button', { name: '保存并练习' })
  await expect(key).toHaveValue('后进先出')
  await expect(embed.getByRole('note', { name: '题目校验提示' })).toContainText('题干有 2 个空，答案有 1 组')
  await expect(confirm).toBeDisabled()
  await expect(practice).toBeDisabled()
  await key.fill('后进先出；先进先出')
  await expect(confirm).toBeEnabled()
  await expect(practice).toBeDisabled()
  await confirm.click()
  await practice.click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  await embed.getByRole('radio', { name: '交卷判' }).click()
  await embed.getByPlaceholder('第 1 空').fill('后进先出')
  await embed.getByPlaceholder('第 2 空').fill('错误答案')
  await embed.getByRole('button', { name: '交卷', exact: true }).click()
  await expect(embed.locator('.result-hero__score .metric-xxl')).toHaveText('50')
  await expect(embed.locator('.result-review')).toContainText('模拟复核暂不可用')
  expect(reviews[0].expectedBlanks).toEqual([['后进先出'], ['先进先出']])
  expect(errors).toEqual([])
})

async function mockQuizBackgroundRequests(page) {
  await page.route('**/api/assist/status', route => route.fulfill({ json: { available: false, models: [] } }))
  await page.route('**/api/language/review', route => route.fulfill({ json: {
    score: 100, verdict: 'correct', issues: [], summary: '正确', referenceAnswer: '参考答案',
  } }))
}

test('answer workspace keeps tutor controls reachable and excludes scratch tables from submissions', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await page.route('**/api/assist/status', route => route.fulfill({ json: { available: false, models: [] } }))
  const data = '| 作业 | 到达 | 服务 |\n| --- | --- | --- |\n| J1 | 0 | 3 |\n| J2 | 1 | 4 |'
  await captureQuestions(page, () => {
    const quiz = draft(2)
    quiz.questions = quiz.questions.map((question, index) => ({
      ...question, type: 'calculation', answer: '4.5', explanation: '按先到先服务计算。',
      stem: `${index ? '填表并说明。' : '求平均周转时间。'}\n${data}`,
      answerLayout: { components: ['paper', 'table'], refs: ['stem'], placement: 'side' },
    }))
    return quiz
  })
  const sent = []
  await page.route('**/api/language/review', (route) => {
    sent.push(route.request().postDataJSON().answer)
    return route.fulfill({ json: { score: 100, verdict: 'correct', issues: [], summary: '计算正确', referenceAnswer: '4.5' } })
  })
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.getByLabel('练习要求').fill('出两道调度题')
  await study.getByRole('button', { name: '发送' }).click()
  await study.getByRole('button', { name: '打开题库' }).last().click()
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  const quiz = embed.locator('.quiz-page')
  await quiz.getByRole('radio', { name: '逐题判' }).click()
  for (let index = 0; index < 2; index++) {
    if (index) await quiz.getByRole('button', { name: '下一题', exact: true }).click()
    const formal = (await quiz.locator('.question-stem-block h2').innerText()).includes('填表')
    await quiz.locator('.ProseMirror').fill(formal ? '说明：先到先服务。' : '平均周转时间是 $T=4.5$')
    if (formal) {
      await quiz.getByLabel('作答表格 · 随卷提交，第 1 行，第 1 列').fill('J1')
      await quiz.getByLabel('作答表格 · 随卷提交，第 1 行，第 2 列').fill('3')
    } else {
      await expect(quiz.locator('.answer-grid')).toHaveCount(0)
      await quiz.getByRole('tab', { name: '草稿' }).click()
      await expect(quiz.locator('.ProseMirror')).toBeHidden()
      await quiz.locator('.scratchpad input').first().fill('私有草稿')
      await quiz.getByRole('tab', { name: '正式答案' }).click()
      await expect(quiz.locator('.ProseMirror')).toContainText('平均周转时间')
    }
  }
  await quiz.locator('.quiz-bar .tutor-toggle-btn').click()
  const tutor = embed.locator('.question-tutor')
  await tutor.getByLabel('向 AI 提问').fill('尚未发送的问题')
  for (const [width, height] of [[1440, 740], [1440, 500], [1440, 480], [1024, 768], [390, 844]]) {
    await page.setViewportSize({ width, height })
    for (const element of [tutor.getByLabel('向 AI 提问'), tutor.locator('button[type="submit"]'), tutor.getByLabel('收起答疑')]) {
      await expect.poll(() => element.evaluate((control) => {
        const { x, y, width, height } = control.getBoundingClientRect()
        return y >= 0 && y + height <= innerHeight && control.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      })).toBe(true)
    }
    await page.screenshot({ path: test.info().outputPath(`tutor-${width}x${height}.png`) })
  }
  // Simulate only the visual viewport shrinking, as when an OS keyboard covers
  // the lower part of the host page without resizing the iframe layout viewport.
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 360 })
    visualViewport.dispatchEvent(new Event('resize'))
  })
  await expect.poll(async () => {
    const box = await tutor.locator('button[type="submit"]').boundingBox()
    return box && box.y + box.height
  }).toBeLessThanOrEqual(360)
  await page.evaluate(() => {
    delete visualViewport.height
    visualViewport.dispatchEvent(new Event('resize'))
  })
  await tutor.getByLabel('收起答疑').click()
  await quiz.getByRole('button', { name: '交卷预览' }).click()
  const preview = embed.getByRole('dialog', { name: '交卷预览' })
  await expect(preview.locator('table')).toHaveCount(1)
  await expect(preview.locator('table')).toContainText('J1')
  await expect(preview).not.toContainText('私有草稿')
  await preview.getByLabel('关闭交卷预览').click()
  await quiz.locator('.submit-btn').click()
  // On a phone the questions of a round are one line each; the chosen one opens.
  await embed.locator('.question-line').filter({ hasText: '填表' }).click()
  await expect(embed.locator('.result-review .math-answer-view table')).toHaveCount(1)
  expect(sent).toHaveLength(2)
  expect(sent.join('')).not.toContain('私有草稿')
  expect(sent.find((text) => text.includes('先到先服务'))).toContain('| J1 | 3 |')
})

test('answer and scratch tabs preserve essay, tools and keyboard navigation without submitting notes', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 780 })
  const mock = new MockApi(page)
  await mock.install()
  await page.addInitScript(() => {
    localStorage.setItem('review.answer-assist', JSON.stringify({ enabled: true, autoComplete: false }))
  })
  await page.route('**/api/assist/status', route => route.fulfill({ json: {
    available: true, reason: 'ok', models: ['deepseek-flash'], defaultModel: 'deepseek-flash',
  } }))
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await captureQuestions(page, () => {
    const bank = draft(2)
    bank.knowledge[0].title = '四级写作'
    const prompts = [
      'Write an essay of about 120–180 words based on the saying "Where there is a will, there is a way." Your essay should introduce the saying, discuss why it matters, support it with an example, and conclude by calling on people to act on it. Write in English.',
      'Write the concluding paragraph of an English essay on the topic "Should Students Use AI Tools in Their Studies?" Your paragraph should: (1) state the significance of the issue; (2) take all relevant factors into account and call for a rational attitude; (3) encourage students to cherish and make full use of such tools; (4) look forward to a better future through joint efforts. Write about 80–120 words in English, and use the concluding expressions you have learned.',
    ]
    bank.questions = bank.questions.map((q, i) => ({
      ...q, type: 'writing', answerLanguage: 'en', stem: prompts[i], answer: 'Sample essay.',
    }))
    return bank
  })
  await page.goto('/')
  await expect(page).toHaveTitle(/帧寻|FrameSeek/)
  const { study, embed } = await openPractice(page)
  await study.getByLabel('练习要求').fill('练习英语作文')
  await study.getByRole('button', { name: '发送', exact: true }).click()
  await study.getByRole('button', { name: '打开题库' }).last().click()
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  const quiz = embed.locator('.quiz-page')
  await quiz.getByRole('radio', { name: '逐题判' }).click()
  const choose = async keyword => {
    await quiz.getByRole('button', { name: '题目列表' }).click()
    const browser = embed.getByRole('dialog', { name: '题目列表' })
    await browser.getByRole('searchbox').fill(keyword)
    await browser.locator('.rows button').click()
    await expect(quiz.locator('h2')).toContainText(keyword)
    const focus = page.getByRole('dialog', { name: '专注作答' })
    if (keyword === 'Should Students') await expect(focus).toBeVisible()
    else await expect(focus).toHaveCount(0)
  }
  const capture = name => page.screenshot({ path: test.info().outputPath(name + '.png'), animations: 'disabled' })
  const answer = quiz.getByRole('tab', { name: '正式答案' })
  const scratch = quiz.getByRole('tab', { name: '草稿' })
  const paper = quiz.locator('.answer-editor__input').first()
  const notes = quiz.getByRole('textbox', { name: '草稿便笺', exact: true })
  const hit = locator => expect.poll(() => locator.evaluate(element => {
    const box = element.getBoundingClientRect()
    return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
  })).toBe(true)

  await choose('Where there is a will')
  await expect(answer).toHaveAttribute('aria-selected', 'true')
  await expect(quiz.locator('.scratchpad')).toHaveCount(0)
  await hit(scratch)
  await answer.press('ArrowRight')
  await expect(scratch).toBeFocused()
  await expect(paper).toBeHidden()
  await notes.fill('举例：坚持练习长跑，从一公里到五公里。')
  await expect(quiz.locator('.quiz-bar__status')).toContainText('已答 0')
  await expect(quiz.getByRole('button', { name: '判这一题' })).toBeHidden()
  await scratch.press('ArrowLeft')
  await expect(answer).toBeFocused()
  await expect(scratch).toHaveAttribute('aria-description', /已有草稿/)
  await paper.fill('A clear goal can turn a difficult task into a series of small steps.')
  await expect(quiz.locator('.answer-assist')).toBeVisible()
  await capture('essay-answer')
  await quiz.locator('.quiz-stage').evaluate(node => { node.scrollTop = node.scrollHeight })
  await hit(scratch)
  await scratch.click()
  await hit(answer)
  await expect(notes).toHaveText(/长跑/)
  await expect(quiz.locator('.instant-check-bar')).toBeHidden()
  await expect(quiz.locator('.answer-assist')).toBeHidden()
  await capture('essay-scratch')
  await choose('Should Students')
  await expect(answer).toHaveAttribute('aria-selected', 'true')
  await expect(quiz.getByRole('separator')).toBeVisible()
  await expect(paper).toHaveValue('')
  await paper.fill('In conclusion, students should use AI to test their ideas and check their own reasoning.')
  const panel = quiz.getByRole('tabpanel', { name: '正式答案' })
  await expect(quiz.locator('.answer-assist')).toBeVisible()
  await capture('split-top')
  await panel.evaluate(node => { node.scrollTop = node.scrollHeight })
  await hit(scratch)
  await scratch.click({ trial: true })
  await capture('split-answer')
  const bounds = await scratch.boundingBox()
  await scratch.click()
  await expect(notes).toHaveText('')
  await expect(quiz.locator('.answer-assist')).toBeHidden()
  await notes.fill('先表明立场，再提建议，最后展望未来。')
  await expect.poll(async () => (await scratch.boundingBox()).y).toBeCloseTo(bounds.y, 0)
  await capture('split-notes')
  await quiz.getByRole('button', { name: '草图', exact: true }).click()
  const canvas = quiz.getByRole('img', { name: '作图画板' })
  await expect(canvas).toBeVisible()
  await expect.poll(() => canvas.evaluate(el => {
    const area = el.getBoundingClientRect()
    const frame = el.closest('[role=tabpanel]').getBoundingClientRect()
    return area.width > 400 && Math.abs(area.width / area.height - 1.5) < 0.02 && area.bottom <= frame.bottom + 1
  })).toBe(true)
  await capture('split-sketch')
  await canvas.click({ position: { x: 36, y: 50 } })
  await answer.click()
  await expect(paper).toHaveValue(/^In conclusion/)
  await scratch.click()
  await quiz.getByRole('button', { name: '撤销', exact: true }).click()
  await quiz.getByRole('button', { name: '时间轴', exact: true }).click()
  await quiz.getByLabel('时间轴草稿，第 1 行，第 1 列').fill('个人时间轴')
  await page.setViewportSize({ width: 390, height: 844 })
  await hit(answer)
  await answer.click()
  await expect(paper).toHaveValue(/^In conclusion/)
  await hit(scratch)
  await scratch.click()
  await expect(quiz.getByLabel('时间轴草稿，第 1 行，第 1 列')).toHaveValue('个人时间轴')
  await quiz.getByRole('button', { name: '便笺' }).click()
  await expect(notes).toHaveText(/表明立场/)
  await expect.poll(() => notes.evaluate(el => {
    const box = el.getBoundingClientRect()
    const panel = el.closest('[role=tabpanel]').getBoundingClientRect()
    return box.height > 140 && box.bottom <= panel.bottom + 1 && el.scrollWidth <= el.clientWidth
  })).toBe(true)
  await capture('mobile-scratch')
  await choose('Where there is a will')
  await expect(paper).toHaveValue(/^A clear goal/)
  await answer.press('End')
  await expect(notes).toHaveText(/长跑/)
  await quiz.getByRole('button', { name: '交卷预览' }).click()
  const preview = embed.getByRole('dialog', { name: '交卷预览' })
  await expect(preview).toContainText('A clear goal')
  await expect(preview).toContainText('In conclusion')
  await expect(preview).not.toContainText(/长跑|表明立场|个人时间轴/)
  await preview.locator('article').filter({ hasText: 'A clear goal' }).getByRole('button', { name: '返回修改' }).click()
  await expect(paper).toBeVisible()
  await expect(quiz.locator('vite-error-overlay')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('long statements and code use a resizable focused workspace without losing answers', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 })
  const mock = new MockApi(page)
  await mock.install()
  await mockQuizBackgroundRequests(page)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await captureQuestions(page, () => {
    const bank = draft(4)
    bank.title = '操作系统与编程练习'
    bank.knowledge[0].title = '存储管理'
    const tasks = [
      { type: 'short', stem: `在一个请求分页存储管理系统中，一个作业的页面走向为4、3、2、1、4、3、5、4、3、2、1、5，当分配给该作业的物理块数分别为3、4时，试计算采用下述页面淘汰算法时的缺页次数(假设开始执行时主存中没有页面)，并比较所得结果。
(1)最佳置换法(OPT)
(2)先进先出法(FIFO)` },
      { type: 'short', stem: '简述虚拟内存的作用。' },
      { type: 'calculation', stem: '根据各进程的执行记录计算总耗时。\n' + Array.from({ length: 50 }, (_, i) => `进程 ${i + 1} 运行 ${i + 1} 毫秒。`).join('\n') },
      { type: 'code', stem: '统计缺页次数\n输入格式：一行两个非负整数，分别表示两个进程的缺页次数。\n输出格式：输出两个数之和。', answer: 'print(sum(map(int,input().split())))',
        programming: { language: 'python', tests: [{ input: '2 3', expected: '5', public: true }] } },
    ]
    bank.questions = bank.questions.map((q, i) => ({ ...q, answer: '参考答案', ...tasks[i] }))
    return bank
  })
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.getByLabel('练习要求').fill('给我四道操作系统和编程练习')
  await study.getByRole('button', { name: '发送', exact: true }).click()
  await study.getByRole('button', { name: '打开题库' }).last().click()
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  const quiz = embed.locator('.quiz-page')
  const host = page.getByRole('dialog', { name: '专注作答' })
  const browser = embed.getByRole('dialog', { name: '题目列表' })
  const search = browser.getByRole('searchbox')
  const choose = async (keyword) => {
    await quiz.getByRole('button', { name: '题目列表' }).click()
    await search.fill(keyword)
    await expect(browser.locator('.rows button')).toHaveCount(1)
    await browser.locator('.rows button').click()
    await expect(browser).toHaveCount(0)
  }
  const capture = name => page.screenshot({ path: test.info().outputPath(name + '.png'), animations: 'disabled' })
  await choose('最佳置换')
  await expect(host).toBeVisible()
  await expect(embed.locator('.app-header')).not.toBeVisible()
  const prompt = quiz.locator('.answer-layout__prompt')
  const response = quiz.locator('.answer-layout__response')
  const divider = quiz.getByRole('separator', { name: '调整题目与作答区宽度' })
  const textarea = response.locator('.answer-editor .ProseMirror').first()
  await expect(divider).toBeVisible()
  // The iframe enters the host's modal asynchronously. Measure both columns
  // only after the inner viewport and the divider have settled at full width.
  await expect.poll(() => divider.evaluate(el => el.ownerDocument.defaultView.innerWidth)).toBe(1440)
  await divider.click({ trial: true })
  const left = await prompt.boundingBox()
  const right = await response.boundingBox()
  expect(left.x + left.width).toBeLessThan(right.x)
  expect(left.width + right.width).toBeGreaterThan(1350)
  await textarea.fill('分别记录 3 块和 4 块时的缺页次数。')
  await capture('long')
  await divider.press('ArrowRight')
  await expect(divider).toHaveAttribute('aria-valuenow', '46')
  await expect(prompt).toContainText('最佳置换')
  await divider.press('Enter')
  // WebKit applies the new grid width on the next layout pass. Wait for the
  // reset to settle before using screen coordinates for the pointer gesture.
  await expect.poll(async () => (await prompt.boundingBox()).width).toBeCloseTo(left.width, 0)
  const grip = await divider.boundingBox()
  await page.mouse.move(grip.x + 8, grip.y + 32)
  await page.mouse.down()
  await page.mouse.move(grip.x + 108, grip.y + 32, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => (await prompt.boundingBox()).width).toBeGreaterThan(left.width + 75)
  await divider.dblclick()
  await expect(divider).toHaveAttribute('aria-valuenow', '44')
  await quiz.getByRole('button', { name: '上下排列' }).click()
  await expect(divider).toHaveCount(0)
  await quiz.getByRole('button', { name: '左右排列' }).click()
  await quiz.getByRole('button', { name: '退出专注' }).click()
  await expect(host).toHaveCount(0)
  await expect(embed.locator('.app-header')).toBeVisible()
  await expect(textarea).toHaveText(/分别记录/)
  await quiz.getByRole('button', { name: '专注作答' }).click()
  await expect(host).toBeVisible()
  await quiz.locator('.quiz-bar .tutor-toggle-btn').click()
  const composer = embed.locator('.question-tutor__composer')
  await composer.getByLabel('向 AI 提问').fill('我应该先比较哪个条件？')
  await composer.getByRole('button', { name: '快捷提问' }).click()
  await expect(embed.locator('.question-tutor__chips')).toBeVisible()
  await capture('tutor')
  await page.keyboard.press('Escape')
  await expect(embed.locator('.question-tutor__chips')).toHaveCount(0)
  await expect(host).toBeVisible()
  await embed.locator('.question-tutor').getByLabel('收起答疑').click()
  await quiz.getByRole('button', { name: '题目列表' }).click()
  await browser.getByRole('button', { name: '未答', exact: true }).click()
  await expect(browser.locator('.rows button')).toHaveCount(3)
  await capture('navigator')
  await search.fill('总耗时')
  await search.press('Enter')
  await expect(response.locator('.ProseMirror')).toBeVisible()
  await response.locator('.ProseMirror').fill('先累加每个进程的时间。')
  await prompt.evaluate(el => { el.scrollTop = el.scrollHeight })
  expect(await prompt.evaluate(el => el.scrollTop)).toBeGreaterThan(100)
  expect(await response.evaluate(el => el.scrollTop)).toBe(0)
  await capture('calculation')
  await choose('虚拟内存')
  await expect(host).toBeVisible() // entered by hand above, so it stays until it is left by hand
  await expect(divider).toHaveCount(0)
  await capture('short')
  await choose('统计缺页')
  await expect(host).toBeVisible()
  await expect(quiz.locator('.programming-stem')).toContainText('两个数之和')
  await expect(quiz.locator('.programming-sample')).toContainText('2 3')
  await quiz.locator('.cm-content').click()
  await page.keyboard.insertText('print(sum(map(int,input().split())))')
  await capture('code')
  const fold = quiz.getByRole('button', { name: '收起输入与运行结果' })
  await fold.click()
  await expect(quiz.getByRole('button', { name: '提交代码' })).toBeHidden()
  await quiz.getByRole('button', { name: '展开输入与运行结果' }).click()
  await expect(quiz.getByRole('button', { name: '提交代码' })).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(divider).not.toBeVisible()
  await quiz.getByRole('button', { name: '题目', exact: true }).click()
  await expect(quiz.locator('.programming-sample')).toBeVisible()
  await capture('mobile-code')
  await quiz.getByRole('button', { name: '代码与结果' }).click()
  await expect(quiz.locator('.cm-content')).toContainText('print')
  await expect(quiz.getByRole('button', { name: '整理格式' })).toBeVisible()
  await expect.poll(() => quiz.locator('.programming-code').evaluate(el => {
    const box = el.getBoundingClientRect()
    const mobileNav = el.closest('.quiz-page')?.querySelector('.quiz-mobile-nav')
    const navBox = mobileNav?.getBoundingClientRect()
    const bottomEdge = navBox && navBox.height > 0 ? navBox.top : innerHeight
    return box.bottom <= bottomEdge + 1 && bottomEdge - box.bottom <= 28 && el.scrollWidth <= el.clientWidth
  })).toBe(true)
  await capture('mobile-editor')
  await choose('最佳置换')
  await expect(textarea).toHaveText(/分别记录/)
  await expect(divider).not.toBeVisible()
  await capture('mobile-long')
  expect(await quiz.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await quiz.locator('.quiz-bar .tutor-toggle-btn').click()
  await expect(composer.getByLabel('向 AI 提问')).toHaveValue('我应该先比较哪个条件？')
  await expect.poll(() => composer.locator('.tutor-tools').evaluate(row =>
    row.scrollWidth <= row.clientWidth && [...row.children].every(button => {
      const box = button.getBoundingClientRect()
      return button.hasAttribute('aria-label') && button.title && box.height === row.clientHeight
        && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }),
  )).toBe(true)
  await capture('mobile-tutor')
  expect(errors).toEqual([])
})

test('repairs the legacy Codeforces listing with a sourced statement and public examples', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  const title = 'Yet Another Black Cell Problem'
  const stem = '【Codeforces 2272C】' + title + '（Rating 1300）\n考查算法标签：binary search, constructive algorithms, dp, greedy。\n请打开原题链接阅读完整输入输出格式与样例后，编写可通过全部测试点的完整代码（支持 Python / C++）。'
  await captureQuestions(page, () => {
    const bank = draft(1)
    bank.title = '旧题库 · 算法练习'
    Object.assign(bank.questions[0], {
      type: 'code', stem, raw: stem, answer: '', answerSource: 'missing', explanation: '',
      originKind: 'authoritative', sourceTag: '公开题源 · Codeforces',
      reference: { title: 'Codeforces 2272C · ' + title, url: 'https://codeforces.com/problemset/problem/2272/C' },
      programming: { language: 'python', tests: [] },
      warnings: ['该公开题源仅提供原题元数据与链接，请对照原题链接自评或使用 AI 补解析'],
    })
    return bank
  })
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.getByLabel('练习要求').fill('打开算法练习')
  await study.getByRole('button', { name: '发送', exact: true }).click()
  await study.getByRole('button', { name: '打开题库' }).last().click()
  const repair = embed.getByRole('region', { name: '补齐编程题面' })
  await expect(repair).toContainText('已经涂黑的格子可以重复选择')
  await expect(repair.getByRole('link', { name: '洛谷 CF2272C' })).toHaveAttribute('href', 'https://www.luogu.com.cn/problem/CF2272C')
  const capture = name => page.screenshot({ path: test.info().outputPath(name + '.png'), animations: 'disabled' })
  await capture('cf-repair')
  await repair.getByRole('button', { name: '使用中文整理版' }).click()
  await expect(repair).toHaveCount(0)
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  const problem = embed.locator('.programming-problem')
  await expect(problem).toContainText('中文整理版')
  await expect(problem.locator('.programming-stem')).toContainText('求能完成目标的最小整数 k')
  await expect(problem.locator('.programming-stem')).not.toContainText('打开原题链接')
  await expect(problem.locator('.programming-sample pre').last()).toHaveText('2\n1\n2\n3')
  await expect(embed.locator('.cm-content')).toBeVisible()
  await expect(page.getByRole('dialog', { name: '专注作答' })).toBeVisible()
  await capture('cf-statement')
  await problem.locator('.programming-sample').scrollIntoViewIfNeeded()
  await capture('cf-samples')
  await embed.getByRole('button', { name: '退出专注' }).click()
  await expect(study.getByRole('button', { name: '返回练习对话' })).toBeVisible()
})

test('compact quiz toolbar keeps navigation, answer filters and submission reachable at every width', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 900 })
  await new MockApi(page).install()
  await captureQuestions(page, () => {
    const bank = draft(20)
    bank.knowledge[0].title = '存储管理'
    const topics = ['分页', '请求调页', '页表', '快表', '页面置换', '分段', '虚拟内存', '缺页中断', '地址映射', '局部性原理']
    bank.questions.forEach((question, i) => {
      question.stem = i < 10 ? '简述' + topics[i] + '的作用。' : '举例说明' + topics[i - 10] + '的应用。'
    })
    return bank
  })
  await mockQuizBackgroundRequests(page)
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.getByLabel('练习要求').fill('出20道简答题')
  await study.getByRole('button', { name: '发送', exact: true }).click()
  await study.getByRole('button', { name: '打开题库' }).last().click()
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '全部 20', exact: true }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()

  const quiz = embed.locator('.quiz-page')
  const bar = quiz.locator('.quiz-bar')
  const nav = bar.getByRole('navigation', { name: '题目导航' })
  const browse = nav.getByRole('button', { name: '题目列表' })
  const number = browse.locator('strong')
  const prev = nav.getByRole('button', { name: '上一题' })
  const next = nav.getByRole('button', { name: '下一题' })
  const drawer = embed.getByRole('dialog', { name: '题目列表' })
  const rows = drawer.locator('.rows button')
  const capture = name => page.screenshot({ path: test.info().outputPath('toolbar-' + name + '.png'), animations: 'disabled' })
  const checkBar = async (width, height) => {
    await page.setViewportSize({ width, height })
    await expect(nav).toBeVisible()
    await expect(quiz.locator('.quiz-nav, .question-numbers, .question-strip')).toHaveCount(0)
    for (const name of ['上一题', '下一题', '题目列表', 'AI 答疑', '专注作答', '交卷预览', '交卷']) {
      await expect(bar.getByRole('button', { name, exact: true })).toBeVisible()
    }
    await expect.poll(() => bar.evaluate(el => {
      const bounds = el.getBoundingClientRect()
      const size = matchMedia('(pointer: coarse)').matches ? 38 : 34
      if (el.scrollWidth > el.clientWidth + 1 || bounds.left < -1 || bounds.right > innerWidth + 1) return false
      return Array.from(el.querySelectorAll('button')).every(button => {
        if (!button.getClientRects().length) return true
        const box = button.getBoundingClientRect()
        const x = box.x + box.width / 2
        const y = box.y + box.height / 2
        if (Math.abs(y - bounds.y - bounds.height / 2) > 2 || box.left < -1 || box.right > innerWidth + 1) return false
        if (!button.disabled && !button.contains(document.elementFromPoint(x, y))) return false
        if (!button.matches('.quiz-tool')) return true
        const icon = button.querySelector('svg')?.getBoundingClientRect()
        return !!(button.getAttribute('aria-label') && button.title && icon)
          && box.width === size && box.height === size
          && Math.abs(icon.x + icon.width / 2 - x) <= 1 && Math.abs(icon.y + icon.height / 2 - y) <= 1
      })
    }), { message: 'Single row with centered, clickable controls at ' + width }).toBe(true)
  }
  await expect(browse.locator('.total')).toHaveText('/ 20')
  await expect(number).toHaveText('1')
  await expect(prev).toBeDisabled()
  await next.click()
  await expect(number).toHaveText('2')
  await checkBar(1440, 900)
  await capture('desktop')
  await browse.press('ArrowRight')
  await expect(number).toHaveText('3')
  await browse.press('ArrowLeft')
  await expect(number).toHaveText('2')
  await bar.getByRole('radio', { name: '交卷判' }).press('ArrowLeft')
  await expect(bar.getByRole('radio', { name: '逐题判' })).toBeChecked()
  await expect(number).toHaveText('2')
  await bar.getByRole('radio', { name: '交卷判' }).click()
  await prev.click()
  await expect(number).toHaveText('1')
  await quiz.locator('.answer-editor .ProseMirror').first().fill('将逻辑地址映射到物理地址')
  await browse.click()
  await expect(rows).toHaveCount(20)
  const grid = drawer.getByRole('button', { name: '题号网格' })
  const list = drawer.getByRole('button', { name: '题目列表视图' })
  await expect(grid).toHaveAttribute('aria-pressed', 'true')
  await expect(rows.first()).toHaveAttribute('aria-current', 'true')
  await expect(rows.first()).toHaveAccessibleName(/已作答/)
  await capture('grid')
  await drawer.getByRole('button', { name: /^未答/ }).first().click()
  await expect(rows).toHaveCount(19)
  await list.click()
  await expect(list).toHaveAttribute('aria-pressed', 'true')
  await expect(rows).toHaveCount(19)
  await capture('list')
  await rows.first().click()
  await expect(drawer).toBeHidden()
  await expect(number).toHaveText('2')
  await browse.click()
  await grid.click()
  const search = drawer.getByRole('searchbox')
  await search.fill('分页')
  await expect(list).toHaveAttribute('aria-pressed', 'true')
  await expect(rows).toHaveCount(2)
  await search.press('Enter')
  await expect(drawer).toBeVisible()
  await search.fill('')
  await expect(grid).toHaveAttribute('aria-pressed', 'true')
  await search.fill('第 １４ 题')
  await expect(rows).toHaveCount(1)
  await search.press('Enter')
  await expect(drawer).toBeHidden()
  await expect(number).toHaveText('14')

  await checkBar(1024, 768)
  await capture('tablet')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(embed.locator('html')).toHaveAttribute('data-frameseek-theme', 'dark')
  await browse.click()
  await expect(grid).toHaveAttribute('aria-pressed', 'true')
  await grid.hover()
  await expect(grid).toHaveCSS('color', DARK_INK)
  await capture('dark')
  await drawer.getByRole('button', { name: '关闭题目列表' }).click()
  await page.emulateMedia({ colorScheme: 'light' })
  await checkBar(390, 844)
  await capture('mobile')
  await checkBar(375, 812)
  await checkBar(320, 720)
  await capture('narrow')
  await browse.click()
  for (const name of ['逐题判', '交卷判']) {
    const mode = drawer.getByRole('radio', { name })
    await mode.click()
    await expect(mode).toHaveAttribute('aria-checked', 'true')
  }
  await capture('mobile-drawer')
  await drawer.getByRole('button', { name: '关闭题目列表' }).click()
  await bar.getByRole('button', { name: '交卷预览' }).click()
  const preview = embed.getByRole('dialog', { name: '交卷预览' })
  await expect(preview).toContainText('将逻辑地址映射到物理地址')
  await preview.getByRole('button', { name: '关闭交卷预览' }).click()
  await expect(preview).toBeHidden()
  await expect(number).toHaveText('14')
  await bar.getByRole('button', { name: '交卷', exact: true }).click()
  const confirm = quiz.getByRole('alert').filter({ hasText: '还有 19 题没答' })
  await confirm.getByRole('button', { name: '继续作答' }).click()
  await expect(confirm).toBeHidden()
  await expect(number).toHaveText('14')
  expect(errors).toEqual([])
})

test('direct desktop Word batch supplements every bank without requiring a separate open', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  const stems = []
  await page.route('**/api/study/recall/api/ai/answers/explain/batch', route => {
    const [question] = route.request().postDataJSON().questions
    stems.push(question.stem)
    return route.fulfill({ json: { explanations: { [question.id]: '四是二的两倍。' } } })
  })
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.getByRole('button', { name: '导入资料出题', exact: true }).click()
  await embed.getByRole('radio', { name: '现成题库' }).click()
  await embed.getByRole('checkbox', { name: '用 AI 整理题干、选项和答案' }).check()
  const prompts = ['哪个数字是偶数？', '哪个数是二的倍数？']
  await embed.getByLabel('选择题库文件').setInputFiles(prompts.map((prompt, i) => ({
    name: '练习' + i + '.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: wordParagraphs(['一、单选题', '1、' + prompt, 'A、3', 'B、4', '正确答案：B']),
  })))
  await expect.poll(() => [...stems].sort()).toEqual([...prompts].sort())
})

test('normal generation mixes prose, command, template, tree and table answers in one round', async ({ page }) => {
  await new MockApi(page).install()
  const exercises = [
    ['什么是临界区？', null, '访问共享资源的一段代码'],
    ['从 app.log 筛选 ERROR 行。', { kind: 'terminal', label: '筛选日志',
      files: [{ name: 'app.log', editable: false, content: 'INFO start\nERROR full' }] }, 'grep ERROR app.log'],
    ['在 pom.xml 补上 MySQL 驱动依赖。', { kind: 'files', label: '补全 Maven 依赖',
      files: [{ name: 'pom.xml', editable: true, content: '<project>\n  <dependencies><!-- TODO --></dependencies>\n</project>' }] }, 'mysql-connector-j'],
    ['把 8、3 依次插入二叉搜索树。', { kind: 'tree', label: '插入节点', values: [8, 3] }, '8 的左子节点为 3'],
    ['进程从 1 等到 4，请填写等待时间。', { kind: 'table', label: '填表', columns: ['进程', '等待'], rows: [['P1', null]] }, '3'],
  ]
  const requests = await captureQuestions(page, () => {
    const bank = draft(exercises.length)
    return { ...bank, title: '计算机综合练习', questions: bank.questions.map((q, i) => {
      const [stem, block, answer] = exercises[i]
      return { ...q, stem, raw: stem, answer, explanation: '按题目要求作答。', ...(block && {
        workbench: { title: block.label, task: stem, layout: 'side', blocks: [block] },
      }) }
    }) }
  })
  const reviews = []
  await page.route('**/api/study/workbench', route => {
    const request = route.request().postDataJSON()
    reviews.push(request)
    return route.fulfill({ json: {
      score: 92, issues: [], summary: '按本题材料核对完成', referenceAnswer: request.reference, model: 'AI 静态评阅',
    } })
  })
  await page.route('**/api/study/recall/api/language/review', route => route.fulfill({ json: {
    score: 92, issues: [], summary: '概念正确', referenceAnswer: exercises[0][2], model: 'AI 判题',
  } }))
  await page.goto('/')
  const { study, embed } = await openPractice(page)
  await study.getByLabel('练习要求').fill('出 5 道专业课综合练习，包含操作系统、Linux、Spring Boot、数据结构')
  await study.getByRole('button', { name: '发送' }).click()
  await expect(study.getByText('已生成 5 道题')).toBeVisible()
  await study.getByRole('button', { name: '打开题库' }).click()
  const btn = name => embed.getByRole('button', { name, exact: true })
  const shot = name => page.screenshot({ path: test.info().outputPath('mixed-' + name + '.png'), animations: 'disabled' })
  await expect(embed.locator('.question-materials')).toHaveCount(4)
  await embed.locator('.question-materials summary').nth(1).click()
  await expect(embed.locator('.question-materials').nth(1)).toContainText('pom.xml')
  await btn('保存并练习').click()
  await btn('开始作答').click()
  await expect(btn('实操题')).toHaveCount(0)
  const choose = async index => {
    await btn('题目列表').click()
    const list = embed.getByRole('dialog', { name: '题目列表' })
    await list.getByRole('button', { name: new RegExp(exercises[index][0].slice(0, 5)) }).click()
  }
  await choose(0)
  const text = embed.getByRole('tabpanel', { name: '正式答案' }).locator('.ProseMirror')
  await text.fill('访问共享资源的一段代码')
  await shot('plain')
  await choose(1)
  const field = embed.getByLabel('输入命令')
  await field.fill('grep ERROR app.log')
  await field.press('Enter')
  await expect(embed.getByRole('log')).toContainText('ERROR full')
  await shot('terminal')
  await choose(2)
  const editor = embed.locator('.practice-files .cm-content')
  await expect(editor).toContainText('TODO')
  await editor.click()
  await editor.press('ControlOrMeta+a')
  await page.keyboard.insertText(`<project>
  <dependencies>
    <dependency>
      <groupId>com.mysql</groupId>
      <artifactId>mysql-connector-j</artifactId>
      <scope>runtime</scope>
    </dependency>
  </dependencies>
</project>`)
  await expect(embed.locator('.pom')).toContainText('mysql-connector-j · runtime')
  await expect(editor).toContainText('mysql-connector-j')
  await shot('files')
  await choose(3)
  await btn('将 3 放到 8 的左子节点').click()
  await expect(embed.getByText('已作答 1 / 1 项')).toBeVisible()
  await choose(4)
  await embed.getByLabel('第 1 行 等待').fill('3')
  await expect(embed.getByText('已在本机保存')).toBeVisible()
  await expect(btn('题目列表')).toHaveAttribute('aria-description', /共 5 题，已答 5 题/)
  await shot('table')
  expect(requests).toHaveLength(1)
  expect(reviews).toHaveLength(0)
  await page.reload()
  await openStudySection(page, 'quiz')
  await expect(embed.getByLabel('第 1 行 等待')).toHaveValue('3')
  await choose(0)
  await expect(text).toHaveText('访问共享资源的一段代码')
  await choose(1)
  await expect(embed.getByRole('log')).toContainText('ERROR full')
  await choose(2)
  await expect(editor).toContainText('mysql-connector-j')
  await btn('交卷预览').click()
  const preview = embed.getByRole('dialog', { name: '交卷预览' })
  await expect(preview.locator('article')).toHaveCount(5)
  for (const [, , answer] of exercises) await expect(preview).toContainText(answer)
  await expect(preview).not.toContainText('TODO')
  await shot('preview')
  await btn('关闭交卷预览').click()
  await btn('交卷').first().click()
  await btn('交卷并用 AI 判题').click()
  await expect(embed.locator('.result-review').first()).toBeVisible()
  expect(reviews).toHaveLength(4)
  for (const [stem, , answer] of exercises.slice(1)) {
    const request = reviews.find(req => req.sheet.task === stem)
    expect(request.reference).toBe(answer)
    expect(request.answer).toContain(answer)
    const reviewed = embed.locator('.result-review').filter({ hasText: stem })
    await expect(reviewed.locator('.compare-grid section').first()).toContainText(answer)
  }
  await shot('review')
})
