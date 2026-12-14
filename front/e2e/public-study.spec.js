import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

const frameSelector = 'iframe[title="学习工作台"]'
const api = '/api/study/recall/api'
const bank = {
  name: '本地算术练习.txt', mimeType: 'text/plain',
  buffer: Buffer.from('一、选择题\n1. 三加二等于几？\nA. 5\nB. 6\n答案：A'),
}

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
  const practice = rail.getByRole('button', { name: '题库练习' })
  const embed = page.frameLocator(frameSelector)
  const notice = page.locator('.study-workspace__notice')
  return { mock, identity, rail, practice, embed, notice }
}

test('public study supports a local bank, practice and mistakes without any server AI calls', async ({ page }) => {
  const { mock, rail, practice, embed, notice } = await publicSite(page)
  await practice.click()
  await expect(notice).toContainText('仅保存在此浏览器')
  await expect(notice).toContainText('登录')
  await expect(page.getByLabel('练习要求')).toHaveCount(0)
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
    ['/ai/organize', { questions: [{
      type: 'choice', stem: '三加二等于几？', options: [{ label: 'A', text: '5' }, { label: 'B', text: '6' }],
      answer: 'A', explanation: '三个和两个合起来是五个。',
    }] }],
    ['/assist/ask', { answer: '画两组圆点，合起来数一数。' }],
  ]) {
    await page.route(`**${api}${path}`, route => {
      calls.push({ path, scope: route.request().headers()['x-study-scope'], body: route.request().postDataJSON() })
      return route.fulfill({ json: result })
    })
  }
  await practice.click()
  await embed.getByRole('button', { name: '导入文件' }).click()
  const ai = embed.getByRole('checkbox', { name: /用 AI 辅助整理/ })
  await expect(ai).not.toBeChecked()
  await ai.check()
  await expect(embed.getByText(/每个文件消耗 1 次提问额度/)).toBeVisible()
  await embed.getByLabel('选择题库文件').setInputFiles(bank)
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  await embed.locator('.quiz-page').getByRole('button', { name: 'AI 答疑' }).click()
  const tutor = embed.locator('.question-tutor')
  await tutor.getByLabel('向 AI 提问').fill('能给我一个思路吗？')
  await tutor.locator('button[type="submit"]').click()
  await expect(tutor).toContainText('画两组圆点')
  await record(page, 'member-tutor')
  expect(calls.map(({ path, scope }) => [path, scope])).toEqual([
    ['/ai/organize', identity.scope], ['/assist/ask', identity.scope],
  ])
  expect(calls[0].body).toEqual({ mode: 'questions', text: bank.buffer.toString() })
  expect(calls[1].body).toMatchObject({ revealAnswer: false, reference: '', explanation: '' })
  expect(mock.requests.filter(r => r.path.startsWith('/api/study/')).map(r => r.path)).toEqual([])
  await rail.getByRole('button', { name: '首页' }).click()
  await page.locator('.member-chip').click()
  await page.getByRole('button', { name: '退出登录' }).click()
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible()
  await practice.click()
  await expect(notice.getByRole('button', { name: '登录' })).toBeVisible()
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
  await expect(dialog).toContainText('账号额度')
  await dialog.getByRole('button', { name: /游客体验/ }).click()
  await expect(notice).toContainText('使用 AI 会消耗账号额度')
  await expect(notice.getByRole('button', { name: '登录' })).toHaveCount(0)
  await expect(practice).toHaveAttribute('aria-current', 'page')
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
