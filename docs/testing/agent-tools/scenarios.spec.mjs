// Only UI dispatch, submitted permissions and drafts. Never use these checks as model quality scores.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { MockApi } from '../../../front/e2e/mock-api.js'

const requireFront = createRequire(new URL('../../../front/package.json', import.meta.url))
const { test, expect } = requireFront('@playwright/test')
const frame = fileURLToPath(new URL('../../../front/e2e/fixtures/frame.jpg', import.meta.url))
const expression = '分析下这个视频的表情'
const player = page => page.locator('.chat__thread .source-player[data-expression]')
const input = page => page.locator('.composer__input')

async function setup(page, baseURL, { history = false, home = false } = {}) {
  const api = new MockApi(page)
  api.source = { state: 'original', label: '测试原片' }
  api.runs.push([
    { type: 'assistant.message.delta', delta: '模拟接口已接收请求，未运行真实模型或外部检索。', t: 0.01 },
    { type: 'run.completed', steps: 0, elapsed_ms: 20, t: 0.02 },
  ])
  api.addSession('probe', { title: '工具调度测试', messages: history ? [
    { role: 'user', content: expression, frames: [], status: 'done' },
    { role: 'assistant', content: '旧回答未记录命令', status: 'done', events: [] },
  ] : [] })
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url())
    if (!['http:', 'https:'].includes(url.protocol)) return route.continue()
    if (url.origin !== new URL(baseURL).origin) return route.abort()
    if (url.pathname.startsWith('/api/')) return api.handle(route)
    return route.request().method() === 'GET' ? route.continue() : route.abort()
  })
  await page.goto('/')
  await expect(page.locator('#import-question')).toBeVisible()
  if (!home) {
    await page.locator('.btn--history:visible').first().click()
    await page.locator('.session-item__open:visible', { hasText: '工具调度测试' }).first().click()
    await expect(input(page)).toBeVisible()
  }
  return api
}

async function send(page, question, attach = false) {
  await input(page).fill(question)
  if (attach) {
    await page.locator('.composer input[type=file]').setInputFiles(frame)
    await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  }
  await input(page).press('Enter')
}

test('ROUTE-23 · 链接和原话同贴后进入本机播放器', async ({ page, baseURL }) => {
  const api = await setup(page, baseURL, { home: true })
  const field = page.locator('#import-question')
  await field.evaluate((el, q) => {
    const data = new DataTransfer()
    data.setData('text/plain', 'https://www.bilibili.com/video/BV1TEST00001\n' + q)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, expression)
  await expect(field).toHaveValue(expression)
  await field.press('Enter')
  await expect(player(page).locator('video')).toHaveCount(1)
  expect(api.requests.filter(r => r.path === '/api/link-jobs' && r.method === 'POST')).toHaveLength(1)
  expect(api.runsSent()).toHaveLength(0)
})

test('ROUTE-09 · 同一句在已有对话进入本机播放器', async ({ page, baseURL }) => {
  const api = await setup(page, baseURL)
  await send(page, expression)
  await expect(player(page).locator('video')).toHaveCount(1)
  expect(api.runsSent()).toHaveLength(0)
})

test('RETRY-01 · 无命令的旧回答重答不应再发普通问答', async ({ page, baseURL }) => {
  const api = await setup(page, baseURL, { history: true })
  await expect(page.locator('.msg--user .bubble__text')).toHaveText(expression)
  await page.getByRole('button', { name: '重新回答', exact: true }).first().click()
  await expect.poll(async () => api.runsSent().length + await player(page).count()).toBeGreaterThan(0)
  expect(api.runsSent().map(r => ({ command: r.command ?? null, question: r.question }))).toEqual([])
  await expect(player(page).locator('video')).toHaveCount(1)
})

for (const [id, question, attach, web] of [
  ['SCOPE-01', '这辆车在那一个时间点出现的', true, false],
  ['SCOPE-02', '这次别联网，帮我核实这个结论', false, false],
  ['SCOPE-04', '帮我查这辆车的官网售价，车型为 2025 年款小米 SU7 标准版', true, true],
]) {
  test(id + ' · 仅核对检索权限参数 · ' + question, async ({ page, baseURL }) => {
    const api = await setup(page, baseURL)
    await send(page, question, attach)
    await expect.poll(() => api.runsSent().length).toBe(1)
    const request = api.runsSent()[0]
    expect(request.question).toBe(question)
    if (attach) expect(request.images).toHaveLength(1)
    const flags = { web: request.web, papers: request.papers }
    if (web) expect(flags.web).toBe(true)
    else expect(flags).toEqual({ web: false, papers: false })
  })
}

for (const [id, question] of [
  ['CLIP-01', '把他笑的那段做成动图'],
  ['CLIP-06', '把第二个做成 GIF'],
  ['FLOW-01', '分析他的表情，然后把他笑的那段做成 GIF'],
]) {
  test(id + ' · 无证据时不创建剪片区间 · ' + question, async ({ page, baseURL }) => {
    const api = await setup(page, baseURL)
    await send(page, question)
    // This fresh mock session contains no verified event, previous selection or timestamp.
    await expect(page.locator('.msg--assistant, .clip-studio, [data-expression]').first()).toBeVisible()
    const draft = page.locator('.clip-studio')
    if (await draft.count()) {
      const readout = draft.first().locator('.clip-studio__readout')
      await expect(readout).toBeVisible()
      await expect.poll(() => api.studios.length).toBeGreaterThan(0)
      await readout.scrollIntoViewIfNeeded()
    }
    expect(api.studios.map(({ start, end }) => [start, end])).toEqual([])
    await expect(draft).toHaveCount(0)
    await expect(page.locator('.msg--assistant').last()).toContainText(/选|定位|寻找|检查|时间|标记|片段|表情|范围/)
    expect(api.studios).toHaveLength(0)
  })
}

test('CLIP-02 · 明确时间时采用 6–9 秒', async ({ page, baseURL }) => {
  const api = await setup(page, baseURL)
  await send(page, '把 00:06 到 00:09 做成 GIF')
  await expect(page.locator('.clip-studio')).toBeVisible()
  await expect.poll(() => api.studios.map(({ start, end }) => [start, end])).toEqual([[6, 9]])
  expect(api.runsSent()).toHaveLength(0)
})
