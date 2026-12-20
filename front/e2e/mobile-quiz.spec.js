import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

test.use({ hasTouch: true })

const button = (root, name) => root.getByRole('button', { name, exact: true })

const choices = ['分页的基本单位是？', '进程调度的基本单位是？'].map((stem, i) => ({
  id: 'q' + i, type: 'choice', stem, enabled: true, answer: i ? 'B' : 'A', answerSource: 'source',
  options: [{ label: 'A', text: '页' }, { label: 'B', text: '进程' }], explanation: i ? '调度解析' : '分页解析',
}))

async function openQuiz(page, questions = choices) {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.publicDemo = true
  mock.member = { name: '移动练习' }
  await mock.install()
  await page.route('**/api/health', route => route.fulfill({ json: {
    ok: true, user: mock.member, public: true, study_scope: 'mobile-quiz', study_bank_sync: true,
  } }))
  await page.route('**/api/study/banks', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/')
  await button(page, '学习练习').click()
  await button(page, '我的题库').click()
  const frame = page.frameLocator('iframe[title="学习工作台"]')
  await frame.getByRole('checkbox', { name: /同步新题库到账号/ }).uncheck()
  const archive = { format: 'frameseek-study-bank', version: 1, exportedAt: 1, assets: [],
    studySet: { title: '操作系统', sourceFile: '练习.docx', questions } }
  await frame.locator('.library-page input[type=file]').setInputFiles({
    name: '练习.frameseek.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)),
  })
  await button(frame, '保存并练习').click()
  await frame.getByRole('button', { name: /整套自测/ }).click()
  await button(frame, '开始作答').click()
  const quiz = frame.locator('.quiz-page')
  await expect(quiz).toBeVisible()
  const bar = quiz.locator('.quiz-bar')
  const foot = quiz.locator('.quiz-mobile-nav')
  const number = button(bar, '题目列表').locator('strong')
  const host = page.getByRole('dialog', { name: '专注作答' })
  const sheet = frame.getByRole('dialog', { name: '本题答案' })
  const jump = async keyword => {
    await button(bar, '题目列表').click()
    const drawer = frame.getByRole('dialog', { name: '题目列表' })
    await drawer.getByRole('searchbox').fill(keyword)
    await drawer.locator('.rows button').click()
    await expect(drawer).toBeHidden()
  }
  return { frame, quiz, host, bar, foot, number, sheet, jump }
}

test('mobile focus survives manual navigation and auto-advance', async ({ page }) => {
  const { quiz, bar, foot, host, number } = await openQuiz(page)
  await button(bar, '专注作答').click()
  await expect(host).toBeVisible()
  await button(bar, '下一题').click()
  await expect(number).toHaveText('2')
  await expect(button(bar, '退出专注')).toBeVisible()
  await expect(host).toBeVisible()
  await page.setViewportSize({ width: 844, height: 390 })
  await expect(button(quiz, '查看答案')).toBeInViewport()
  await expect(quiz.getByRole('radio', { name: '交卷判' })).toBeChecked()
  await expect(host).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await button(foot, '上一题').click()
  await expect(number).toHaveText('1')
  await quiz.locator('.choice-grid button').first().click()
  await expect(number).toHaveText('2')
  await expect(button(bar, '退出专注')).toBeVisible()
  await expect(host).toBeVisible()
})

test('automatic focus respects an explicit exit and re-entry across jumps on mobile', async ({ page }) => {
  const { jump, bar, host } = await openQuiz(page, [...choices, {
    id: 'long', type: 'short', stem: '阅读下列访问序列。\n' + '记录一次访问。\n'.repeat(8),
    answer: '按时间顺序记录。', enabled: true, answerSource: 'source', options: [],
  }])
  await jump('访问序列')
  await expect(host).toBeVisible()
  await button(bar, '退出专注').click()
  await expect(host).toBeHidden()
  await jump('分页')
  await jump('访问序列')
  await expect(button(bar, '专注作答')).toBeVisible()
  await expect(host).toBeHidden()
  await button(bar, '专注作答').click()
  await jump('调度')
  await expect(button(bar, '退出专注')).toBeVisible()
  await expect(host).toBeVisible()
})

test('viewing the current answer is read-only, cancels pending advance and closes on navigation', async ({ page }) => {
  const { quiz, bar, foot, number, host, sheet } = await openQuiz(page)
  const posts = []
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/study/')) posts.push(request.url())
  })
  await page.setViewportSize({ width: 320, height: 680 })
  const feedback = quiz.locator('.instant-feedback')
  const firstIsPaging = (await quiz.locator('h2').innerText()).includes('分页')
  const reveal = button(foot, '查看答案')
  await reveal.click()
  await expect(sheet).toContainText(firstIsPaging ? '分页解析' : '调度解析')
  await expect(sheet).toContainText(firstIsPaging ? '页' : '进程')
  await expect(button(sheet, '返回作答')).toBeInViewport()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('a')
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(number).toHaveText('1')
  await expect(button(bar, '题目列表')).toHaveAttribute('aria-description', /已答 0 题/)
  await expect(feedback).toHaveCount(0)
  await button(bar, '专注作答').click()
  await expect(host).toBeVisible()
  // Dispatch in one task so the reveal reliably beats the 320 ms auto-advance.
  await quiz.evaluate(el => {
    el.querySelector('.choice-grid button').click()
    el.querySelector('.quiz-mobile-nav [aria-haspopup="dialog"]').click()
  })
  await expect(sheet).toBeVisible()
  await page.waitForTimeout(420)
  await expect(sheet).toContainText('第 1 题')
  await button(sheet, '下一题').click()
  await expect(sheet).toBeHidden()
  await expect(number).toHaveText('2')
  await expect(host).toBeVisible()
  await reveal.click()
  await expect(sheet).toContainText(firstIsPaging ? '调度解析' : '分页解析')
  await expect(sheet).not.toContainText(firstIsPaging ? '分页解析' : '调度解析')
  await expect(button(sheet, '下一题')).toHaveCount(0)
  await button(sheet, '返回作答').click()
  await button(foot, '上一题').click()
  await expect(quiz.locator('.choice-grid button').first()).toHaveAttribute('aria-pressed', 'true')
  await expect(button(bar, '题目列表')).toHaveAttribute('aria-description', /已答 1 题/)
  await expect(feedback).toHaveCount(0)
  expect(posts).toEqual([])
})

test('mobile grading is reachable on the card and gives feedback without advancing', async ({ page }) => {
  const { quiz, bar, foot, host, number } = await openQuiz(page)
  await page.setViewportSize({ width: 320, height: 620 })
  const mode = label => quiz.getByRole('radio', { name: label, exact: true })
  await expect(mode('交卷判')).toBeChecked()
  await mode('逐题判').click()
  await button(bar, '专注作答').click()
  await expect(host).toBeVisible()
  const options = quiz.locator('.choice-grid button')
  const correct = (await quiz.locator('h2').innerText()).includes('分页') ? 0 : 1
  await options.nth(1 - correct).click()
  const badge = quiz.locator('.instant-feedback__badge')
  await expect(badge).toHaveText('回答有误')
  await expect(badge).toBeInViewport()
  await options.nth(correct).click()
  await expect(badge).toHaveText('回答正确')
  await expect(number).toHaveText('1')
  await button(quiz.locator('.instant-feedback'), '继续下一题').click()
  await expect(number).toHaveText('2')
  await expect(mode('逐题判')).toBeChecked()
  await expect(badge).toHaveCount(0)
  await expect(button(bar, '退出专注')).toBeVisible()
  await mode('交卷判').click()
  await button(foot, '上一题').click()
  await expect(mode('交卷判')).toBeChecked()
  await expect(badge).toHaveCount(0)
  await expect(options.nth(correct)).toHaveAttribute('aria-pressed', 'true')
})

test('multiple choice waits for a check, and viewing an answer preserves a partial selection', async ({ page }) => {
  const { quiz, foot, sheet, jump } = await openQuiz(page, [...choices, {
    ...choices[0], id: 'multiple', stem: '选择所有存储设备。', answer: 'AB',
    options: [{ label: 'A', text: '硬盘' }, { label: 'B', text: '光盘' }, { label: 'C', text: '显示器' }],
    explanation: '硬盘和光盘均可存储数据。',
  }])
  await jump('存储设备')
  await quiz.getByRole('radio', { name: '逐题判' }).click()
  const options = quiz.locator('.choice-grid button')
  await options.first().click()
  await button(foot, '查看答案').click()
  await expect(sheet).toContainText('硬盘')
  await expect(sheet).toContainText('光盘')
  await button(sheet, '返回作答').click()
  await expect(options.first()).toHaveAttribute('aria-pressed', 'true')
  await expect(options.nth(1)).toHaveAttribute('aria-pressed', 'false')
  await options.nth(1).click()
  await expect(quiz.locator('.instant-feedback')).toHaveCount(0)
  await button(quiz, '判这一题').click()
  await expect(quiz.locator('.instant-feedback__badge')).toHaveText('回答正确')
})

test('a missing key stays ungraded until an explicit check, then reuses its AI reference', async ({ page }) => {
  const { quiz, foot, sheet, jump } = await openQuiz(page, [...choices, {
    id: 'short', type: 'short', stem: '简述缺页中断的原因。', enabled: true, options: [],
    answer: '', answerSource: 'missing', explanation: '关注页面是否在内存中。',
  }])
  const reviews = []
  await page.route('**/api/language/review', route => {
    reviews.push(route.request().postDataJSON().answer)
    return route.fulfill({ json: {
      score: 95, issues: [], summary: '要点准确。', referenceAnswer: '访问的页尚未调入内存。',
    } })
  })
  await jump('缺页中断')
  await quiz.getByRole('radio', { name: '逐题判' }).click()
  const editor = quiz.locator('[role=tabpanel]:visible textarea').first()
  await editor.fill('需要的页面不在内存。')
  await button(foot, '查看答案').click()
  await expect(sheet).toContainText('暂时没有参考答案')
  await expect(sheet).toContainText('关注页面是否在内存中。')
  await button(sheet, '返回作答').click()
  await expect(editor).toHaveValue('需要的页面不在内存。')
  await expect(quiz.locator('.instant-feedback')).toHaveCount(0)
  expect(reviews).toEqual([])
  await button(quiz, '判这一题').click()
  await expect(quiz.locator('.instant-feedback__score')).toHaveText('95 分')
  await expect(quiz.locator('.instant-feedback')).toContainText('AI 参考答案')
  await button(foot, '查看答案').click()
  await expect(sheet).toContainText('AI 参考答案')
  await expect(sheet).toContainText('访问的页尚未调入内存。')
  await button(sheet, '关闭答案').click()
  await expect(editor).toHaveValue('需要的页面不在内存。')
  expect(reviews).toEqual(['需要的页面不在内存。'])
})
