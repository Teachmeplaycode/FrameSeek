import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

const frameSelector = 'iframe[title="学习工作台"]'
const api = '/api/study/recall/api'
const bank = {
  name: '本地算术练习.txt', mimeType: 'text/plain',
  buffer: Buffer.from('一、选择题\n1. 三加二等于几？\nA. 5\nB. 6\n答案：A'),
}

const sumReasons = 'A（正确）：把三个和两个合起来共五个。\nB（错误）：六比三与二的和多一个。'

async function record(page, name) {
  if (process.env.PUBLIC_STUDY_SHOTS) {
    await page.screenshot({ path: `${process.env.PUBLIC_STUDY_SHOTS}/${name}.png`, animations: 'disabled' })
  }
}

async function publicSite(page, { url = '/', legacy = false, signedIn = false } = {}) {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.publicDemo = true
  if (signedIn) mock.member = { name: '第一个测试账号' }
  await mock.install()
  const identity = { legacy, scope: 'browser-a' }
  await page.route('**/api/health', route => route.fulfill({ json: {
    ok: true, public: true, user: mock.member, oauth: [],
    ...(!identity.legacy && { study_scope: mock.member ? identity.scope : 'anonymous' }),
  } }))
  await page.route(`**${api}/assist/status`, route => route.fulfill({ json: {
    available: Boolean(mock.member), reason: mock.member ? 'ok' : 'unavailable', models: [], defaultModel: '帧寻 AI',
  } }))
  await page.goto(url)
  const rail = page.getByRole('navigation', { name: '工作区导航' })
  const practice = rail.getByRole('button', { name: '学习练习' })
  const embed = page.frameLocator(frameSelector)
  const notice = page.locator('.study-workspace__notice')
  return { mock, identity, rail, practice, embed, notice }
}

test('public study supports a local bank, practice and mistakes without any server AI calls', async ({ page }) => {
  const { mock, rail, practice, embed, notice } = await publicSite(page)
  await practice.click()
  await expect(notice).toContainText('仅保存在此浏览器')
  await expect(notice).toContainText('登录')
  await expect(page.getByLabel('练习要求')).toBeVisible()
  await record(page, 'visitor-study-chat')
  await page.getByRole('button', { name: '我的题库', exact: true }).click()
  await expect(page.getByRole('button', { name: '从历史对话出题' })).toHaveCount(0)
  await expect(embed.getByRole('button', { name: '设置', exact: true })).toHaveCount(0)
  await embed.getByRole('button', { name: /^导入(资料|文件|题库)$/ }).click()
  await embed.getByLabel('选择题库文件').setInputFiles(bank)
  await expect(embed.locator('.question-editor')).toHaveCount(1)
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  const quiz = embed.locator('.quiz-page')
  await quiz.getByRole('button', { name: '专注作答' }).click()
  await expect(page.getByRole('dialog', { name: '专注作答' })).toBeVisible()
  await quiz.getByRole('button', { name: 'AI 答疑' }).click()
  await embed.getByRole('button', { name: '登录后使用 AI 答疑' }).click()
  const login = page.getByRole('dialog', { name: '登录' })
  await expect(page.getByRole('dialog', { name: '专注作答' })).toHaveCount(0)
  await expect(login).toContainText('请先导出')
  await record(page, 'anonymous-login')
  await login.getByRole('button', { name: '关闭' }).click()
  await embed.getByRole('button', { name: '收起答疑' }).last().click()
  await quiz.getByRole('radio', { name: '交卷判' }).click()
  await quiz.getByRole('button', { name: /6/ }).click()
  await quiz.getByRole('button', { name: '交卷', exact: true }).click()
  await expect(embed.locator('.result-review')).toContainText('三加二')
  await rail.getByRole('button', { name: '错题本' }).click()
  await expect(embed.getByRole('heading', { name: '错题本' })).toBeVisible()
  await expect(embed.getByText(/三加二/).first()).toBeVisible()
  await record(page, 'anonymous-mistakes')
  await rail.getByRole('button', { name: '个人知识库' }).click()
  await expect(embed.getByRole('listitem').filter({ hasText: '本地算术练习' })).toBeVisible()
  await practice.click()
  await expect(embed.locator('.result-review')).toContainText('三加二')
  expect(mock.requests.filter(r => r.path.startsWith('/api/study/')).map(r => r.path)).toEqual([])
})

test('web AI import and tutoring carry the active account scope and signing out isolates the bank', async ({ page }) => {
  const { practice, embed, rail, identity, mock, notice } = await publicSite(page, { signedIn: true })
  const calls = []
  for (const [path, result] of [
    ['/ai/answers/explain/batch', null],
    ['/assist/ask', { answer: '画两组圆点，合起来数一数。' }],
  ]) {
    await page.route(`**${api}${path}`, route => {
      calls.push({ path, scope: route.request().headers()['x-study-scope'], body: route.request().postDataJSON() })
      const body = route.request().postDataJSON()
      return route.fulfill({ json: result || { explanations: { [body.questions[0].id]: sumReasons } } })
    })
  }
  await practice.click()
  await page.getByRole('button', { name: '导入现成题库' }).click()
  const ai = embed.getByRole('checkbox', { name: /用 AI 辅助整理/ })
  await expect(ai).toBeChecked()
  await expect(embed.getByText(/将待补题目的文字发送给站点 AI/)).toBeVisible()
  await embed.getByLabel('选择题库文件').setInputFiles(bank)
  await expect.poll(() => calls.length).toBe(1)
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  await embed.locator('.quiz-page').getByRole('button', { name: 'AI 答疑' }).click()
  const tutor = embed.locator('.question-tutor')
  await tutor.getByLabel('向 AI 提问').fill('能给我一个思路吗？')
  await tutor.locator('button[type="submit"]').click()
  await expect(tutor).toContainText('画两组圆点')
  await record(page, 'member-tutor')
  expect(calls.map(({ path, scope }) => [path, scope])).toEqual([
    ['/ai/answers/explain/batch', identity.scope], ['/assist/ask', identity.scope],
  ])
  expect(calls[0].body).toMatchObject({ questions: [{ stem: '三加二等于几？', answer: 'A' }] })
  expect(calls[0].body).not.toHaveProperty('text')
  expect(calls[1].body).toMatchObject({ revealAnswer: false, reference: '', explanation: '' })
  expect(mock.requests.filter(r => r.path.startsWith('/api/study/')).map(r => r.path)).toEqual([])
  await rail.getByRole('button', { name: '首页' }).click()
  await page.locator('.member-chip').click()
  await page.getByRole('button', { name: '退出登录' }).click()
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible()
  await practice.click()
  await expect(notice.getByRole('button', { name: '登录' })).toBeVisible()
  await page.getByRole('button', { name: '我的题库', exact: true }).click()
  await expect(embed.getByRole('heading', { name: '还没有题库' })).toBeVisible()
  await expect(embed.getByText('本地算术练习')).toHaveCount(0)
})

test('web login returns to the study workspace and a new account scope detaches the old frame', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { mock, identity, practice, embed, notice } = await publicSite(page)
  await practice.click()
  await expect(notice).toBeVisible()
  expect(await notice.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await record(page, 'mobile-banks')
  const send = (type, scope) => embed.locator('body').evaluate((_, message) => {
    window.parent.postMessage(message, window.location.origin)
  }, { channel: 'frameseek-study', type, study_scope: scope })
  await send('request-login', 'different-scope')
  await send('open-host-settings', 'anonymous')
  await send('request-practice', 'anonymous')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await notice.getByRole('button', { name: '登录' }).click()
  const dialog = page.getByRole('dialog', { name: '登录' })
  await expect(dialog).toContainText('请先导出')
  await expect(dialog).not.toContainText('账号额度')
  await dialog.getByRole('button', { name: /游客体验/ }).click()
  await expect(notice).toContainText('题库和练习记录仅保存在此浏览器')
  await expect(notice).not.toContainText('账号额度')
  await expect(notice.getByRole('button', { name: '登录' })).toHaveCount(0)
  await expect(practice).toHaveAttribute('aria-current', 'page')
  // The signed-in notice can paint before the new, account-scoped iframe navigates.
  await expect.poll(() => page.frames().some(f => f.url().includes('/study/'))).toBe(true)
  const previous = page.frames().find(f => f.url().includes('/study/'))
  expect(previous).toBeTruthy()
  identity.scope = 'browser-b'
  mock.member = { ...mock.member, name: '第二个测试账号' }
  await page.evaluate(() => {
    const channel = new BroadcastChannel('frameseek-member')
    channel.postMessage({ type: 'changed' })
    channel.close()
  })
  await expect.poll(() => previous.isDetached()).toBe(true)
  await expect(notice).toBeVisible()
  await expect(page.locator('.member-chip')).toContainText('第二个测试账号')
  await expect(practice).toHaveAttribute('aria-current', 'page')
})

test('a legacy public response cannot open desktop storage and standalone login reuses the member dialog', async ({ page }) => {
  const { identity, practice, notice } = await publicSite(page, { legacy: true })
  await practice.click()
  await expect(page.getByRole('alert')).toContainText('暂时无法确认学习空间')
  await expect(page.locator(frameSelector)).toHaveCount(0)
  identity.legacy = false
  await page.goto('/?login=study')
  await expect(page.getByRole('dialog', { name: '登录' })).toBeVisible()
  await expect(notice).toBeVisible()
  await expect(page).not.toHaveURL(/login=study/)
})

test('practice chat imports original exercises locally and keeps the review accessible to guests', async ({ page }) => {
  const { practice, mock, embed } = await publicSite(page)
  await practice.click()
  await record(page, 'visitor-study-entry')
  await expect(page.getByRole('heading', { name: '今天练什么？' })).toBeVisible()
  const upload = page.locator('.study-chat__composer input[type=file]')
  await expect(upload).toHaveAttribute('accept', /\.doc,/)
  await upload.setInputFiles(bank)
  await page.getByLabel('练习要求').fill('整理题库，不要重新出题')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('.study-chat__result')).toContainText('已整理 1 道题')
  await record(page, 'visitor-chat-bank')
  await page.getByRole('button', { name: '打开题库' }).click()
  await expect(embed.locator('.question-editor')).toHaveCount(1)
  await page.getByRole('button', { name: '返回练习对话' }).click()
  await expect(page.locator('.study-chat__result')).toContainText('本地算术练习')
  expect(mock.requests.filter(r => r.path.startsWith('/api/study/')).map(r => r.path)).toEqual([])
})

test('signed-in practice chat reports real repair progress and keeps the bank if the quota runs out', async ({ page }) => {
  const { practice, identity, embed } = await publicSite(page, { signedIn: true })
  const calls = []
  let resume
  const pending = new Promise(resolve => { resume = resolve })
  await page.route(`**${api}/ai/answers/explain/batch`, async route => {
    const body = route.request().postDataJSON()
    calls.push({ body, scope: route.request().headers()['x-study-scope'] })
    if (calls.length > 1) return route.fulfill({ status: 429, json: { detail: '提问额度不足' } })
    await pending
    return route.fulfill({ json: { explanations: { [body.questions[0].id]: sumReasons } } })
  })
  await practice.click()
  const upload = page.locator('.study-chat__composer input[type=file]')
  const reply = page.locator('.study-chat__reply').last()
  await expect(page.getByRole('checkbox', { name: 'AI 自动修复' })).toBeChecked()
  await upload.setInputFiles(bank)
  await expect(page.locator('.study-chat__privacy')).toContainText('将待补题目的文字发送给站点 AI')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(reply).toContainText('AI 正在整理第 1 / 1 批')
  await record(page, 'member-repair-running')
  resume()
  await expect(reply).toContainText('AI 已补充 1 题')
  await record(page, 'member-repair-complete')
  await upload.setInputFiles({ ...bank, name: '另一套练习.txt' })
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(reply).toContainText('AI 整理未完成')
  await expect(reply).toContainText('提问额度不足')
  await expect(page.locator('.study-chat__reply').first()).toContainText('AI 已补充 1 题')
  await record(page, 'member-repair-quota')
  await reply.getByRole('button', { name: '打开题库' }).click()
  await expect(embed.getByLabel('题干', { exact: true })).toHaveValue('三加二等于几？')
  expect(calls.map(c => c.scope)).toEqual([identity.scope, identity.scope])
  expect(calls[0].body).not.toHaveProperty('text')
})

test('signed-in practice chat shares the AI opt-out with direct import and keeps the original bank', async ({ page }) => {
  const { practice, embed, mock } = await publicSite(page, { signedIn: true })
  await practice.click()
  const ai = page.getByRole('checkbox', { name: 'AI 自动修复' })
  await expect(ai).toBeChecked()
  await ai.uncheck()
  await page.getByRole('button', { name: '导入现成题库' }).click()
  await expect(embed.getByRole('checkbox', { name: /用 AI 辅助整理/ })).not.toBeChecked()
  await page.getByRole('button', { name: '返回练习对话' }).click()
  await page.locator('.study-chat__composer input[type=file]').setInputFiles(bank)
  await page.getByLabel('练习要求').fill('整理题库，不要重新出题')
  await expect(page.getByLabel('文件用途')).toHaveValue('questions')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('.study-chat__result')).toContainText('已整理 1 道题')
  expect(mock.requests.filter(r => r.path.startsWith('/api/study/'))).toEqual([])
  await page.reload()
  await practice.click()
  await expect(page.locator('.study-workspace__notice')).toBeVisible()
  await expect(ai).not.toBeChecked()
})

test('explicit material and topic requests use only the metered current-account generator', async ({ page }) => {
  const { practice, identity, mock, embed } = await publicSite(page, { signedIn: true })
  const calls = []
  await page.route(`**${api}/ai/organize`, route => {
    calls.push({ scope: route.request().headers()['x-study-scope'], ...route.request().postDataJSON() })
    return route.fulfill({ json: { questions: [{
      type: 'choice', stem: '三加二等于几？', options: [{ label: 'A', text: '5' }, { label: 'B', text: '6' }],
      id: 'q_addition', raw: '三加二等于几？', answerSource: 'ai', enabled: true, confidence: 0.85, warnings: [],
      answer: 'A', explanation: sumReasons, explanationSource: 'ai',
    }] } })
  })
  await practice.click()
  const input = page.getByLabel('练习要求')
  const prompt = '出 1 道选择题'
  const text = '三个加两个等于五个。'
  await page.locator('.study-chat__composer input[type=file]').setInputFiles({
    name: '算术笔记.md', mimeType: 'text/markdown', buffer: Buffer.from(text),
  })
  await input.fill(prompt)
  await expect(page.getByLabel('文件用途')).toHaveValue('material')
  // The editor accepts drafts while its account-scoped iframe is starting.
  // Enter submits only once the generator can receive a request.
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
  await record(page, 'member-practice-material')
  await input.press('Enter')
  await expect(page.locator('.study-chat__result')).toContainText('已生成 1 道题')
  await page.getByRole('button', { name: '打开题库' }).click()
  await expect(embed.locator('.question-editor')).toHaveCount(1)
  await page.getByRole('button', { name: '返回练习对话' }).click()
  const topic = '练习个位数加法'
  await input.fill(topic)
  await input.press('Enter')
  await expect(page.locator('.study-chat__result')).toHaveCount(2)
  expect(calls).toEqual([
    { scope: identity.scope, mode: 'material', instruction: prompt, text },
    { scope: identity.scope, mode: 'material', instruction: topic, text: topic },
  ])
  expect(mock.requests.filter(r => r.path.startsWith('/api/study/'))).toEqual([])
})

test('an exported DOC retains its source answers and only asks for unfilled fields after partial results', async ({ page }) => {
  const { practice, embed } = await publicSite(page, { signedIn: true })
  const calls = []
  await page.route(`**${api}/ai/answers/explain/batch`, route => {
    const { questions } = route.request().postDataJSON()
    calls.push(questions.map(q => q.stem))
    const explanations = {}
    for (const q of questions) {
      // Simulate a missing reason on the initial request and bounded automatic retry.
      explanations[q.id] = calls.length <= 2 && q.stem === '哪一个是偶数？' ? 'B（正确）：8 可以被二整除。' :
        q.options.map(o => o.label === q.answer ? o.label + '（正确）：' + o.text + ' 除以二余零。' :
          o.label + '（错误）：' + o.text + ' 除以二余一。').join('\n')
    }
    return route.fulfill({ json: { explanations } })
  })
  await practice.click()
  const text = [
    '一、单选题（共3题）',
    '1、哪个数是偶数？', 'A、3', 'B、4', '正确答案：B', '解析：选项 B 能被二整除。',
    '2、下列哪个数是偶数？', 'A、6', 'B、7', '正确答案：A',
    '3、哪一个是偶数？', 'A、9', 'B、8', '正确答案：B',
  ].map(value => '<p>' + value + '</p>').join('')
  await page.locator('.study-chat__composer input[type=file]').setInputFiles({
    name: '算术题库.doc', mimeType: 'application/msword', buffer: Buffer.from(text),
  })
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('.study-chat__reply')).toContainText('1 题未返回有效结果')
  await page.getByRole('button', { name: '打开题库' }).click()
  await expect(embed.getByText('解析 2 / 3', { exact: true })).toBeVisible()
  await embed.getByRole('button', { name: /AI 修复缺项（1 批）/ }).click()
  await expect(embed.getByText('解析 3 / 3', { exact: true })).toBeVisible()
  expect(calls).toEqual([['哪个数是偶数？', '下列哪个数是偶数？', '哪一个是偶数？'], ['哪一个是偶数？'], ['哪一个是偶数？']])
  await expect(embed.getByText('查看原有解析').first()).toBeVisible()
  await record(page, 'member-doc-retried')
})

test('web choice explanations survive reloading and stay hidden until submission', async ({ page }) => {
  const { practice, embed } = await publicSite(page, { signedIn: true })
  let calls = 0
  const reasons = [
    'A（错误）：3 除以 2 余 1，是奇数。',
    'B（正确）：4 等于 2 乘以 2，能被 2 整除。',
    'C（错误）：5 除以 2 余 1，不能整除。',
    'D（错误）：7 是两个 3 加 1，也是奇数。',
  ]
  await page.route('**' + api + '/ai/answers/explain/batch', route => {
    const { questions: [q] } = route.request().postDataJSON()
    calls++
    return route.fulfill({ json: { explanations: { [q.id]: reasons.join('\n') } } })
  })
  await practice.click()
  await page.locator('.study-chat__composer input[type=file]').setInputFiles({
    ...bank, name: '奇偶判断.txt',
    buffer: Buffer.from('一、单选题\n1. 下列哪一个数是偶数？\nA. 3\nB. 4\nC. 5\nD. 7\n答案：B\n解析：选择 B。'),
  })
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('.study-chat__reply')).toContainText('AI 已补充 1 题')
  await page.reload()
  await practice.click()
  await page.getByRole('button', { name: '我的题库', exact: true }).click()
  await embed.getByTitle('练习', { exact: true }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  const quiz = embed.locator('.quiz-page')
  await quiz.getByRole('radio', { name: '交卷判' }).click()
  await quiz.getByRole('button', { name: /C.*5/ }).click()
  await expect(quiz).not.toContainText('能被 2 整除')
  await expect(quiz.getByLabel('逐项解析')).toHaveCount(0)
  await quiz.getByRole('button', { name: '交卷', exact: true }).click()
  const result = embed.locator('.result-review')
  const rows = result.getByLabel('逐项解析')
  await expect(rows.locator('dt')).toHaveText(['C · 误选', 'B · 应选'])
  const explanation = index => reasons[index].split('：')[1]
  await expect(rows.locator('dd')).toHaveText([explanation(2), explanation(1)])
  const other = result.locator('details').filter({ hasText: '其余 2 个选项' })
  await expect(other.locator('dl')).toBeHidden()
  await other.locator('summary').click()
  await expect(other.locator('dt')).toHaveText(['A · 不选', 'D · 不选'])
  await expect(other.locator('dd')).toHaveText([explanation(0), explanation(3)])
  await result.getByText('查看原有解析').click()
  await expect(result.getByText('选择 B。', { exact: true })).toBeVisible()
  await rows.scrollIntoViewIfNeeded()
  await record(page, 'member-choice-review')
  await embed.getByRole('button', { name: '隐藏答案' }).click()
  await expect(rows).toHaveCount(0)

  await embed.getByRole('button', { name: '订正本轮 1 道' }).click()
  await expect(quiz.getByRole('radio', { name: '逐题判' })).toBeChecked()
  await expect(quiz.locator('.instant-feedback, .quiz-card__tags')).toHaveCount(0)
  await quiz.getByRole('button', { name: /A.*3/ }).click()
  await expect(quiz.getByLabel('逐项解析').locator('dt')).toHaveText(['A · 误选', 'B · 应选'])
  await quiz.locator('.answer-good').click()
  await expect(quiz.locator('.instant-feedback')).toContainText('按首次作答计分')
  await quiz.getByRole('button', { name: '完成本轮' }).click()
  await embed.getByRole('button', { name: '继续订正 1 道' }).click()
  await expect(quiz.getByLabel('逐项解析')).toHaveCount(0)
  await quiz.getByRole('button', { name: /B.*4/ }).click()
  await quiz.getByRole('button', { name: '完成本轮' }).click()
  await expect(embed.locator('.result-hero')).toContainText('本轮完成')
  await expect(embed.locator('.result-hero')).toContainText('首次 0 分')
  expect(calls).toBe(1)
})

test('generated exercises get missing option reasons even when they already have a key', async ({ page }) => {
  const { practice, embed } = await publicSite(page, { signedIn: true })
  await page.route('**' + api + '/ai/organize', route => route.fulfill({ json: { questions: [{
    type: 'choice', stem: '三加二等于几？', options: [{ label: 'A', text: '5' }, { label: 'B', text: '6' }],
    id: 'q_generated', raw: '三加二等于几？', answerSource: 'ai', enabled: true, confidence: 0.85, warnings: [],
    answer: 'A', explanation: '',
  }] } }))
  const requested = []
  await page.route('**' + api + '/ai/answers/explain/batch', route => {
    const { questions } = route.request().postDataJSON()
    requested.push(questions.map(q => q.id))
    return route.fulfill({ json: { explanations: { [questions[0].id]: sumReasons } } })
  })
  await practice.click()
  await page.getByLabel('练习要求').fill('练习个位数加法')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('.study-chat__reply')).toContainText('AI 已补充 1 题')
  await page.getByRole('button', { name: '打开题库' }).click()
  await expect(embed.getByText('解析 1 / 1', { exact: true })).toBeVisible()
  expect(requested).toEqual([['q_generated']])
})

test('material generation binds the original document table under the active account', async ({ page }) => {
  const { practice, embed, identity } = await publicSite(page, { signedIn: true })
  const calls = []
  const table = '| 门店 | 销量 |\n| --- | --- |\n| 甲 | 12 |\n| 乙 | 27 |'
  await page.route('**' + api + '/ai/organize-document', route => {
    const req = route.request()
    calls.push({ scope: req.headers()['x-study-scope'], ...req.postDataJSON() })
    return route.fulfill({ json: { questions: [{
      id: 'shop', type: 'choice', stem: '根据下表，乙门店的销量是多少？', raw: '门店销量',
      options: [{ label: 'A', text: '12' }, { label: 'B', text: '27' }],
      enabled: true, confidence: 1, warnings: [], materialSection: 0,
      answer: 'B', answerSource: 'ai', explanationSource: 'ai',
      explanation: 'A（错误）：12 件属于甲门店的销量。\nB（正确）：乙门店一行显示销量为 27 件。',
    }] } })
  })
  await practice.click()
  await page.locator('.study-chat__composer input[type=file]').setInputFiles({
    name: '门店资料.md', mimeType: 'text/markdown', buffer: Buffer.from(table),
  })
  await page.getByLabel('文件用途').selectOption('material')
  await expect(page.locator('.study-chat__privacy')).toContainText('图表')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('.study-chat__result')).toContainText('已生成 1 道题')
  expect(calls).toEqual([expect.objectContaining({
    scope: identity.scope, table_sections: [0], section_lengths: [Array.from(table).length], text: table, images: [],
  })])
  await page.getByRole('button', { name: '打开题库' }).click()
  const grid = embed.locator('.question-editor .study-rich-table')
  await expect(grid.locator('tbody tr')).toHaveText([/甲\s*12/, /乙\s*27/])
})
