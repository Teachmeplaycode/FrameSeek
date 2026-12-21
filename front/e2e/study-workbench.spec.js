import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'
import { openStudySection } from './study-nav.js'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const url = '/study/index.html?practice=1'
const sheet = {
  title: '调度时间和顺序', task: '模型改写的题干', layout: 'top',
  blocks: [
    { kind: 'table', label: '进程表', columns: ['进程', '时长'], rows: [['P1', '9'], ['P2', '5']] },
    { kind: 'order', label: '执行顺序', items: ['P1', 'P2'] },
    { kind: 'select', label: '调度算法', items: ['FCFS', 'SJF'] },
    { kind: 'text', label: '解释', placeholder: '依据' },
  ],
}

test.beforeEach(async ({ page }) => {
  await new MockApi(page).install()
})

test('Java completion uses the current exercise and Tab accepts without an AI request', async ({ page }) => {
  const requests = []
  page.on('request', request => {
    if (request.method() === 'POST') requests.push(request.url())
  })
  await page.goto(url)
  await button(page, '学生查询').click()
  const editor = page.locator('.practice-files .cm-content')
  await editor.click()
  await editor.press('ControlOrMeta+a')
  await page.keyboard.insertText('int f(String name) { return name')
  await editor.press('.')
  await expect(page.locator('.cm-tooltip-autocomplete')).toContainText('charAt')
  await page.keyboard.type('leng')
  await expect(page.locator('.cm-tooltip-autocomplete [aria-selected=true]')).toContainText('length')
  await editor.press('Tab')
  await expect(editor).toContainText('name.length()')
  expect(requests.filter(u => /workbench|complet|assist/.test(u))).toEqual([])
})

test('one photo per written sub-question survives reload and reaches the correct review slot', async ({ page }) => {
  const calls = []
  await page.route('**/api/study/workbench', route => {
    const request = route.request().postDataJSON()
    calls.push(request)
    return route.fulfill({ json: request.sheet
      ? { score: 86, summary: '图中步骤清晰', referenceAnswer: '略', issues: [], model: 'AI 视觉评阅' }
      : { ...sheet, blocks: [sheet.blocks[0], sheet.blocks[3], { ...sheet.blocks[3], label: '推导' }] } })
  })
  await page.goto(url)
  await page.getByLabel('想练什么？').fill('计算两道小题')
  await button(page, '生成答题区').click()
  const upload = page.locator('.writing input[type=file]').last()
  await upload.setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.getByText('已在本机保存')).toBeVisible()
  await page.reload()
  await expect(page.getByAltText('推导的作答图片')).toBeVisible()
  await expect(page.getByAltText('解释的作答图片')).toHaveCount(0)
  await button(page, '预览作答').click()
  await expect(page.locator('.practice-submission img')).toHaveCount(1)
  expect(calls).toHaveLength(1)
  await button(page, 'AI 视觉评阅').click()
  await expect(page.getByText('图中步骤清晰')).toBeVisible()
  expect(calls[1].images).toEqual([{ block: 2, image: expect.stringMatching(/^data:image\/jpeg;base64,/) }])
  expect(calls[1].answer).not.toContain('base64')
  await button(page, '移除图片').click()
  await expect(button(page, 'AI 静态评阅')).toBeDisabled()
  await expect(page.getByText('图中步骤清晰')).toHaveCount(0)
})

test('timeouts and inconsistent visual marks preserve every photo for a deliberate retry', async ({ page }) => {
  const calls = []
  await page.route('**/api/study/workbench', route => {
    const data = route.request().postDataJSON()
    if (!data.sheet) return route.fulfill({ json: { ...sheet, blocks: [sheet.blocks[3], { ...sheet.blocks[3], label: '结果' }] } })
    calls.push(data)
    if (calls.length === 1) return route.fulfill({ status: 504, json: { detail: '图片评阅超时，本次未计分。' } })
    if (calls.length === 2) return route.fulfill({ status: 502, json: { detail: '分数矛盾，本次未计分。' } })
    return route.fulfill({ json: { score: 50, summary: '已逐项核对', issues: [], referenceAnswer: '检查第二题', model: 'AI 视觉评阅' } })
  })
  await page.goto(url)
  await page.getByLabel('想练什么？').fill('下面是两道计算题')
  await button(page, '生成答题区').click()
  const uploads = page.locator('.writing input[type=file]')
  await expect(uploads).toHaveCount(2)
  await uploads.first().setInputFiles('e2e/fixtures/frame.jpg')
  await expect(uploads.last()).toBeEnabled()
  await uploads.last().setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.locator('.writing .photo img')).toHaveCount(2)
  await expect(page.getByText('已在本机保存')).toBeVisible()
  for (const status of ['评阅超时', '分数矛盾']) {
    await button(page, 'AI 视觉评阅').click()
    await expect(page.getByRole('alert')).toContainText(status)
    await expect(page.getByRole('alert')).toContainText('已保留原题和作答')
    await expect(page.getByText(/参考分/)).toHaveCount(0)
    await page.reload()
    await expect(page.locator('.writing .photo img')).toHaveCount(2)
  }
  expect(calls).toHaveLength(2)
  await button(page, 'AI 视觉评阅').click()
  await expect(page.getByText(/参考分 50/)).toBeVisible()
  expect(calls).toEqual([calls[0], calls[0], calls[0]])
})

test('the browser calculator only inserts requested output and isolates table cells from written answers', async ({ page }) => {
  await page.goto(url)
  await button(page, '进程调度').click()
  const cell = page.getByLabel('第 2 行 等待', { exact: true })
  await cell.click()
  await button(page, '表格计算').click()
  const table = page.locator('.table-calc')
  await table.getByLabel('计算语言').selectOption('javascript')
  const cm = table.locator('.cm-content')
  await cm.click()
  await cm.press('ControlOrMeta+a')
  await page.keyboard.insertText('4 - 1')
  await cm.press('ControlOrMeta+Enter')
  await expect(table.locator('.output')).toHaveText('3')
  await expect(cell).toHaveValue('')
  await button(table, '填入第 2 行「等待」').click()
  await expect(cell).toHaveValue('3')
  await expect(page.getByLabel('第 1 行 等待', { exact: true })).toHaveValue('')
  await button(table, '收起代码计算').click()
  await button(page, '代码计算').click()
  const writing = page.locator('.writing')
  await writing.getByLabel('计算语言').selectOption('javascript')
  await writing.locator('.run').click()
  await expect(writing.locator('.output')).toHaveText('22')
  await button(writing, '插入结果').click()
  await expect(writing.locator('textarea')).toHaveValue('22')
  await button(page, '预览作答').click()
  await expect(page.locator('.practice-submission')).not.toContainText('console.log')
  await writing.locator('.cm-content').press('End')
  await page.keyboard.insertText(' ')
  await expect(button(writing, '插入结果')).toBeDisabled()
  await button(writing, '插入代码块').click()
  await expect(writing.locator('textarea')).toHaveValue(/```javascript[\s\S]+console.log/)
})

test('previously inserted calculations load on demand without execution or answer changes', async ({ page }) => {
  await page.goto(url)
  await button(page, '进程调度').click()
  const writing = page.locator('.writing')
  const input = writing.locator('textarea')
  const original = '等待时间\n```python\nprint(3)\n```\n```javascript\nconsole.log((3 + 5) / 4)\n```'
  await input.fill(original)
  await expect(page.getByText('已在本机保存')).toBeVisible()
  await page.reload()
  await button(page, '代码计算').click()
  await writing.getByLabel('复用代码块').selectOption('2')
  await expect(writing.getByLabel('计算语言')).toHaveValue('javascript')
  await expect(writing.locator('.cm-content')).toContainText('console.log((3 + 5) / 4)')
  await expect(button(writing, '插入结果')).toBeDisabled()
  await writing.locator('.run').click()
  await expect(writing.locator('.output')).toHaveText('2')
  await expect(input).toHaveValue(original)
  await writing.locator('.cm-content').press('ControlOrMeta+z')
  await expect(writing.locator('.cm-content')).toContainText('values.reduce')
  await expect(button(writing, '插入结果')).toBeDisabled()
  await page.setViewportSize({ width: 390, height: 844 })
  const toolbar = writing.locator('.calc header')
  await toolbar.scrollIntoViewIfNeeded()
  await expect(button(toolbar, '补全')).toBeInViewport()
  await expect(button(toolbar, '收起代码计算')).toBeInViewport()
  await expect.poll(() => toolbar.evaluate(el => {
    const positions = Array.from(el.querySelectorAll('button, select'), control => control.offsetTop)
    return Math.max(...positions) - Math.min(...positions)
  })).toBeLessThan(5)
})

test('recitation can generate by knowledge point, preserve drafts on mode change and track self-ratings', async ({ page }) => {
  const calls = []
  await page.route('**/api/study/workbench', route => {
    const request = route.request().postDataJSON()
    calls.push(request)
    return route.fulfill({ json: request.sheet
      ? { score: 87, summary: '顺序正确', referenceAnswer: '先到先服务', issues: [], model: 'AI 静态评阅' }
      : sheet })
  })
  await page.goto(url)
  await button(page, '题库').click()
  const archive = { format: 'frameseek-study-bank', version: 1, exportedAt: 1, assets: [], studySet: {
    title: '操作系统', questions: [], knowledge: [
      { id: 'a', title: '先来先服务', summary: '按到达时间排序', keyPoints: ['非抢占'], importance: 3 },
      { id: 'b', title: '页面置换', summary: '替换一个内存页', keyPoints: ['先进先出'], importance: 1 },
    ],
  } }
  await page.locator('.library-page input[type=file]').setInputFiles({
    name: '练习.frameseek.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)),
  })
  await button(page.locator('.app-tabs'), '背诵').click()
  await expect(button(page, '动态练习')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.recite-sheet__title')).toContainText('先来先服务')
  expect(calls).toEqual([])
  await page.getByLabel('出题方式').selectOption('application')
  await button(page, '生成练习').click()
  await page.getByRole('textbox', { name: '解释', exact: true }).fill('先到的进程先执行')
  expect(calls[0].prompt).toContain('按到达时间排序')
  expect(calls[0].prompt).not.toContain('页面置换')
  for (const name of ['螺旋记忆', '闪卡', '默写', '动态练习']) await button(page, name).click()
  await expect(page.getByRole('textbox', { name: '解释', exact: true })).toHaveValue('先到的进程先执行')
  await button(page, 'AI 评阅').click()
  await expect(page.getByText('参考分 87 / 100')).toBeVisible()
  await expect(page.getByText('知识点原文')).toBeVisible()
  await page.locator('.recite-rating-grid button').nth(2).click()
  await expect(page.locator('.recite-sheet__title')).toContainText('页面置换')
  await expect(page.locator('.practice-board')).toHaveCount(0)
  expect(calls).toHaveLength(2)
})

test('the host opens practical exercises without a bank and stores each tool independently', async ({ page }) => {
  await page.goto('/')
  await openStudySection(page, 'quiz')
  const frame = page.frameLocator('iframe[title="学习工作台"]')
  await button(frame, '实操题').click()
  await button(frame, 'Linux 日志').click()
  const command = frame.getByRole('textbox', { name: '输入命令' })
  await command.fill('grep ERROR app.log | sort | uniq > errors.txt')
  await command.press('Enter')
  await command.fill('wc -l errors.txt')
  await command.press('Enter')
  await expect(frame.getByRole('log')).toContainText('3 errors.txt')
  await button(frame, '二叉搜索树').click()
  await button(frame, '将 3 放到 8 的右子节点').click()
  await button(frame, '核对位置').click()
  await expect(frame.getByText('从 3 开始位置有误', { exact: false })).toBeVisible()
  await button(frame, '撤销').click()
  await button(frame, '将 3 放到 8 的左子节点').click()
  await button(frame, 'Linux 日志').click()
  await expect(frame.getByRole('log')).toContainText('3 errors.txt')
  await button(frame, '二叉搜索树').click()
  await expect(button(frame, '将 10 放到 8 的右子节点')).toBeVisible()
})

test('a free-form request builds tools, preserves the original task and restores work after a failed request and reload', async ({ page }) => {
  const calls = []
  const original = '两进程同时到达。请选择最短作业优先算法，依次选择进程并解释。'
  await page.route('**/api/study/workbench', async route => {
    const request = route.request().postDataJSON()
    calls.push(request)
    if (request.answer) return route.fulfill({ json: {
      score: 98, summary: '顺序正确', referenceAnswer: 'P2 → P1', issues: [], model: 'AI 静态评阅',
    } })
    return route.fulfill({ json: calls.length === 1 ? sheet : { ...sheet, script: 'unknown field' } })
  })
  await page.goto(url)
  await page.getByLabel('保留原题').check()
  await page.getByLabel('粘贴原题').fill(original)
  await button(page, '生成答题区').click()
  await expect(page.getByText(original, { exact: true }).last()).toBeVisible()
  await expect(page.getByRole('table', { name: '进程表' })).toBeVisible()
  await button(page, 'P2').click()
  await button(page, 'P1').click()
  await button(page, 'SJF').click()
  await page.getByRole('textbox', { name: '解释', exact: true }).fill('P2 更短')
  await button(page, '预览作答').click()
  await expect(page.locator('.answer-preview')).toContainText('P2 → P1')
  expect(calls).toEqual([{ prompt: original, keepTask: true }])
  await button(page, 'AI 静态评阅').click()
  await expect(page.getByText(/参考分 98/)).toBeVisible()
  expect(calls[1].sheet.task).toBe(original)
  expect(calls[1].answer).not.toContain('进程表')
  await button(page, '生成答题区').click()
  await expect(page.getByRole('alert')).toContainText('已保留')
  await page.reload()
  await expect(page.getByText(/参考分 98/)).toBeVisible()
  await button(page, '进程调度').click()
  await page.getByLabel('第 1 行 等待').fill('0')
  await page.getByLabel('生成记录').selectOption({ index: 1 })
  await expect(page.getByRole('textbox', { name: '解释' })).toHaveValue('P2 更短')
  await button(page, '撤销').click()
  await expect(page.getByText(/参考分 98/)).toHaveCount(0)
  await button(page, '移除当前生成记录').click()
  await button(page, '确认移除').click()
  await expect(page.getByLabel('生成记录')).toHaveCount(0)
  expect(calls).toHaveLength(3)
})

test('reading a local source never triggers AI grading, including after choosing self-assessment', async ({ page }) => {
  const requests = []
  page.on('request', request => {
    if (/\/(workbench|language\/review|judge\/review)$/.test(request.url())) requests.push(request.url())
  })
  await page.goto(url)
  await button(page, '学生查询').click()
  await button(page, '存入题库').click()
  await button(page, '已保存 · 去题库').click()
  await page.locator('button[title=练习]').click()
  await button(page, '开始作答').click()
  const upload = page.locator('.practice-files input[type=file]')
  const file = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })
  await upload.setInputFiles(file('Student.java', 'overwriting a read-only file'))
  await expect(page.getByText(/只可读入本题同名文件/)).toBeVisible()
  await upload.setInputFiles(file('StudentService.java', 'class StudentService { /* my answer */ }'))
  await expect(page.getByText('已读入 StudentService.java')).toBeVisible()
  await expect(page.getByText('已作答 1 / 2 项')).toBeVisible()
  await button(page, '交卷预览').click()
  const preview = page.getByRole('dialog', { name: '交卷预览' })
  await expect(preview).toContainText('my answer')
  await expect(preview).not.toContainText('StudentController.java')
  await button(page, '关闭交卷预览').click()
  await page.reload()
  await button(page, 'StudentService.java 已修改').click()
  await expect(page.locator('.cm-content')).toContainText('my answer')
  await button(page, '交卷').first().click()
  await button(page, '交卷并自评').click()
  await expect(page.locator('.compare-grid')).toContainText('my answer')
  await button(page, '复盘').click()
  await expect(page.locator('.compare-grid')).toContainText('my answer')
  expect(requests).toEqual([])
})

test('mobile exercises have no page overflow, and resetting restores the template and clears transient input', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto(url)
  await button(page, '二叉搜索树').click()
  await button(page, '将 3 放到 8 的左子节点').click()
  await button(page, '将 10 放到 8 的右子节点').click()
  await button(page, '专注作答').click()
  await expect(page.getByLabel('想练什么？')).not.toBeVisible()
  await expect.poll(() => page.locator('.tree-area').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await button(page, '展开出题栏').click()
  await expect(button(page, '将 1 放到 3 的左子节点')).toBeVisible()
  for (const name of ['学生查询', '二叉搜索树', '进程调度', '算法函数', 'Linux 日志']) {
    await button(page, name).click()
    await expect(button(page, name)).toHaveAttribute('aria-pressed', 'true')
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
  }
  const field = page.getByLabel('输入命令')
  await field.fill('cat app.log')
  await field.press('Enter')
  await field.fill('sort app.log')
  await button(page, '重置').click()
  await expect(button(page, '确认重置')).toBeInViewport()
  await button(page, '确认重置').click()
  await expect(field).toHaveValue('')
  await expect(page.getByRole('log')).toHaveText('')
})
