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
