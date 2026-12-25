import { test, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { COMMANDS } from '../src/lib/commands.js'
import { MockApi, replayAnswer, researchAnswer, openSettings, video } from './mock-api.js'

const LINK = 'https://www.bilibili.com/video/BV1TEST00001'

async function start(page, setup) {
  const mock = new MockApi(page)
  setup?.(mock)
  await mock.install()
  await page.goto('/')
  return mock
}

// Paste a link and wait for the chat timeline to have its mock frames.
async function enterChat(page) {
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await expect(page.locator('.composer__input')).toBeVisible()
  await expect(lastAnswer(page).locator('.streaming-text')).toHaveText('视频概览已完成。')
  await expect(page.locator('button[aria-label="停止"]')).toHaveCount(0)
}

async function ask(page, question) {
  await page.locator('.composer__input').fill(question)
  await page.locator('.composer__input').press('Enter')
}

const lastAnswer = (page) => page.locator('.msg--assistant').last()

test('link opens the chat and streams material into it', async ({ page }) => {
  const mock = await start(page)
  await page.locator('.import-control__link').fill(LINK)
  await expect(page.locator('.import-control__submit')).toHaveAccessibleName('解析链接')
  await page.locator('.import-control__submit').click()
  const activity = page.getByRole('region', { name: '来源和解析进度' })
  await expect(activity).toContainText('语音 12 句')
  await expect(activity).toContainText('画面 8/8')
  await expect(lastAnswer(page).locator('.streaming-text')).toHaveText('视频概览已完成。')
  await expect(page.locator('.tl-sheet')).toHaveCount(8)
  expect(mock.runsSent()).toHaveLength(1)
  await page.reload()
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item').first().locator('.session-item__open').click()
  await expect(lastAnswer(page).locator('.streaming-text')).toHaveText('视频概览已完成。')
  expect(mock.runsSent()).toHaveLength(1)
})

test('a failed link is explained in the conversation', async ({ page }) => {
  await start(page, (m) => { m.linkError = { code: 'not_found', message: '视频不存在或已删除', retryable: false } })
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.getByRole('region', { name: '来源和解析进度' }).getByRole('alert')).toHaveText('视频不存在或已删除')
})

test('uploading a local file runs the same flow with OCR off by default', async ({ page }) => {
  const mock = await start(page)
  await page.locator('input[type=file]').setInputFiles(fileURLToPath(new URL('./fixtures/clip.mp4', import.meta.url)))
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await expect(page.locator('.composer__input')).toBeVisible()
  const upload = mock.requests.find((r) => r.method === 'POST' && r.path === '/api/videos')
  expect(upload?.body).toContain('name="sampling"\r\n\r\n{"preset":"auto","ocr_fps":0}')
})

test('an answer shows its steps inline, then the text, sources and footer', async ({ page }) => {
  const mock = await start(page)
  await enterChat(page)
  const release = mock.holdNextRun()
  await ask(page, '柚子会影响药物吗？帮我查一下')

  // While the run is held, the answer is a working step group and the stop button replaces send.
  await expect(lastAnswer(page).locator('.step-group[data-working]')).toBeVisible()
  await expect(page.locator('button[aria-label="停止"]')).toBeVisible()
  release()

  const answer = lastAnswer(page)
  await expect(answer.locator('.msg-footer__meta')).toContainText('4 步') // model rounds are not listed as steps
  await expect(answer.locator('.step-group')).toContainText('执行了 4 步')
  // Steps come before the text, as they happened.
  const order = await answer.locator('.bubble--assistant > *').evaluateAll((els) => els.map((e) => e.className))
  expect(order.findIndex((c) => c.includes('step-group'))).toBeLessThan(order.findIndex((c) => c.includes('streaming-text')))

  await expect(answer.locator('.streaming-text strong')).toHaveText('CYP3A4')
  await expect(answer.locator('.streaming-text .ts-chip')).toHaveText('00:30')
  await expect(answer.locator('.md-link')).toHaveAttribute('href', 'https://www.fda.gov/grapefruit')
  await expect(answer.locator('.source-card')).toHaveCount(1)
  await expect(answer.locator('.source-card__title')).toHaveText("Grapefruit Juice and Some Drugs Don't Mix")

  // Narration before the tool call ("我来查一下资料。") stayed out of the answer.
  await expect(answer.locator('.streaming-text')).not.toContainText('我来查一下资料')
  await answer.locator('.step-group .thought-line__head').click()
  await expect(answer.locator('.step__mark[data-kind="web"]').first()).toBeVisible() // each step shows its kind
  await page.screenshot({ path: 'test-results/chat-steps.png' })
})

test('a search step opens to verdicts per result', async ({ page }) => {
  await start(page)
  await enterChat(page)
  await ask(page, '查一下资料')
  const answer = lastAnswer(page)
  await expect(answer.locator('.msg-footer')).toBeVisible()
  await answer.locator('.step-group .thought-line__head').click()
  await answer.locator('.step__row', { hasText: '联网搜索' }).click()
  await expect(answer.locator('.viz-result')).toHaveCount(3)
  await expect(answer.locator('.viz-stamp')).toHaveText(['可靠', '存疑', '无关'])
  await expect(answer.locator('.viz-result[data-drop]')).toHaveCount(1)
  await answer.locator('.step__row', { hasText: '判断是否需要查资料' }).click()
  await expect(answer.locator('.viz-meter__value')).toHaveText('需要查资料 0.82')
})

test('the 联网 switch travels with the question', async ({ page }) => {
  const mock = await start(page)
  await enterChat(page)
  await ask(page, '第一个问题')
  await expect(lastAnswer(page).locator('.msg-footer')).toBeVisible()
  await page.locator('.chip-btn', { hasText: '联网' }).click()
  await expect(page.locator('.chip-btn', { hasText: '联网' })).toHaveAttribute('aria-pressed', 'false')
  await ask(page, '第二个问题')
  await expect(page.locator('.bubble__options').last()).toHaveText('不联网')
  await expect.poll(() => mock.explicitRunsSent().length).toBe(2)
  const [first, second] = mock.explicitRunsSent()
  expect([first.web, first.papers]).toEqual([true, true])
  expect([second.web, second.papers]).toEqual([false, true])
})

test('"/" opens the task menu and selects a task separately from user text', async ({ page }) => {
  await start(page)
  await enterChat(page)
  const input = page.locator('.composer__input')
  await input.fill('/')
  const menu = page.getByRole('listbox', { name: '常用任务' })
  await expect(menu.locator('.slash-menu__key')).toHaveText(COMMANDS.map(({ key }) => '/' + key))
  await input.press('ArrowDown')
  await input.press('Enter')
  await expect(input).toHaveValue('')
  await expect(page.locator('.composer__command')).toHaveAttribute('data-command', '时间线')
  await expect(page.locator('.slash-menu')).toHaveCount(0)
  await input.fill('/核')
  await expect(page.locator('.slash-menu__item')).toHaveText([/科普核查/, /核实/])
  await input.fill('/慢放')
  await input.press('Enter')
  await expect(input).toHaveValue('')
  await expect(page.locator('.composer__command')).toHaveAttribute('data-command', '慢放')
})

test('the timeline starts folded and opens for 选帧 and for cited times', async ({ page }) => {
  await start(page)
  await enterChat(page)
  const timeline = page.locator('.timeline')
  await expect(timeline).not.toHaveAttribute('data-open')
  await expect(timeline).toBeHidden()

  await page.locator('.chip-btn', { hasText: '选帧' }).click()
  await expect(timeline).toHaveAttribute('data-open')

  await page.getByRole('button', { name: '收起时间轴' }).click()
  await ask(page, '讲了什么')
  await lastAnswer(page).locator('.streaming-text .ts-chip').click()
  await expect(timeline).toHaveAttribute('data-open')
  await expect(page.locator('.tl-sheet.is-seeking')).toHaveCount(1)
})

test('stopping an answer marks it stopped', async ({ page }) => {
  const mock = await start(page)
  await enterChat(page)
  const release = mock.holdNextRun()
  await ask(page, '讲了什么')
  await page.locator('button[aria-label="停止"]').click()
  await expect(lastAnswer(page).locator('.bubble__error')).toHaveText('已停止')
  await expect(page.locator('button[aria-label="发送"]')).toBeVisible()
  release()
})

test('regenerate asks the same question again', async ({ page }) => {
  const mock = await start(page)
  await enterChat(page)
  await ask(page, '同一个问题')
  await expect(lastAnswer(page).locator('.msg-footer')).toBeVisible()
  await lastAnswer(page).locator('button[aria-label="重新回答"]').click()
  await expect.poll(() => mock.explicitRunsSent().map((b) => b.question)).toEqual(['同一个问题', '同一个问题'])
  await expect(page.locator('.msg--assistant')).toHaveCount(3)
})

test('a clip studio card is saved with its session and comes back on reopening', async ({ page }) => {
  const mock = await start(page, (m) => {
    m.addSession('clip1', {
      title: '有截取卡片的会话',
      messages: [
        { role: 'user', content: '第几步？', status: 'done', frames: [] },
        { role: 'assistant', content: '第 2 步。', status: 'done', events: [] },
        { role: 'assistant', content: '', status: 'done', manual: 'clip', request: '把 00:54 到 00:58 做成表情包 GIF', range: [54, 58], format: 'gif' },
      ],
    })
  })
  await enterChat(page)
  await page.locator('.composer__input').fill('把 00:10 到 00:14 做成表情包 GIF')
  await page.locator('.composer__input').press('Enter')
  await expect(page.locator('.clip-studio')).toBeVisible()
  await expect.poll(() => mock.studios).toEqual([{ job: 'job1', text: '把 00:10 到 00:14 做成表情包 GIF', start: 10, end: 14, format: 'gif' }])

  await page.locator('.desktop-sidebar .session-item', { hasText: '有截取卡片的会话' }).locator('.session-item__open').click()
  const card = page.locator('.clip-studio')
  await expect(card).toHaveCount(1)
  await expect(card.locator('.clip-studio__readout')).toContainText('起点 00:54.0')
  await expect(page.locator('.msg--user .bubble__text').last()).toHaveText('把 00:54 到 00:58 做成表情包 GIF')
})

test('history reopens saved sessions, old and new answer formats', async ({ page }) => {
  await start(page, (m) => {
    const events = researchAnswer().filter((e) => e.type !== 'assistant.message.delta')
    // New format: text deltas saved in order with the tool events.
    m.addSession('new1', {
      title: '新格式会话',
      messages: [
        { role: 'user', content: '新的问题', status: 'done', frames: [] },
        { role: 'assistant', content: '新格式的回答', status: 'done', events: [...events.slice(0, -1), { type: 'assistant.message.delta', delta: '新格式的回答', t: 7 }, events.at(-1)] },
      ],
    })
    // Old format (before 2026-10-15): no deltas in the events, just the content.
    m.addSession('old1', {
      title: '旧格式会话',
      messages: [
        { role: 'user', content: '旧的问题', status: 'done', frames: [] },
        { role: 'assistant', content: '旧格式的回答', status: 'done', events },
      ],
    })
  })
  await page.locator('.btn--history').click()
  await expect(page.locator('.history .session-item')).toHaveCount(2)

  await page.locator('.history .session-item', { hasText: '旧格式会话' }).locator('.session-item__open').click()
  await expect(lastAnswer(page).locator('.streaming-text')).toHaveText('旧格式的回答')
  await expect(lastAnswer(page).locator('.step-group')).toContainText('执行了 4 步')

  await page.locator('.desktop-sidebar .session-item', { hasText: '新格式会话' }).locator('.session-item__open').click()
  await expect(lastAnswer(page).locator('.streaming-text')).toHaveText('新格式的回答')
  await expect(page.locator('.msg--user .bubble__text')).toHaveText('新的问题')
})

test('accounts: scan a QR code to log in, the status updates', async ({ page }) => {
  const mock = await start(page)
  await openSettings(page)
  await page.getByRole('tab', { name: '平台账号' }).click()
  const bili = page.locator('.account-card', { hasText: 'B 站' })
  await expect(bili.locator('.viz-stamp')).toHaveText('未登录')
  await expect(page.locator('.account-card', { hasText: '腾讯元宝' })).toContainText('来自 backend/.env')
  await bili.getByRole('button', { name: '扫码登录' }).click()
  await expect(bili.locator('.qr-login__code img')).toBeVisible()
  await expect(bili.locator('.qr-login__hint')).toHaveText('用 B 站 App 扫码登录')
  await expect(bili.locator('.qr-login__veil')).toHaveText('已扫码', { timeout: 5000 })
  await expect(bili.locator('.viz-stamp')).toHaveText('已登录 · 测试用户', { timeout: 5000 })
  await expect(bili.locator('.qr-login')).toHaveCount(0)
  await expect(bili).toContainText('来自 扫码登录')
  // Cookie values are never sent to the page, only status.
  expect(mock.requests.filter((r) => r.path.startsWith('/api/accounts')).every((r) => !JSON.stringify(r.body || '').includes('SESSDATA'))).toBe(true)
})

test('a 视频号 link without a 元宝 login offers to scan', async ({ page }) => {
  await start(page, (mock) => {
    mock.linkError = { code: 'login_required', message: '解析视频号需要登录腾讯元宝：点右上角「账号」用微信扫码登录' }
  })
  await page.locator('.import-control__link').fill('https://weixin.qq.com/sph/AbCdEf')
  await page.locator('.import-control__submit').click()
  await page.getByRole('button', { name: '去扫码登录' }).click()
  await expect(page.locator('.account-card').first()).toContainText('腾讯元宝')
})

test('the web demo has no platform logins', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1')) // past the first-visit guide
  await start(page, (mock) => {
    mock.publicDemo = true
    mock.member = { name: '评委1', questions: { used: 0, limit: 10 }, imports: { used: 0, limit: 3 } }
    mock.linkError = { code: 'login_required', message: '解析视频号需要登录腾讯元宝：点右上角「账号」用微信扫码登录' }
  })
  await expect(page.locator('.topbar .top-tools__docs')).toBeVisible()
  await expect(page.locator('.topbar .top-tools__theme')).toBeVisible()
  await expect(page.getByRole('menu', { name: '设置菜单' })).toHaveCount(0)
  await expect(page.locator('.import-entry')).toContainText('支持 B 站、抖音、小红书、快手、视频号')
  await page.locator('.import-control__link').fill('https://weixin.qq.com/sph/AbCdEf')
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity').getByRole('alert')).toBeVisible()
  await expect(page.getByRole('button', { name: '去扫码登录' })).toHaveCount(0)
})

test('the web demo: importing asks for an account, then shows what is left today', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1')) // past the first-visit guide
  await start(page, (mock) => { mock.publicDemo = true; mock.oauth = ['github'] })
  await page.locator('.import-control__link').fill('https://www.bilibili.com/video/BV1TEST00001')
  await page.locator('.import-control__submit').click()
  const register = page.getByRole('dialog', { name: '注册账号' })
  await expect(register).toContainText('登录后才能导入视频和提问')
  await expect(register.getByRole('link', { name: '用 GitHub 登录' })).toHaveAttribute('href', /\/api\/auth\/github\/start$/)
  await register.getByLabel(/用户名/).fill('评委1')
  await register.getByPlaceholder('请设置至少 6 位密码').fill('secret1')
  await register.getByPlaceholder('请再次输入密码').fill('secret1')
  await register.getByRole('button', { name: '完成注册' }).click()
  await expect(page.locator('.member-chip')).toContainText('评委1')
  await expect(page.locator('.member-chip')).toContainText('今日提问 10/10')
  await page.locator('.member-chip').click()
  const mine = page.getByRole('dialog', { name: '我的' })
  await expect(mine).toContainText('今天的额度')
  await mine.getByRole('button', { name: '退出登录' }).click()
  await expect(page.getByRole('button', { name: '登录 / 注册' })).toBeVisible()
})

test('unlimited web accounts see usage instead of a daily balance', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  await start(page, (mock) => {
    mock.publicDemo = true
    mock.member = { name: '练习者', plan: 'free', label: '免费', questions: { used: 27, limit: null },
      imports: { used: 5, limit: null }, uploads: { used: 7, limit: null } }
  })
  await page.reload() // returning users can open their usage before the login dialog ever loads
  const chip = page.locator('.member-chip')
  await expect(chip).toContainText('练习者')
  await expect(chip).not.toContainText('今日提问')
  await chip.click()
  const mine = page.getByRole('dialog', { name: '我的' })
  await expect(mine).toContainText('今日使用')
  await expect(mine.locator('.profile__meter-head').first()).toHaveCSS('justify-content', 'space-between')
  await expect(mine).toContainText('27 次')
  await expect(mine).not.toContainText(/剩余|额度|重置|网站今日花费/)
  await expect(mine.locator('.profile__bar')).toHaveCount(0)
  await mine.getByRole('button', { name: '退出登录' }).click()
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByRole('dialog', { name: '登录' })).not.toContainText(/每天解析|提问 10 次/)
})

test('the web demo greets a first visit with the illustrated guide, once; 文档 can replay it', async ({ page }) => {
  await start(page, (mock) => { mock.publicDemo = true })
  const guide = page.getByRole('dialog', { name: '快速上手图文教程' })
  await expect(guide).toContainText('1/4')
  await expect(guide).toContainText('导入与提问')
  await expect(guide.locator('.guide-shot__frame img')).toHaveAttribute('src', /step-home\.webp$/)
  if (process.env.GUIDE_SHOTS) await page.screenshot({ path: `${process.env.GUIDE_SHOTS}/guide-1.png` })
  await guide.getByRole('button', { name: /下一步/ }).click()
  await expect(guide).toContainText('网页端账号与同步')
  await expect(guide.locator('.guide-shot__frame img')).toHaveAttribute('src', /step-auth\.webp$/)
  if (process.env.GUIDE_SHOTS) await page.screenshot({ path: `${process.env.GUIDE_SHOTS}/guide-2.png` })
  await guide.getByRole('button', { name: /下一步/ }).click()
  await expect(guide).toContainText('本地端申请 API Key')
  await expect(guide.locator('.guide-shot__frame img')).toHaveAttribute('src', /step-qwen-key\.webp$/)
  await guide.getByRole('button', { name: /下一步/ }).click()
  await expect(guide).toContainText('4/4')
  await expect(guide).toContainText('填入配置并验证')
  await expect(guide.locator('.guide-shot__frame img')).toHaveAttribute('src', /step-settings-api\.webp$/)
  if (process.env.GUIDE_SHOTS) await page.screenshot({ path: `${process.env.GUIDE_SHOTS}/guide-4.png` })
  await guide.getByRole('button', { name: '登录 / 注册并开始' }).click()
  await expect(page.getByRole('dialog', { name: '注册账号' })).toBeVisible()
  await page.getByRole('dialog', { name: '注册账号' }).getByRole('button', { name: '关闭' }).click()

  await page.reload()
  await expect(page.locator('.import-control__link')).toBeVisible()
  await expect(guide).toHaveCount(0) // seen once: not again
  await page.locator('.topbar .top-tools__docs').click()
  const docs = page.getByRole('dialog', { name: '使用与 API 文档' })
  await expect(docs).toContainText('证据标签怎么看')
  if (process.env.GUIDE_SHOTS) await page.screenshot({ path: `${process.env.GUIDE_SHOTS}/docs.png` })
  await docs.getByRole('button', { name: '看图文上手教程' }).click()
  await expect(guide).toBeVisible()
})

test('the web demo: a signed-in person links their own platform login by QR only', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  await start(page, (mock) => {
    mock.publicDemo = true
    mock.member = { name: '评委1', questions: { used: 0, limit: 10 }, imports: { used: 0, limit: 3 } }
  })
  await page.locator('.member-chip').click()
  await page.getByRole('dialog', { name: '我的' }).getByRole('button', { name: /平台账号/ }).click()
  const drawer = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(drawer).toContainText('只用于你自己导入的视频')
  const bili = drawer.locator('.account-card', { hasText: 'B 站' })
  await expect(bili.getByRole('button', { name: '扫码绑定' })).toBeVisible()
  await expect(drawer.getByRole('button', { name: '手动粘贴 Cookie' })).toHaveCount(0)
})

test('the web demo: an owner sees the site\'s spend today against its cap; others are told 今日额度已满', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  await start(page, (mock) => {
    mock.publicDemo = true
    mock.member = { name: 'linyi', plan: 'owner', questions: { used: 3, limit: null }, imports: { used: 1, limit: null },
      spend: { day: '2026-10-23', limit: 10, yuan: 10.4, kinds: { llm: { yuan: 9.9, units: 1, calls: 40 }, asr: { yuan: 0.5, units: 1, calls: 3 } } } }
  })
  await page.locator('.member-chip').click()
  const mine = page.getByRole('dialog', { name: '我的' })
  await expect(mine).toContainText('网站今日花费')
  await expect(mine).toContainText('模型 ¥9.90 · 语音识别 ¥0.50')
  await expect(mine).toContainText('¥10.40 / ¥10')
  await expect(mine).toContainText('已到上限')
})

test('the web demo: one click to try it as a guest', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  await start(page, (mock) => { mock.publicDemo = true })
  await page.getByRole('button', { name: '登录' }).click()
  await page.getByRole('button', { name: /游客体验/ }).click()
  await expect(page.locator('.member-chip')).toContainText('游客1234')
})

test('theme: dark on a first visit, then light, then the system, and is remembered', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await start(page, (mock) => { mock.theme = null })
  const html = page.locator('html')
  const ground = page.locator('meta[name="theme-color"]')
  const rail = page.locator('.workspace-rail')
  const button = page.locator('.topbar .top-tools__theme')
  await expect(html).toHaveAttribute('data-theme', 'dark') // whatever the system prefers
  await expect(button).toHaveAttribute('aria-label', '主题：深色')
  await expect(ground).toHaveAttribute('content', '#0F1211')
  await expect(rail).toHaveCSS('background-color', 'rgb(15, 18, 17)')
  await expect(button).toHaveCSS('color', 'rgb(174, 181, 176)')
  await button.click()
  await expect(html).toHaveAttribute('data-theme', 'light')
  await expect(button).toHaveAttribute('aria-label', '主题：浅色')
  await expect(ground).toHaveAttribute('content', '#F5F3EF')
  await expect(rail).toHaveCSS('background-color', 'rgb(245, 243, 239)')
  await page.mouse.move(0, 0)
  await button.evaluate((el) => el.blur())
  await expect(button).toHaveCSS('color', 'rgb(82, 79, 72)')
  await expect(page.locator('body')).toHaveCSS('color', 'rgb(15, 19, 17)')
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.reload()
  await expect(html).toHaveAttribute('data-theme', 'light') // the stored choice wins over the system
  await expect(ground).toHaveAttribute('content', '#F5F3EF')
  await button.click()
  await expect(button).toHaveAttribute('aria-label', '主题：跟随系统')
  await expect(html).toHaveAttribute('data-theme', 'dark')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(html).toHaveAttribute('data-theme', 'light')
})

test('replayed and closer-look frames: on the timeline in their colours, enlargeable', async ({ page }) => {
  await start(page, (m) => m.runs.push(replayAnswer()))
  await enterChat(page)
  await ask(page, '慢放 01:00 到 01:01')
  const answer = lastAnswer(page)
  await expect(answer.locator('.msg-footer')).toBeVisible()
  await page.getByRole('button', { name: '展开时间轴' }).click()

  // the timeline gains the 4 + 2 frames, each kind with its legend and band
  await expect(page.locator('.tl-sheet.is-extra[data-kind="replay"]')).toHaveCount(4)
  await expect(page.locator('.tl-sheet.is-extra[data-kind="view"]')).toHaveCount(2)
  // closer-look frames have a white outline, so they stand apart from the sampled ones
  const looks = await page.locator('.tl-sheet.is-extra[data-kind="view"] .tl-card__face--front').first().evaluate((face) => {
    const probe = document.createElement('i')
    probe.style.color = 'var(--text-primary)'
    face.appendChild(probe)
    const white = getComputedStyle(probe).color
    probe.remove()
    const plain = document.querySelector('.tl-sheet:not(.is-extra) .tl-card__face--front')
    return { white, outline: { color: getComputedStyle(face).outlineColor, width: getComputedStyle(face).outlineWidth }, plain: getComputedStyle(plain).outlineWidth }
  })
  expect(looks.outline).toEqual({ color: looks.white, width: '2px' })
  expect(looks.plain).not.toBe('2px')
  // with reduced motion they appear still, and hovering one starts nothing either
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const look = page.locator('.tl-sheet.is-extra[data-kind="view"]').first()
  await look.hover({ force: true })
  await expect(look.locator('.tl-card__face--front')).toHaveCSS('animation-name', 'none')
  await page.mouse.move(0, 0)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect(look.locator('.tl-card__face--front')).toHaveCSS('animation-name', 'tl-look-in, tl-look-glow') // they pop in otherwise
  await expect(page.locator('.timeline__legend[data-kind="replay"], .timeline__legend[data-kind="view"]')).toHaveText(['慢放 4 帧清除', '补看 2 帧清除'])
  await expect(page.locator('.tl-band')).toHaveCount(2)
  await expect(page.locator('.timeline__head')).toContainText('8 帧') // the keyframe count is unchanged

  // a timeline frame opens enlarged; arrows step through its group, Esc closes
  await page.locator('.tl-sheet.is-extra[data-kind="replay"]').nth(1).dispatchEvent('click')
  const box = page.locator('.lightbox')
  await expect(box).toContainText('01:00.33')
  await expect(box).toContainText('2 / 4')
  await page.keyboard.press('ArrowRight')
  await expect(box).toContainText('3 / 4')
  await page.keyboard.press('Escape')
  await expect(box).toHaveCount(0)

  // the step shows its range as mm:ss, and the player's thumbnails enlarge too
  await answer.locator('.step-group .thought-line__head').click()
  const row = answer.locator('.step__row', { hasText: '慢放复看' })
  await expect(row).toContainText('01:00–01:01')
  await row.click()
  await answer.locator('.viz-replay__strip button').nth(2).click()
  await expect(box).toContainText('3 / 4')
  await expect(box).toContainText('慢放')
  await box.locator('button[aria-label="关闭"]').click()
  await expect(box).toHaveCount(0)
})

test('active viewing preserves observations, fallback frames and fractional citations on reopening', async ({ page }) => {
  const first = '[画面 00:06.25]'
  const second = '[画面 00:06.75]'
  const finding = '先读到菜单项。'
  const final = `两处画面相互印证${first}${second}。`
  const crop = '/api/link-jobs/job1/crops/00000675-0123456789.jpg'
  const mock = await start(page, (api) => api.runs.push([
    { type: 'assistant.observation.delta', id: 'obs1', title: '观看发现', delta: finding },
    { type: 'assistant.observation.completed', id: 'obs1', status: 'done' },
    { type: 'tool_call.started', call_id: 'rewind', tool_name: 'player.rewind_slowmo' },
    { type: 'tool_call.output', call_id: 'rewind', exit_code: 0, data: {
      start: 6, end: 7, times: ['00:06'], secs: [6.25], frames: ['/api/link-jobs/job1/extra/00000625.jpg'],
    } },
    { type: 'tool_call.completed', call_id: 'rewind', result_count: 1 },
    { type: 'tool_call.started', call_id: 'crop', tool_name: 'player.crop_zoom' },
    { type: 'tool_call.output', call_id: 'crop', exit_code: 0, data: { timestamp: 6.75, frames: [crop] } },
    { type: 'tool_call.completed', call_id: 'crop', result_count: 1 },
    { type: 'assistant.message.delta', delta: final },
    { type: 'evidence.checked', items: [first, second].map((marker) => ({ marker, kind: 'frame', ok: true })),
      summary: { counts: { frame: 2 }, failed: 0, total: 2 } },
    { type: 'run.completed', elapsed_ms: 2000 },
  ]))
  await enterChat(page)
  await ask(page, '核对 6 秒处的菜单')
  await expect(lastAnswer(page).locator('.msg-footer')).toBeVisible()
  const observation = lastAnswer(page).getByRole('region', { name: '观看发现' })
  await expect(observation).toContainText(finding)
  await expect(lastAnswer(page).locator('.bubble--assistant > .streaming-text')).not.toContainText(finding)
  expect(mock.sessions[0].detail.messages.at(-1).content).toBe(final)

  await page.reload()
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item__open').click()
  await expect(observation).toContainText(finding)
  await lastAnswer(page).getByRole('button', { name: '显示时间标签' }).click()
  await expect(lastAnswer(page).getByRole('button', { name: '画面 00:06.75' })).toBeVisible()
  const openTimeline = page.getByRole('button', { name: '展开时间轴' })
  if (await openTimeline.isVisible()) await openTimeline.click()
  await expect(page.getByRole('button', { name: '回答提到的时间 00:06.25' })).toHaveCount(1)
  await expect(page.getByRole('button', { name: '回答提到的时间 00:06.75' })).toHaveCount(1)
  await expect(page.locator('.tl-sheet.is-extra[data-kind="view"]')).toHaveCount(2)

  await lastAnswer(page).locator('.step-group .thought-line__head').click()
  await lastAnswer(page).locator('.step__row', { hasText: '回溯补看' }).click()
  await expect(lastAnswer(page).getByRole('button', { name: '放大 00:06.25' })).toBeVisible()
  await lastAnswer(page).locator('.step__row', { hasText: '局部放大' }).click()
  await lastAnswer(page).getByRole('button', { name: '放大 00:06.75' }).click()
  const image = page.locator('.lightbox img').first()
  await expect(image).toHaveAttribute('src', crop)
  await expect.poll(() => image.evaluate((node) => node.naturalWidth)).toBeGreaterThan(0)
  if (process.env.VIDEO_READING_QA_DIR) await page.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/active-crop-zoom.png` })
})

test('swarm previews wrap multi-citation headings and seek three-digit minutes', async ({ page }) => {
  const source = video({ title: '长视频分片演示', duration: 527 * 60 + 13.8 })
  // Old previews flattened Markdown into one long heading. Keep these readable on replay.
  const parts = [
    ['1/4', '# 片头概述 [画面 02:03] 介绍人物与时代背景，**人物关系**随后展开 [原声 67:57] 讲述不同人物的经历。'],
    ['3/4', '- [原声 263:36] 分段介绍人物关系。\n- [画面 264:05] 需要结合完整上下文阅读。'],
    ['4/4', '## 最后一段 [画面 395:25] 画面下方显示旁白字幕 [原声 460:00] **人物关系与事件背景** [画面 520:00] 还有更多人物出场 [画面文字 527:08] 片尾字幕出现。'],
  ]
  await page.addInitScript(() => localStorage.setItem('zhenxun.cites.v1', '1'))
  const mock = await start(page, api => api.runs.push([
    ...parts.flatMap(([n, delta]) => [
      { type: 'assistant.observation.delta', id: n, title: `分片 ${n} 预览`, delta },
      { type: 'assistant.observation.completed', id: n, status: 'done', evidence: {
        items: delta.match(/\[.+?\]/g).map(marker => ({ marker, ok: true })),
      } },
    ]),
    { type: 'assistant.message.delta', delta: '以上为分段预览，片尾见 527:08。' },
    { type: 'run.completed', elapsed_ms: 2000 },
  ]))
  await page.route('**/api/link-jobs', route => route.fulfill({ json: mock.snapshot('job1', { v: source }) }))
  mock.jobEvents = mock.jobEvents.bind(mock, source)
  await enterChat(page)
  await ask(page, '按时间顺序分段观看视频')
  const answer = lastAnswer(page)
  await expect(answer.locator('.msg-footer')).toBeVisible()
  const cards = answer.locator('.answer-observation')
  await expect(cards).toHaveCount(3)
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 960 })
    if (width === 390) {
      await expect(page.locator('.chat-shell')).not.toHaveAttribute('data-desktop')
      await page.keyboard.press('Escape')
      await expect(page.locator('.bench__backdrop')).toHaveCount(0)
    }
    await expect(cards.last()).toContainText('片尾字幕出现')
    if (process.env.VIDEO_READING_QA_DIR) {
      await answer.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/swarm-${width}.png`, animations: 'disabled' })
    }
    const overflow = await cards.evaluateAll(nodes => nodes.map(card => card.scrollWidth - card.clientWidth))
    expect.soft(Math.max(...overflow)).toBeLessThanOrEqual(1)
    const lines = await cards.locator('strong').evaluateAll(nodes => nodes.map(node => {
      const range = document.createRange()
      range.selectNodeContents(node)
      return range.getClientRects().length
    }))
    if (process.env.VIDEO_READING_QA_DIR) console.log('Shard preview layout', width, { overflow, lines })
    expect(lines).toHaveLength(2)
    expect.soft(Math.max(...lines)).toBeLessThanOrEqual(2)
  }
  await page.setViewportSize({ width: 1440, height: 960 })
  await expect(page.locator('.chat-shell')).toHaveAttribute('data-desktop')
  await cards.last().getByRole('button', { name: '画面文字 527:08' }).click()
  await expect(page.locator('.tl-sheet.is-seeking')).toHaveAttribute('data-i', '7')
  await expect(answer.getByRole('button', { name: '527:08', exact: true })).toBeVisible()
})

test('completed sequential findings show and restore their own frames without empty or duplicate previews', async ({ page }) => {
  const first = { src: '/api/link-jobs/job1/extra/00000625.jpg', time: 6.25 }
  const second = { src: '/api/link-jobs/job1/crops/00000675-0123456789.jpg', time: 6.75 }
  const complete = { type: 'assistant.observation.completed', id: 'shown', status: 'done', frames: [
    first, first, { src: '/api/link-jobs/job1/extra/../bad.jpg', time: 8 }, second,
    { src: '/api/link-jobs/job1/frames/2.jpg', time: 12 },
  ] }
  await start(page, (api) => api.runs.push([
    { type: 'assistant.observation.delta', id: 'shown', title: '顺序观看发现', delta: '对照了两处画面。' },
    complete, complete,
    { type: 'assistant.observation.delta', id: 'old', title: '没有配图的发现', delta: '这里只保留阶段结论。' },
    { type: 'assistant.observation.completed', id: 'old', status: 'done' },
    { type: 'assistant.message.delta', delta: '这是完整总结。' },
    { type: 'run.completed', elapsed_ms: 2000 },
  ]))
  await enterChat(page)
  await ask(page, '顺序观看这段视频')
  await expect(lastAnswer(page).locator('.msg-footer')).toBeVisible()
  const finding = page.getByRole('region', { name: '顺序观看发现', exact: true })
  const others = page.getByRole('region', { name: '没有配图的发现', exact: true })
  const figures = finding.getByRole('figure')
  const images = figures.locator('img[loading="lazy"]')
  const checkFinding = async () => {
    await expect(finding).toHaveCount(1)
    await expect(finding).toContainText('对照了两处画面。')
    await expect(figures).toHaveCount(2)
    await expect(figures.nth(0).locator('figcaption')).toHaveText('00:06.25')
    await expect(figures.nth(1).locator('figcaption')).toHaveText('00:06.75')
    await expect(images.nth(0)).toHaveAttribute('src', first.src)
    await expect(images.nth(1)).toHaveAttribute('src', second.src)
    const [left, right] = await images.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()))
    expect(left.top).toBe(right.top)
    expect(left.width).toBeCloseTo(right.width, 0)
    expect(right.left).toBeGreaterThan(left.right)
    await expect(others.locator('.viz-view')).toHaveCount(0)
    await expect(lastAnswer(page).locator('.bubble--assistant > .streaming-text')).toHaveText('这是完整总结。')
  }
  await checkFinding()
  await expect(page.locator('.tl-sheet.is-extra')).toHaveCount(0)
  await finding.getByRole('button', { name: '放大 00:06.25' }).click()
  const lightbox = page.getByRole('dialog', { name: '放大查看 00:06.25' })
  await expect(lightbox.locator('img')).toHaveAttribute('src', first.src)
  await expect.poll(() => lightbox.locator('img').evaluate((node) => node.naturalWidth)).toBeGreaterThan(0)
  await lightbox.getByRole('button', { name: '下一帧' }).click()
  const secondLightbox = page.getByRole('dialog', { name: '放大查看 00:06.75' })
  await expect(secondLightbox.locator('img')).toHaveAttribute('src', second.src)
  if (process.env.VIDEO_READING_QA_DIR) {
    await page.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/observation-frame-lightbox.png` })
  }
  await secondLightbox.getByRole('button', { name: '在时间轴上定位' }).click()
  await expect(secondLightbox).toHaveCount(0)

  await page.reload()
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item__open').click()
  await checkFinding()
  if (process.env.VIDEO_READING_QA_DIR) {
    await finding.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/restored-observation-frames.png` })
  }
})

test('timeline marks shot changes and the times answers cite', async ({ page }) => {
  await start(page)
  await enterChat(page)
  await expect(page.locator('.tl-cut')).toHaveCount(2)
  await expect(page.locator('.timeline__legend[data-kind="cut"]')).toHaveText('镜头切换 2')
  await ask(page, '柚子能和药一起吃吗')
  await expect(lastAnswer(page).locator('.msg-footer')).toBeVisible()
  await expect(page.locator('.tl-cite')).toHaveCount(1) // the answer points at [00:30]
  await expect(page.locator('.tl-cite')).toHaveAttribute('title', '回答提到 00:30')
})

// Drag across the track between two fractions of its width; returns the menu.
async function frame(page, from, to) {
  const opener = page.getByRole('button', { name: '展开时间轴' })
  if (await opener.isVisible()) await opener.click()
  const box = await page.locator('.timeline__track').boundingBox()
  const y = box.y + box.height * 0.6
  await page.mouse.move(box.x + box.width * from, y)
  await page.mouse.down()
  for (let k = 1; k <= 6; k++) await page.mouse.move(box.x + box.width * (from + ((to - from) * k) / 6), y)
  await page.mouse.up()
  return page.locator('.tl-range__menu')
}

test('frame a stretch on the timeline: replay it now, or ask about it', async ({ page }) => {
  const mock = await start(page)
  await enterChat(page)
  await expect(page.locator('.tl-sheet.is-selected')).toHaveCount(0)

  // 8 keyframes over 120 s: a drag across the middle sheets frames a few seconds, capped at 10
  let menu = await frame(page, 0.45, 0.55)
  await expect(menu).toBeVisible()
  const label = await page.locator('.tl-range__label').innerText()
  const [a, b] = label.match(/\d\d:\d\d\.\d/g).map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)))
  expect(b - a).toBeGreaterThan(0.4)
  expect(b - a).toBeLessThanOrEqual(10)
  await expect(page.locator('.tl-sheet.is-selected')).toHaveCount(0) // a drag doesn't pick frames

  await menu.getByRole('menuitem', { name: '直接慢放' }).click()
  const card = page.locator('.msg--manual')
  await expect(card.locator('.manual-replay__tag')).toHaveText('手动慢放')
  await expect(card.locator('.viz-replay__strip button')).toHaveCount(4)
  // framed by hand to be played: it plays at once (the button offers 暂停), frame after frame
  await expect(card.locator('.viz-replay__controls .btn--ghost')).toHaveText('暂停')
  await expect(card.locator('.viz-replay__stamp')).not.toContainText(' 1/4', { timeout: 5000 })
  await expect(page.locator('.tl-sheet.is-extra[data-kind="replay"]')).toHaveCount(4)
  expect(mock.requests.filter((r) => r.path.endsWith('/replay')).map((r) => r.body)).toEqual([{ start: a, end: b }])
  expect(mock.explicitRunsSent()).toEqual([]) // no model involved

  // Esc closes the menu without doing anything
  menu = await frame(page, 0.2, 0.3)
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)

  menu = await frame(page, 0.2, 0.3)
  await menu.getByRole('menuitem', { name: '带着这段提问' }).click()
  await expect(page.locator('.clip-chip')).toContainText('慢放')
  await page.locator('.composer__input').press('Enter') // no question typed: the stretch alone is enough
  await expect.poll(() => mock.explicitRunsSent().map((r) => r.question)).toEqual([expect.stringMatching(/^慢放 \d\d:\d\d(\.\d)? 到 \d\d:\d\d(\.\d)?：这段发生了什么？$/)])
  await expect(page.locator('.clip-chip')).toHaveCount(0)
})

test('a framed stretch can be cut out as a GIF, and points to 求原图 for whole videos', async ({ page }) => {
  await start(page)
  await enterChat(page)
  const asked = []
  await page.route('**/clip?**', (route) => {
    asked.push(new URL(route.request().url()).searchParams)
    return route.fulfill({ status: 200, contentType: 'image/gif', body: Buffer.from('GIF89a'),
      headers: { 'content-disposition': "attachment; filename*=utf-8''%E5%B8%A7%E5%AF%BB_%E6%B5%8B%E8%AF%95_0054-0058.gif" } })
  })
  const menu = await frame(page, 0.45, 0.55)
  await expect(menu.getByRole('menuitem', { name: '截成 MP4' })).toHaveAttribute('title', /有音轨时保留声音/)
  await expect(menu.getByRole('menuitem', { name: /求原图/ })).toHaveAttribute('href', /ynvan\.com/)
  const download = page.waitForEvent('download')
  await menu.getByRole('menuitem', { name: '截成 GIF' }).click()
  expect((await download).suggestedFilename()).toBe('帧寻_测试_0054-0058.gif')
  await expect(page.locator('.clip-toast')).toContainText('已保存 帧寻_测试_0054-0058.gif')
  expect(asked[0].get('format')).toBe('gif')
  expect(Number(asked[0].get('end'))).toBeGreaterThan(Number(asked[0].get('start')))
})

test('"我要片段的 GIF" opens the clip studio, not the model: pick, tune, make, keep', async ({ page }) => {
  const mock = await start(page)
  await enterChat(page)
  const asked = []
  await page.route('**/clip?**', (route) => {
    asked.push(Object.fromEntries(new URL(route.request().url()).searchParams))
    return route.fulfill({ status: 200, contentType: 'image/gif', body: Buffer.from('GIF89a'),
      headers: { 'content-disposition': "attachment; filename*=utf-8''%E5%B8%A7%E5%AF%BB_t_0054-0058.gif", 'x-clip-fps': '9', 'x-clip-width': '384',
        'x-clip-note': encodeURIComponent('为了压到 1 MB 以内，降到了 9 fps、384 px') } })
  })
  await page.locator('.composer__input').fill('把 00:54 到 00:58 做成表情包 GIF')
  await page.locator('.composer__input').press('Enter')
  const card = page.locator('.clip-studio')
  await expect(card).toBeVisible()
  await expect(card.locator('.clip-studio__readout')).toContainText('起点 00:54.0')
  await expect(card.locator('.clip-studio__readout')).toContainText('终点 00:58.0')
  await expect(card.getByRole('tab', { name: 'GIF 动图' })).toHaveAttribute('aria-selected', 'true')
  expect(mock.explicitRunsSent()).toEqual([]) // no model involved

  // 画面范围: 1:1 makes a centred square of the picture; a corner drag shrinks it, keeping the shape
  await card.getByRole('radio', { name: '1:1' }).click()
  const box = card.locator('.clip-studio__crop')
  await expect(box).toBeVisible()
  const before = await box.boundingBox()
  expect(Math.abs(before.width - before.height)).toBeLessThan(3)
  const corner = await card.locator('.clip-studio__crop-handle--se').boundingBox()
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2)
  await page.mouse.down()
  await page.mouse.move(corner.x - 40, corner.y - 10, { steps: 5 })
  await page.mouse.up()
  const after = await box.boundingBox()
  expect(after.width).toBeLessThan(before.width - 20)
  expect(Math.abs(after.width - after.height)).toBeLessThan(3)
  await page.screenshot({ path: 'test-results/clip-crop.png' })
  await card.getByRole('radio', { name: '整个画面' }).click()
  await expect(box).toHaveCount(0)
  await card.getByRole('radio', { name: '16:9' }).click()

  await card.locator('.clip-studio__slider input').first().fill('20') // 帧率
  await card.getByRole('button', { name: '生成 GIF' }).click()
  await expect(card.locator('.clip-studio__result img')).toBeVisible()
  await expect(card.locator('.clip-studio__result')).toContainText('9 fps · 384 px')
  await expect(card.locator('.clip-studio__result')).toContainText('降到了 9 fps')
  expect(asked[0]).toMatchObject({ start: '54.00', end: '58.00', format: 'gif', fps: '20', width: '480', dither: 'bayer', max_mb: '1' })
  expect(asked[0].crop.split(',').map(Number)).toHaveLength(4) // the 16:9 frame went with it
  const download = page.waitForEvent('download')
  await card.getByRole('button', { name: '下载' }).click()
  expect((await download).suggestedFilename()).toBe('帧寻_t_0054-0058.gif')
  await expect(card.getByRole('link', { name: /求原图/ })).toHaveAttribute('href', /ynvan\.com/)
  await page.screenshot({ path: 'test-results/clip-studio.png', fullPage: false })

  // The source can be silent. Format selection alone cannot promise sound.
  await page.locator('.composer__input').fill('/GIF')
  await expect(page.locator('.slash-menu__item', { hasText: '/GIF' })).toBeVisible()
  await page.locator('.composer__input').fill('截一段 00:10-00:20 的视频片段 mp4')
  await page.locator('.composer__input').press('Enter')
  const mp4 = page.locator('.clip-studio').last()
  await expect(mp4.getByRole('tab', { name: 'MP4 片段', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(mp4).toContainText('有音轨时保留声音')
  await expect(mp4).not.toContainText('带声音')
  await expect(mp4.locator('.clip-studio__foot')).toContainText('预计 10.0 秒')
  await mp4.locator('input[type="range"]').last().fill('2')
  await expect(mp4.locator('.clip-studio__foot')).toContainText('预计 5.0 秒')
  expect(asked).toHaveLength(1)
  expect(mock.explicitRunsSent()).toEqual([])
})

test('centisecond clip bounds match the readout, keyboard controls and download request', async ({ page }) => {
  const mock = await start(page)
  await enterChat(page)
  const sent = []
  await page.route('**/clip?**', route => {
    sent.push(Object.fromEntries(new URL(route.request().url()).searchParams))
    return route.fulfill({ status: 404, json: { detail: '本例只检查选区' } })
  })
  await ask(page, '把 00:02.11 到 00:06 导出成 MP4')
  const studio = page.locator('.clip-studio').last()
  const readout = studio.locator('.clip-studio__readout')
  const startHandle = studio.getByRole('slider', { name: '起点' })
  const endHandle = studio.getByRole('slider', { name: '终点' })
  await expect(readout).toContainText('起点 00:02.11')
  await expect(startHandle).toHaveAttribute('aria-valuetext', '00:02.11')
  await endHandle.press('PageDown')
  await expect(readout).toContainText('选了 2.89 秒')
  await startHandle.press('ArrowRight')
  await expect(startHandle).toHaveAttribute('aria-valuetext', '00:02.21')
  await startHandle.press('ArrowLeft')
  await expect(studio.locator('.clip-studio__foot')).toContainText('预计 2.89 秒')
  expect(sent).toHaveLength(0)
  await studio.getByRole('button', { name: '生成 MP4' }).click()
  await expect.poll(() => sent).toMatchObject([{ start: '2.11', end: '5.00', format: 'mp4' }])
  const receipt = page.locator('.execution-record').last()
  await receipt.locator('summary').click()
  await expect(receipt).toContainText('生成 MP4 · 失败 · 00:02.11–00:05.0')
  await endHandle.press('Home')
  await expect(readout).toContainText('选了 0.3 秒')
  await expect(studio.locator('.clip-studio__make')).toBeEnabled()
  expect(mock.explicitRunsSent()).toEqual([])
})

test('editing a selection retires a late clip response and requires another confirmation', async ({ page }) => {
  await start(page)
  await enterChat(page)
  const sent = []
  let release
  const wait = new Promise(resolve => { release = resolve })
  await page.route('**/clip?**', async route => {
    sent.push(new URL(route.request().url()).searchParams.get('end'))
    if (sent.length === 1) await wait
    await route.fulfill({ status: 200, contentType: 'video/mp4', body: Buffer.from('clip') })
  })
  await ask(page, '把 00:02.11 到 00:06 导出成 MP4')
  const studio = page.locator('.clip-studio').last()
  const make = studio.locator('.clip-studio__make')
  await make.click()
  await expect.poll(() => sent).toEqual(['6.00'])
  await studio.getByRole('slider', { name: '终点' }).press('PageDown')
  release()
  await expect(studio.locator('.clip-studio__readout')).toContainText('终点 00:05.0')
  await expect(page.locator('.execution-record').last()).toContainText('生成 MP4 · 已停止 · 00:02.11–00:06.0')
  await expect(studio.getByRole('button', { name: '下载' })).toHaveCount(0)
  expect(sent).toEqual(['6.00'])
  await make.click()
  await expect(studio.getByRole('button', { name: '下载' })).toBeVisible()
  expect(sent).toEqual(['6.00', '5.00'])
})

test('a question about cutting or GIFs in the video is answered, not taken for a clip request', async ({ page }) => {
  const mock = await start(page)
  await enterChat(page)
  await page.locator('.composer__input').fill('剪映里怎么导出这一段片段？')
  await page.locator('.composer__input').press('Enter')
  await expect.poll(() => mock.explicitRunsSent().map((r) => r.question)).toEqual(['剪映里怎么导出这一段片段？'])
  await expect(page.locator('.clip-studio')).toHaveCount(0)
})

test('a hand-framed replay comes back with its session', async ({ page }) => {
  const data = { start: 60, end: 61, fps: 3, times: [60, 60.33, 60.67], frames: ['00', '01', '02'].map((n) => `/api/link-jobs/s1/replay/0006000-0006100-030/${n}.jpg`) }
  await start(page, (m) => m.addSession('s1', {
    title: '有手动慢放的会话',
    messages: [{ role: 'assistant', content: '', status: 'done', manual: 'replay', events: [
      { type: 'tool_call.started', call_id: 'manual1', tool_name: 'frames.replay', t: 0 },
      { type: 'tool_call.output', call_id: 'manual1', stdout: '复看', exit_code: 0, data, t: 0.4 },
      { type: 'tool_call.completed', call_id: 'manual1', result_count: 3, t: 0.4 },
    ] }],
  }))
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item', { hasText: '有手动慢放的会话' }).locator('.session-item__open').click()
  await expect(page.locator('.msg--manual .manual-replay__head')).toContainText('01:00.0 – 01:01.0')
  await expect(page.locator('.msg--manual .viz-replay__strip button')).toHaveCount(3)
  await expect(page.locator('.msg--manual .viz-replay__controls .btn--ghost')).toHaveText('慢放') // an old replay waits to be played
  await page.getByRole('button', { name: '展开时间轴' }).click()
  await expect(page.locator('.tl-sheet.is-extra[data-kind="replay"]')).toHaveCount(3)
  await page.locator('.timeline__legend[data-kind="replay"] .timeline__legend-clear').click()
  await expect(page.locator('.tl-sheet.is-extra[data-kind="replay"]')).toHaveCount(0) // off the timeline
  await expect(page.locator('.msg--manual .viz-replay__strip button')).toHaveCount(3) // the replay itself stays in the chat
})

test('a new session opens a fresh composer inside the conversation workspace', async ({ page }) => {
  await start(page)
  await enterChat(page)
  await expect(page.locator('.wipe')).toBeHidden()
  await page.getByRole('button', { name: '新会话', exact: true }).click()
  await expect(page.locator('.wipe')).toBeHidden()
  await expect(page.getByRole('region', { name: '新会话素材' })).toBeVisible()
  await expect(page.locator('.import-control__link')).toBeVisible()
  await expect(page.locator('.import-control__link')).toHaveValue('')
  await expect(page.locator('.composer__input')).toBeHidden()
})

test('a replay framed on one video is not replayed again when the next one opens', async ({ page }) => {
  const mock = await start(page)
  await enterChat(page)
  const menu = await frame(page, 0.45, 0.55)
  await menu.getByRole('menuitem', { name: '直接慢放' }).click()
  await expect(page.locator('.msg--manual .viz-replay__strip button')).toHaveCount(4)
  // Return to the importer and open a different video/job, as the real API does for each import.
  await page.getByRole('button', { name: '新会话', exact: true }).click()
  mock.nextJob = { id: 'next1', title: '另一段测试视频' }
  await page.locator('.import-control__link').fill('https://www.bilibili.com/video/BV1TEST00002')
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await expect(page.locator('.composer__input')).toBeVisible()
  await page.waitForTimeout(800)
  await expect(page.locator('.msg--manual')).toHaveCount(0)
  expect(mock.requests.filter((r) => r.path.endsWith('/replay'))).toHaveLength(1)
})

test('a slow replay can be cancelled from its card', async ({ page }) => {
  await start(page, (m) => { m.replayDelay = 5000 })
  await enterChat(page)
  const menu = await frame(page, 0.45, 0.55)
  await menu.getByRole('menuitem', { name: '直接慢放' }).click()
  const card = page.locator('.msg--manual')
  await expect(card).toContainText('正在读取这一段')
  await card.getByRole('button', { name: '取消' }).click()
  await expect(card).toContainText('已取消慢放')
  await expect(card.getByRole('button', { name: '取消' })).toHaveCount(0)
})
