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

const capture = (page, name) => page.screenshot({ path: test.info().outputPath(name + '.png'), animations: 'disabled' })
async function addQuestion(page, label) {
  await button(page, '题目列表').click()
  await button(page, '添加题目').click()
  const dialog = page.getByRole('dialog', { name: '添加题目' })
  await expect(dialog).toBeVisible()
  if (label) {
    await button(dialog, label).click()
    await expect(dialog).toHaveCount(0)
  }
  return dialog
}

async function instant(page) {
  await page.locator('.quiz-bar').getByRole('radio', { name: '逐题判' }).click()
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
  await button(page, '生成并作答').click()
  const upload = page.locator('.writing input[type=file]').last()
  await upload.setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.getByText('已在本机保存')).toBeVisible()
  await page.reload()
  await expect(page.getByAltText('推导的作答图片')).toBeVisible()
  await expect(page.getByAltText('解释的作答图片')).toHaveCount(0)
  await button(page, '交卷预览').click()
  await expect(page.locator('.practice-submission img')).toHaveCount(1)
  expect(calls).toHaveLength(1)
  await button(page, '关闭交卷预览').click()
  await instant(page)
  await button(page, '判这一题').click()
  await expect(page.getByText('图中步骤清晰')).toBeVisible()
  expect(calls[1].images).toEqual([{ block: 2, image: expect.stringMatching(/^data:image\/jpeg;base64,/) }])
  expect(calls[1].answer).not.toContain('base64')
  await button(page, '移除图片').click()
  await expect(button(page, '判这一题')).toBeDisabled()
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
  await button(page, '生成并作答').click()
  const uploads = page.locator('.writing input[type=file]')
  await expect(uploads).toHaveCount(2)
  await uploads.first().setInputFiles('e2e/fixtures/frame.jpg')
  await expect(uploads.last()).toBeEnabled()
  await uploads.last().setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.locator('.writing .photo img')).toHaveCount(2)
  await expect(page.getByText('已在本机保存')).toBeVisible()
  await instant(page)
  for (const status of ['评阅超时', '分数矛盾']) {
    await button(page, '判这一题').click()
    await expect(page.getByRole('alert')).toContainText(status)
    await expect(page.getByRole('alert')).toContainText('已保留原题和作答')
    await expect(page.locator('.instant-feedback strong')).toHaveCount(0)
    await page.reload()
    await expect(page.locator('.writing .photo img')).toHaveCount(2)
  }
  expect(calls).toHaveLength(2)
  await button(page, '判这一题').click()
  await expect(page.getByText(/AI 视觉评阅 · 50 分/)).toBeVisible()
  expect(calls).toEqual([calls[0], calls[0], calls[0]])
})

test('scratch tools stay in the same quiz, restore independently and never become a submitted command', async ({ page }) => {
  const reviews = []
  await page.route('**/api/study/workbench', route => {
    reviews.push(route.request().postDataJSON())
    return route.fulfill({ json: { score: 80, summary: '已检查命令', referenceAnswer: '参考命令', issues: [], model: 'AI 静态评阅' } })
  })
  await page.goto(url)
  await button(page, 'Linux 日志').click()
  const scratch = page.getByRole('tab', { name: '草稿' })
  const formal = page.getByRole('tab', { name: '正式答案' })
  await scratch.click()
  await page.getByText('查看原题材料').click()
  await expect(page.locator('.scratch-context pre')).toContainText('ERROR timeout')
  const notes = page.getByRole('textbox', { name: '草稿便笺' })
  await notes.fill('先试算，不要交卷')
  await button(page, '插入代码块').click()
  const code = page.locator('.scratchpad .calc')
  await code.getByLabel('计算语言').selectOption('javascript')
  await button(code, '示例').click()
  await button(code, '运行').click()
  await expect(code.locator('.output pre')).toHaveText('22')
  await expect(button(page, '填入正式答案')).toHaveCount(0)
  await expect(button(page, '题目列表')).toHaveAttribute('aria-description', /已答 0 题/)
  await formal.click()
  const field = page.getByLabel('输入命令')
  await field.fill('grep ERROR app.log')
  await field.press('Enter')
  await expect(page.getByText('已在本机保存')).toBeVisible()
  await page.reload()
  await expect(page.getByRole('log')).toContainText('ERROR timeout')
  await scratch.click()
  await expect(notes).toContainText('先试算，不要交卷')
  await expect(code.locator('.cm-content')).toContainText('console.log')
  await expect(code.locator('.output')).toHaveCount(0)
  await capture(page, 'quiz-scratch')
  await button(page, '交卷预览').click()
  const preview = page.getByRole('dialog', { name: '交卷预览' })
  await expect(preview).toContainText('grep ERROR app.log')
  await expect(preview).not.toContainText(/先试算|console\.log/)
  await button(page, '关闭交卷预览').click()
  await formal.click()
  await instant(page)
  await button(page, '判这一题').click()
  await expect(page.getByText('已检查命令')).toBeVisible()
  expect(reviews).toHaveLength(1)
  expect(reviews[0].answer).toContain('grep ERROR app.log')
  expect(JSON.stringify(reviews)).not.toMatch(/先试算|console\.log/)
})

test('scratch transfer appends to a unique written field and preserves formal table entries', async ({ page }) => {
  await page.goto(url)
  await button(page, '进程调度').click()
  const cell = page.getByLabel('第 2 行 等待', { exact: true })
  const text = page.locator('.writing .ProseMirror')
  await cell.fill('3')
  await text.fill('已有过程')
  await page.getByRole('tab', { name: '草稿' }).click()
  await page.getByRole('textbox', { name: '草稿便笺' }).fill('等待时间为 3 ms')
  await button(page, '填入正式答案').click()
  await expect(text.locator('p')).toHaveText(['已有过程', '等待时间为 3 ms'])
  await expect(cell).toHaveValue('3')
})

test('inline code runs and inserts a result in prose while table calculations stay in their own cells', async ({ page }) => {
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
  const writing = page.locator('.writing')
  const input = writing.locator('.ProseMirror')
  await input.fill('开始结束')
  await input.press('End')
  await input.press('ArrowLeft')
  await input.press('ArrowLeft')
  await button(writing, '插入代码块').click()
  const block = input.locator('.calc')
  await expect(block.locator('.cm-content')).toBeFocused()
  await block.getByLabel('计算语言').selectOption('javascript')
  await button(block, '示例').click()
  await button(block, '运行').click()
  await expect(block.locator('.output pre')).toHaveText('22')
  await expect(input.locator(':scope > p')).toHaveText(['开始', '结束'])
  await button(block, '插入结果').click()
  await expect(input.locator(':scope > p')).toHaveText(['开始', '22', '结束'])
  await expect(cell).toHaveValue('3')
  await button(page, '交卷预览').click()
  await expect(page.locator('.practice-submission code')).toContainText('console.log')
  await button(page, '关闭交卷预览').click()
  await block.locator('.cm-content').press('End')
  await page.keyboard.insertText(' ')
  await expect(block.locator('.output')).toHaveCount(0)
  await expect(input.locator(':scope > p')).toHaveText(['开始', '22', '结束'])
})

test('saved code blocks reopen in place, execute only on request, and have independent controls', async ({ page }) => {
  await page.goto(url)
  await button(page, '进程调度').click()
  const writing = page.locator('.writing')
  const input = writing.locator('.ProseMirror')
  const original = '等待时间\n```python\nprint(3)\n```\n```javascript\nconsole.log((3 + 5) / 4)\n```'
  await input.focus()
  await input.evaluate((node, text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, original)
  await expect(input.locator('.calc')).toHaveCount(2)
  await expect(page.getByText('已在本机保存')).toBeVisible()
  await page.reload()
  const first = input.locator('.calc').first()
  const second = input.locator('.calc').last()
  await expect(first.getByLabel('计算语言')).toHaveValue('python')
  await expect(second.getByLabel('计算语言')).toHaveValue('javascript')
  await expect(second.locator('.cm-content')).toContainText('console.log((3 + 5) / 4)')
  await expect(input.locator('.output')).toHaveCount(0)
  await button(second, '运行').click()
  await expect(second.locator('.output pre')).toHaveText('2')
  await expect(first.locator('.output')).toHaveCount(0)
  await button(second, '在代码块后继续写').click()
  await page.keyboard.insertText('因此平均等待时间为 2。')
  await expect(input.locator(':scope > p').last()).toHaveText('因此平均等待时间为 2。')
  await button(first, '删除代码块').click()
  await expect(input.locator('.calc')).toHaveCount(1)
  await button(writing, '撤销').click()
  await expect(input.locator('.calc')).toHaveCount(2)
  await expect(first.locator('.cm-content')).toContainText('print(3)')
  await page.setViewportSize({ width: 390, height: 844 })
  const toolbar = first.locator('header')
  await toolbar.scrollIntoViewIfNeeded()
  await expect(button(toolbar, '补全')).toBeInViewport()
  await expect(button(toolbar, '删除代码块')).toBeInViewport()
  await expect.poll(() => toolbar.evaluate(el => {
    const positions = Array.from(el.querySelectorAll('button, select'), control => control.offsetTop)
    return Math.max(...positions) - Math.min(...positions)
  })).toBeLessThan(5)
})

async function openRecall(page) {
  await page.goto(url)
  await button(page, '题库').click()
  const archive = { format: 'frameseek-study-bank', version: 1, exportedAt: 1, assets: [], studySet: {
    title: '操作系统', questions: [], knowledge: [
      { id: 'a', title: '先来先服务', summary: '按到达时间排序', keyPoints: ['非抢占'], importance: 3 },
      { id: 'b', title: '页面置换', summary: '替换一个内存页', keyPoints: ['先进先出'], importance: 1 },
    ],
  } }
  await page.locator('.library-page .page-head input[type=file]').setInputFiles({
    name: '练习.frameseek.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)),
  })
  await button(page.locator('.app-tabs'), '背诵').click()
  await expect(button(page, '动态练习')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.recite-sheet__title')).toContainText('先来先服务')
}

test('resetting the scope while reviewing the same point discards the late response', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  let reply
  const paused = new Promise(resolve => { reply = resolve })
  await page.route('**/api/study/workbench', async route => {
    if (!route.request().postDataJSON().sheet) return route.fulfill({ json: sheet })
    await paused
    await route.fulfill({ json: {
      score: 91, summary: '过期反馈', referenceAnswer: '先到先服务', issues: [], model: 'AI 静态评阅',
    } })
  })
  await openRecall(page)
  await button(page, '生成练习').click()
  await page.getByRole('textbox', { name: '解释', exact: true }).fill('先到先执行')
  const pending = page.waitForRequest(request => request.url().endsWith('/api/study/workbench'))
  await button(page, 'AI 评阅').click()
  await pending
  await page.getByRole('combobox', { name: '背诵范围' }).click()
  await page.getByRole('option', { name: '全部知识点' }).click()
  await expect(page.locator('.recite-sheet__title')).toContainText('先来先服务')
  await expect(page.locator('.practice-board')).toHaveCount(0)
  reply()
  await button(page, '生成练习').click()
  await expect(page.getByRole('textbox', { name: '解释', exact: true })).toBeEmpty()
  await expect(page.getByText('过期反馈')).toHaveCount(0)
  await expect(page.getByText('知识点原文')).toHaveCount(0)
  expect(errors).toEqual([])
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
  await openRecall(page)
  expect(calls).toEqual([])
  await page.getByLabel('出题方式').selectOption('application')
  await button(page, '生成练习').click()
  await page.getByRole('textbox', { name: '解释', exact: true }).fill('先到的进程先执行')
  expect(calls[0].prompt).toContain('按到达时间排序')
  expect(calls[0].prompt).not.toContain('页面置换')
  for (const name of ['螺旋记忆', '闪卡', '默写', '动态练习']) await button(page, name).click()
  await expect(page.getByRole('textbox', { name: '解释', exact: true })).toHaveText('先到的进程先执行')
  await button(page, 'AI 评阅').click()
  await expect(page.getByText('参考分 87 / 100')).toBeVisible()
  await expect(page.getByText('知识点原文')).toBeVisible()
  await page.locator('.recite-rating-grid button').nth(2).click()
  await expect(page.locator('.recite-sheet__title')).toContainText('页面置换')
  await expect(page.locator('.practice-board')).toHaveCount(0)
  expect(calls).toHaveLength(2)
})

test('the host opens 做题 without a bank and switches tools in the same round', async ({ page }) => {
  await page.goto('/')
  await openStudySection(page, 'quiz')
  const frame = page.frameLocator('iframe[title="学习工作台"]')
  await expect(button(frame, '做题')).toHaveAttribute('aria-current', 'page')
  await expect(button(frame, '实操题')).toHaveCount(0)
  await capture(page, 'quiz-setup')
  await button(frame, 'Linux 日志').click()
  const command = frame.getByRole('textbox', { name: '输入命令' })
  await command.fill('grep ERROR app.log | sort | uniq > errors.txt')
  await command.press('Enter')
  await command.fill('wc -l errors.txt')
  await command.press('Enter')
  await expect(frame.getByRole('log')).toContainText('3 errors.txt')
  await addQuestion(frame, '二叉搜索树')
  await button(frame, '将 3 放到 8 的右子节点').click()
  await button(frame, '核对位置').click()
  await expect(frame.getByText('从 3 开始位置有误', { exact: false })).toBeVisible()
  await button(frame, '撤销').click()
  await button(frame, '将 3 放到 8 的左子节点').click()
  await button(frame, '上一题').click()
  await expect(frame.getByRole('log')).toContainText('3 errors.txt')
  await capture(page, 'quiz-terminal')
  await button(frame, '下一题').click()
  await expect(button(frame, '题目列表')).toHaveAttribute('aria-description', /第 2 题，共 2 题/)
  await capture(page, 'quiz-tree')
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
  await button(page, '生成并作答').click()
  await expect(page.getByText(original, { exact: true }).last()).toBeVisible()
  await expect(page.getByRole('table', { name: '进程表' })).toBeVisible()
  await button(page, 'P2').click()
  await button(page, 'P1').click()
  await button(page, 'SJF').click()
  await page.getByRole('textbox', { name: '解释', exact: true }).fill('P2 更短')
  await button(page, '交卷预览').click()
  await expect(page.locator('.submission-preview')).toContainText('P2 → P1')
  await button(page, '关闭交卷预览').click()
  expect(calls).toEqual([{ prompt: original, keepTask: true }])
  await instant(page)
  await button(page, '判这一题').click()
  await expect(page.getByText(/AI 静态评阅 · 98 分/)).toBeVisible()
  expect(calls[1].sheet.task).toBe(original)
  expect(calls[1].answer).not.toContain('进程表')
  const dialog = await addQuestion(page)
  await dialog.getByLabel('想练什么？').fill('添加一道题')
  await button(dialog, '生成并加入').click()
  await expect(dialog.getByRole('alert')).toContainText('已保留')
  await page.reload()
  await expect(page.getByText(/AI 静态评阅 · 98 分/)).toBeVisible()
  await addQuestion(page, '进程调度')
  await page.getByLabel('第 1 行 等待').fill('0')
  await button(page, '上一题').click()
  await expect(page.getByRole('textbox', { name: '解释' })).toHaveText('P2 更短')
  await button(page.locator('.sequence'), '撤销').click()
  await expect(page.getByText(/AI 静态评阅 · 98 分/)).toHaveCount(0)
  await button(page, '下一题').click()
  await expect(page.getByLabel('第 1 行 等待')).toHaveValue('0')
  expect(calls).toHaveLength(3)
})

test('reading a local source never triggers AI grading, including after choosing self-assessment', async ({ page }) => {
  const requests = []
  page.on('request', request => {
    if (/\/(workbench|language\/review|judge\/review)$/.test(request.url())) requests.push(request.url())
  })
  await page.goto(url)
  await button(page, '学生查询').click()
  await expect(button(page, '题目列表')).toHaveAttribute('aria-description', /第 1 题，共 1 题/)
  const upload = page.locator('.practice-files input[type=file]')
  const file = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })
  await upload.setInputFiles(file('Student.java', 'overwriting a read-only file'))
  await expect(page.getByText(/只可读入本题同名文件/)).toBeVisible()
  await upload.setInputFiles(file('StudentService.java', 'class StudentService { /* my answer */ }'))
  await expect(page.getByText('已读入 StudentService.java')).toBeVisible()
  await expect(page.getByText('已作答 1 / 2 项')).toBeVisible()
  await expect(page.getByText('已在本机保存')).toBeVisible()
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
  await button(page, '退出专注').click()
  await expect(button(page, '将 1 放到 3 的左子节点')).toBeVisible()
  for (const name of ['学生查询', '二叉搜索树', '进程调度', '算法函数', 'Linux 日志']) {
    await addQuestion(page, name)
    await expect(page.locator('.practice-board')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
  }
  const field = page.getByLabel('输入命令')
  await field.fill('cat app.log')
  await field.press('Enter')
  await field.fill('sort app.log')
  await capture(page, 'quiz-touch')
  await expect(button(page, '题目列表')).toHaveAttribute('aria-description', /第 5 题，共 5 题/)
  await button(page, '重置本题').click()
  await expect(button(page, '确认重置')).toBeVisible()
  await button(page, '确认重置').click()
  await expect(field).toHaveValue('')
  await expect(page.getByRole('log')).toHaveText('')
})

test('the end of a long exercise can be scrolled to in browsers before Chromium 129', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 })
  await page.goto(url)
  await button(page, 'Linux 日志').click()
  const end = button(page, '重置本题')
  await expect(end).toBeVisible()
  // There a container for size queries contains its layout too: what grows out of it cannot be scrolled to.
  await page.evaluate(() => {
    for (const box of document.querySelectorAll('*')) if (getComputedStyle(box).containerType !== 'normal') box.style.contain = 'layout style'
  })
  await end.scrollIntoViewIfNeeded()
  await expect(end).toBeInViewport({ ratio: 1 })
})

test('legacy practice drafts can be resumed without losing a saved answer or opening a separate station', async ({ page }) => {
  const previous = {
    id: 'ai_old', prompt: '调度', keepTask: false, sheet, work: [[], ['1', '0'], ['1'], ['先选短任务']],
    review: { score: 78, summary: '原评语', referenceAnswer: 'P2 在前', model: 'AI 静态评阅', issues: [] },
  }
  await page.goto('/study/index.html')
  await page.evaluate(item => {
    localStorage.setItem('study.workbench.v1', JSON.stringify({ ids: [item.id], active: item.id }))
    localStorage.setItem('study.workbench.v1.' + item.id, JSON.stringify(item))
  }, previous)
  await page.goto(url)
  await page.getByLabel('生成记录').selectOption(previous.id)
  await page.getByText('上次评阅 · 78 分').click()
  await expect(page.getByText('原评语')).toBeVisible()
  await button(page, '继续作答').click()
  await expect(page.getByRole('textbox', { name: '解释' })).toHaveText('先选短任务')
  await expect(page.locator('.sequence')).toContainText('P2')
  const dialog = await addQuestion(page)
  await dialog.getByLabel('生成记录').selectOption(previous.id)
  await button(dialog, '移除记录').click()
  await button(dialog, '确认移除').click()
  await expect(dialog.getByLabel('生成记录')).toHaveCount(0)
  await button(dialog, '关闭添加题目').click()
  await page.reload()
  await expect(page.getByRole('textbox', { name: '解释' })).toHaveText('先选短任务')
  expect(await page.evaluate(() => localStorage.getItem('study.workbench.v1.ai_old'))).toBeNull()
})

test('adding a question from a regular round retains the answer and version, and cancel cannot replace it', async ({ page }) => {
  const api = []
  let reply
  await page.route('**/api/study/workbench', async route => {
    api.push(route.request().postDataJSON())
    await new Promise(resolve => { reply = resolve })
    await route.fulfill({ json: sheet }).catch(() => {})
  })
  await page.goto(url)
  await button(page, '题库').click()
  const stem = '请说明先来先服务调度的优缺点。'
  const archive = { format: 'frameseek-study-bank', version: 1, exportedAt: 1, assets: [], studySet: {
    title: '操作系统', questions: [{ id: 'q1', type: 'short', options: [], stem, answer: '容易实现，但短作业可能久等。' }],
  } }
  await page.locator('.library-page .page-head input[type=file]').setInputFiles({
    name: '操作系统.frameseek.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)),
  })
  await button(page, '保存并练习').click()
  await button(page, '开始作答').click()
  await instant(page)
  const doc = page.getByRole('tabpanel', { name: '正式答案' }).locator('.ProseMirror')
  await doc.fill('我的回答不会传给出题模型')
  const modal = await addQuestion(page)
  await button(modal, '带入当前题干').click()
  await expect(modal.getByLabel('粘贴原题')).toHaveValue(stem)
  await button(modal, '生成并加入').click()
  await expect.poll(() => api).toEqual([{ prompt: stem, keepTask: true }])
  await button(modal, '生成中 · 取消').click()
  reply()
  await button(modal, '进程调度').click()
  await page.getByLabel('第 2 行 等待').fill('3')
  await expect(page.getByText('已在本机保存')).toBeVisible()
  await page.reload()
  await expect(page.getByLabel('第 2 行 等待')).toHaveValue('3')
  await button(page, '上一题').click()
  await expect(doc).toHaveText('我的回答不会传给出题模型')
  await addQuestion(page, '进程调度')
  await expect(page.getByLabel('第 2 行 等待')).toHaveValue('3')
  await expect(button(page, '题目列表')).toHaveAttribute('aria-description', /第 2 题，共 2 题，已答 2 题/)
  const saved = await page.evaluate(async () => {
    function read(req) {
      return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
    }
    const db = await read(indexedDB.open('review-slide-tool'))
    try {
      const [bank] = await read(db.transaction('studySets').objectStore('studySets').getAll())
      return { version: bank.bankVersion, before: bank.revisionHistory[0].questions.length,
        after: bank.questions.length, leaked: JSON.stringify(bank).includes('我的回答不会传给出题模型') }
    } finally { db.close() }
  })
  expect(saved).toEqual({ version: 2, before: 1, after: 2, leaked: false })
  expect(api).toHaveLength(1)
})

test('streamed generation builds a software exercise and hands over to the practice board', async ({ page }) => {
  const streamed = {
    title: '压暗高光曲线',
    task: '将曲线的高光部分向下压暗，暗部不变。',
    layout: 'top',
    blocks: [{ kind: 'curve', label: '亮度曲线', x: '输入', y: '输出', points: [[0, 0], [1, 1]] }],
  }
  await page.route('**/api/study/workbench', route => route.fulfill({
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    body: [
      `event: piece\ndata: ${JSON.stringify({ title: streamed.title })}\n\n`,
      `event: piece\ndata: ${JSON.stringify({ task: streamed.task })}\n\n`,
      `event: piece\ndata: ${JSON.stringify({ block: streamed.blocks[0] })}\n\n`,
      `event: result\ndata: ${JSON.stringify(streamed)}\n\n`,
    ].join(''),
  }))
  await page.goto(url)
  await page.getByLabel('想练什么？').fill('达芬奇压暗高光曲线')
  await button(page, '生成并作答').click()
  await expect(page.locator('.practice-board h2')).toHaveText('压暗高光曲线')
  await expect(page.locator('.curve .plot')).toBeVisible()
})

test('all five professional software tools record interactive answers', async ({ page }) => {
  await page.goto(url)
  // 1. Node graph wiring
  await button(page, 'Blender 撒点').click()
  await expect(page.locator('.practice-board')).toBeVisible()
  await page.getByRole('button', { name: '组输入 的输出 几何数据' }).click()
  await page.getByRole('button', { name: '在面上分布点 的输入 网格' }).click()
  await expect(page.locator('.tool footer [role=status]')).toContainText('已连 1 条')
  await button(page, '交卷预览').click()
  await expect(page.locator('.practice-submission')).toContainText('组输入 · 几何数据 → 在面上分布点 · 网格')
  await button(page, '关闭交卷预览').click()

  // 2. Keyboard shortcut recording
  await addQuestion(page, 'Blender 快捷键')
  const firstAction = page.locator('.keys .action').first()
  await firstAction.click()
  await firstAction.press('Tab')
  await expect(firstAction).toContainText('Tab')
  await button(page, '交卷预览').click()
  await expect(page.locator('.practice-submission').last()).toContainText('Tab')
  await button(page, '关闭交卷预览').click()

  // 3. Parameter panel
  await addQuestion(page, '置换参数')
  const strength = page.getByLabel('强度 数值')
  await strength.fill('2')
  await strength.press('Enter')
  await button(page, '交卷预览').click()
  await expect(page.locator('.practice-submission').last()).toContainText('强度 = 2.0')
  await button(page, '关闭交卷预览').click()

  // 4. Curve editor
  await addQuestion(page, 'PS 曲线')
  const dot = page.locator('.curve .dot').first()
  await dot.focus()
  await dot.press('Shift+ArrowUp')
  await button(page, '交卷预览').click()
  await expect(page.locator('.practice-submission').last()).toContainText('(0, 0.1)')
  await button(page, '关闭交卷预览').click()

  // 5. Pair matching
  await addQuestion(page, 'Pr 剪辑工具')
  await page.locator('.match .item[data-side=left]', { hasText: '波纹编辑工具' }).click()
  await page.locator('.match .item[data-side=right]', { hasText: '改变一段的长度，后面的片段自动跟上' }).click()
  await button(page, '交卷预览').click()
  await expect(page.locator('.practice-submission').last()).toContainText('波纹编辑工具 → 改变一段的长度，后面的片段自动跟上')
  await button(page, '关闭交卷预览').click()
})

test('AI dynamic exam mode adapts bank questions into interactive UI and allows switching back or retrying another form', async ({ page }) => {
  const requests = []
  const matchSheet = {
    title: '进程状态转换配对',
    task: '保持原题考点：将进程状态转换与对应的触发原因配成对。',
    layout: 'top',
    blocks: [{
      kind: 'match', label: '状态与触发事件',
      left: ['运行 → 阻塞', '运行 → 就绪'],
      right: ['时间片用完', '等待 I/O 完成', '进程创建完成'],
    }],
  }
  const orderSheet = {
    title: '进程状态流转排序',
    task: '保持原题考点：按进程正常执行并等待 I/O 的先后顺序排列步骤。',
    layout: 'top',
    blocks: [{ kind: 'order', label: '状态流转顺序', items: ['等待 I/O 进入阻塞态', '获得 CPU 进入运行态', 'I/O 完成后回到就绪态'] }],
  }
  await page.route('**/api/study/workbench', route => {
    const body = route.request().postDataJSON()
    requests.push(body)
    const out = body.avoidKinds?.includes('match') ? orderSheet : matchSheet
    return route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      body: [
        `event: piece\ndata: ${JSON.stringify({ title: out.title })}\n\n`,
        `event: piece\ndata: ${JSON.stringify({ block: out.blocks[0] })}\n\n`,
        `event: result\ndata: ${JSON.stringify(out)}\n\n`,
      ].join(''),
    })
  })
  await page.goto(url)
  await button(page, '题库').click()
  const archive = {
    format: 'frameseek-study-bank', version: 1, exportedAt: 1, assets: [],
    studySet: {
      title: '操作系统测试题库',
      questions: [{
        id: 'os_q1', type: 'choice',
        stem: '下列哪项会导致进程从运行态转为阻塞态？',
        options: [{ label: 'A', text: '时间片用完' }, { label: 'B', text: '等待 I/O 完成' }],
        answer: 'B', explanation: '等待 I/O 会导致阻塞。',
      }],
    },
  }
  await page.locator('.library-page .page-head input[type=file]').setInputFiles({
    name: '操作系统测试题库.frameseek.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)),
  })
  await button(page, '保存并练习').click()
  await page.getByLabel('AI 动态考法').check()
  await expect(page.locator('.setup-plate')).toContainText('AI 动态界面')
  await button(page, '开始作答').click()

  await expect(page.locator('.practice-board h2')).toHaveText('进程状态转换配对')
  await expect(page.locator('.match .item[data-side=left]')).toHaveCount(2)
  expect(requests[0]).toMatchObject({ adapt: true, stem: '下列哪项会导致进程从运行态转为阻塞态？', answer: 'B' })

  // Switch to another interactive representation
  await button(page, '换种考法').click()
  await expect(page.locator('.practice-board h2')).toHaveText('进程状态流转排序')
  expect(requests[1].avoidKinds).toContain('match')

  // Switch back to original bank choice question, then back to cached dynamic UI without extra API call
  await button(page, '切回原题').click()
  await expect(page.locator('.quiz-card')).toContainText('下列哪项会导致进程从运行态转为阻塞态？')
  await button(page, '动态考法').click()
  await expect(page.locator('.practice-board h2')).toHaveText('进程状态流转排序')
  expect(requests).toHaveLength(2)
})
