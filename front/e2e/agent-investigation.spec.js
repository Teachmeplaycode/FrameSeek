import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

const request = '帮我找出我的黑色背包最后一次出现的位置，看看之后发生了什么，整理一份带时间线的报告，并把最关键的片段剪出来。'
const input = page => page.locator('.composer__input')
const panel = page => page.getByRole('region', { name: '视频检索计划' })
const stream = events => ({ contentType: 'text/event-stream', body: events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') })
const sample = [
  { type: 'investigation.plan', steps: ['strategy', 'scan', 'report', 'clip'], current: 'strategy', order: 'last', start: 0, end: 120 },
  { type: 'investigation.plan', steps: ['strategy', 'scan', 'review', 'context', 'verify', 'report', 'clip'], current: 'review', reason: 'gap', order: 'last', target: '黑色背包', start: 0, end: 120 },
  { type: 'tool_call.started', tool_name: 'investigation.review', call_id: 'more' },
  { type: 'tool_call.output', call_id: 'more', exit_code: 0, data: { start: 0, end: 120, sampled: [6, 16, 22] } },
  { type: 'tool_call.completed', call_id: 'more', result_count: 1 },
  { type: 'investigation.result', anchor: 16, order: 'last', range: [14, 19], format: 'mp4', start: 0, end: 120,
    checked: [6, 16, 22], gaps: [[22, 120]], warnings: [], candidates: [{ time: 16, range: [14, 19] }],
    timeline: [{ time: 16, frame: 1, note: '黑色背包在长椅上', kind: 'match' },
      { time: 17, frame: 2, kind: 'context', note: '长椅上未见背包' }] },
  { type: 'assistant.message.delta', delta: '采样中最晚的候选在 00:16.00。' },
  { type: 'run.completed', elapsed_ms: 2000, steps: 1 },
]
async function open(page, messages = [], otherChat = false) {
  const api = new MockApi(page)
  api.source = { state: 'original', label: '原片', revision: 'fixture', screenshot_review: true, screenshot_window: true }
  api.addSession('primary', { title: '已导入的片段', messages })
  if (otherChat) api.addSession('second', { title: '另一段素材' })
  await api.install()
  await page.goto('/')
  await page.locator('.btn--history:visible').first().click()
  await page.locator('.session-item__open:visible', { hasText: '已导入的片段' }).first().click()
  await expect(input(page)).toBeVisible()
  return api
}

test('one goal shows the revised search plan, evidence and a non-exporting preview in the same turn', async ({ page }) => {
  const api = await open(page)
  const requests = []
  await page.route('**/api/agent/runs', route => {
    requests.push(route.request().postDataJSON())
    return route.fulfill(stream(sample))
  })
  await input(page).fill(request)
  await expect(page.locator('.composer__match')).toContainText('自主规划', { timeout: 2000 })
  await input(page).press('Enter')
  await expect(panel(page)).toContainText('最晚候选')
  await expect(panel(page).getByRole('button', { name: /回看.*00:16/ })).toBeVisible()
  await expect(panel(page)).toContainText('黑色背包在长椅上')
  await expect(panel(page)).toContainText('补查')
  await expect(page.locator('.clip-studio')).toBeVisible()
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ video_id: 'primary', question: request, web: false, papers: false,
    investigation: { order: 'last', context: 'after', clip: 'mp4' } })
  expect(requests[0].command).toBeUndefined()
  expect(api.studios).toHaveLength(0)
  await input(page).fill('前后再多留一秒')
  await input(page).press('Enter')
  await expect.poll(() => api.studios.length).toBe(1)
  expect(api.studios[0]).toMatchObject({ start: 13, end: 20, format: 'mp4' })
  expect(requests).toHaveLength(1)
})

const ask = async (page, text) => {
  await input(page).fill(text)
  await input(page).press('Enter')
}
const result = sample.find(e => e.type === 'investigation.result')

test('a dismissed match, an explicit command and an invalid range cannot run a plan', async ({ page }) => {
  const api = await open(page)
  await input(page).fill(request)
  await page.getByRole('button', { name: '取消自动匹配' }).click()
  await input(page).press('Enter')
  await expect(page.locator('.msg-footer').first()).toBeVisible()
  expect(api.runsSent()[0]).toMatchObject({ skip_match: true, web: false, papers: false })
  expect(api.runsSent()[0].investigation).toBeUndefined()
  await ask(page, '00:20 到 00:10 ' + request)
  await expect(page.getByText(/时间范围不合适/).first()).toBeVisible()
  expect(api.runsSent()).toHaveLength(1)
  await ask(page, '/总结 ' + request)
  await expect.poll(() => api.runsSent().length).toBe(2)
  expect(api.runsSent()[1].command).toBe('总结')
  expect(api.runsSent()[1].investigation).toBeUndefined()
})

test('multiple new videos wait for an explicit choice and use only the selected source', async ({ page }) => {
  const api = new MockApi(page)
  api.batch = {}
  api.runs.push(sample)
  await api.install()
  await page.goto('/')
  const home = page.locator('#import-question')
  await home.fill('https://www.bilibili.com/video/BV1TEST00001\nhttps://www.bilibili.com/video/BV1TEST00002\n' + request)
  await expect(page.getByText(/自动匹配 · 自主规划/).first()).toBeVisible()
  await home.press('Enter')
  const picker = page.getByRole('group', { name: '选择任务视频' })
  await expect(picker).toContainText('自主规划')
  expect(api.runsSent()).toHaveLength(0)
  await picker.getByRole('button', { name: '教程2' }).click()
  await expect(panel(page)).toContainText('最晚候选')
  expect(api.runsSent()).toMatchObject([{ video_id: 'multi2', session_id: 'multi1', investigation: { order: 'last' } }])
  await expect(panel(page).locator('img').first()).toHaveAttribute('src', /multi2\/frames/)
})

test('restored plans do not submit again or generate on open, and retry retains scope', async ({ page }) => {
  const goal = { start: 10, end: 30, context: 'after', order: 'last', clip: 'mp4' }
  const api = await open(page, [
    { id: 1, role: 'user', content: request, investigation: goal, frames: [], status: 'done' },
    { id: 2, role: 'assistant', events: sample, content: '采样中最晚的候选在 00:16.00。', status: 'done' },
  ])
  await expect(panel(page)).toContainText('最晚候选')
  await expect(page.locator('.clip-studio')).toHaveCount(0)
  await panel(page).getByRole('button', { name: /打开剪辑预览/ }).click()
  await expect(page.locator('.clip-studio')).toBeVisible()
  await panel(page).getByRole('button', { name: '取消剪片' }).click()
  await expect(panel(page)).toContainText('已取消剪片')
  expect(api.runsSent()).toHaveLength(0)
  expect(api.studios).toHaveLength(0)
  api.runs.push(sample)
  await page.getByRole('button', { name: '重新回答', exact: true }).first().click()
  await expect(panel(page)).toHaveCount(2)
  expect(api.runsSent()).toMatchObject([{ video_id: 'primary', investigation: goal, web: false, papers: false }])
})

test('a failed or empty plan cannot turn late candidates into a clip or reuse a past range', async ({ page }) => {
  const api = await open(page)
  api.runs.push(sample, [sample[0], { type: 'run.error', code: 'stopped', message: '已停止' }, ...sample.slice(1)],
    [sample[0], { ...result, timeline: [], range: null, anchor: null, candidates: [], warnings: ['复核未发现目标'] }, sample.at(-1)])
  await ask(page, request)
  await expect(page.locator('.clip-studio')).toBeVisible()
  await ask(page, '找出白色雨伞最后一次出现，整理报告并剪出来')
  await expect(panel(page).last()).toContainText('已停止')
  await expect(panel(page).last().locator('.clip-studio')).toHaveCount(0)
  await ask(page, '找出绿色书本最后一次出现，整理报告并剪出来')
  await expect(panel(page).last()).toContainText('复核未发现目标')
  await ask(page, '前后再多留一秒')
  await expect(page.getByText(/要延长哪一段/)).toBeVisible()
  expect(api.runsSent()).toHaveLength(3)
  expect(api.studios).toHaveLength(0)
})

test('multiple candidate clips wait for selection on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const api = await open(page)
  api.runs.push([sample[0], { ...result, order: 'all', range: null, candidates: [
    { time: 16, range: [14, 19] }, { time: 26, range: [24, 29] }] }, ...sample.slice(-2)])
  await ask(page, '找出所有黑色背包出现的时间，整理时间线，剪出关键片段')
  await expect(panel(page)).toContainText('首个候选')
  await expect(page.locator('.clip-studio')).toHaveCount(0)
  await panel(page).getByRole('button', { name: /预览 00:26/ }).click()
  await expect(page.locator('.clip-studio__readout')).toContainText('00:24')
  expect(await panel(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await ask(page, '把这段做成 GIF')
  await expect.poll(() => api.studios.length).toBe(1)
  expect(api.studios[0]).toMatchObject({ start: 24, end: 29, format: 'gif' })
})

test('a short follow-up checks only the largest gap without exporting the last clip', async ({ page }) => {
  const api = await open(page)
  const goal = { order: 'last', context: 'after', clip: 'mp4' }
  api.runs.push(sample.map(e => e === result ? { ...e, goal, channel: 'visual', reference_id: 42 } : e), sample)
  await ask(page, request)
  await expect(panel(page)).toContainText('最晚候选')
  await page.getByRole('button', { name: '补查最大空白', exact: true }).click()
  await expect(input(page)).toHaveValue('补查最大空白')
  expect(api.runsSent()).toHaveLength(1)
  await expect(page.locator('.composer__match')).toContainText('自主规划')
  await input(page).press('Enter')
  await expect(panel(page)).toHaveCount(2)
  expect(api.runsSent()[1]).toMatchObject({ question: '补查最大空白',
    video_id: 'primary', web: false, papers: false, investigation: { order: 'last', start: 22, end: 120, context: 'after', prior: 42 } })
  expect(api.runsSent()[1].investigation.clip).toBeUndefined()
  expect(api.studios).toHaveLength(0)
})

test('a speech follow-up offers a literal lookup without advertising or invoking visual analysis', async ({ page }) => {
  const api = await open(page)
  const transcript = { ...result, order: 'first', goal: { order: 'first', context: 'none' }, channel: 'speech',
    reference_id: 43, format: null, timeline: [{ time: 16, note: '回家', kind: 'match' }] }
  api.runs.push(sample.map(e => e === result ? transcript : e), sample)
  await ask(page, '找出第一次说到“回家”的地方，整理时间线')
  await expect(panel(page)).toContainText('最早候选')
  await expect(page.getByRole('button', { name: '补查最大空白' })).toHaveCount(0)
  await page.getByRole('button', { name: '最后一次呢？', exact: true }).click()
  await expect(page.locator('.composer__decision')).toContainText('仅查已有文字')
  await input(page).press('Enter')
  await expect(panel(page)).toHaveCount(2)
  expect(api.runsSent()[1]).toMatchObject({ question: '最后一次呢？', investigation: { order: 'last', prior: 43 } })
  expect(api.studios).toHaveLength(0)
})

test('expanding a planned clip respects the original selection on repeated edits', async ({ page }) => {
  const api = await open(page)
  api.runs.push(sample.map(e => e === result ? { ...e, start: 13, end: 20 } : e))
  await ask(page, '00:13 到 00:20，' + request)
  await expect(panel(page)).toContainText('最晚候选')
  for (const i of [1, 2]) {
    await ask(page, '前后再多留两秒')
    await expect.poll(() => api.studios.length).toBe(i)
    expect(api.studios.at(-1)).toMatchObject({ start: 13, end: 20, format: 'mp4' })
  }
  expect(api.runsSent()).toHaveLength(1)
})

const supplemental = ['https://www.bilibili.com/video/BV1NEW000001', 'https://www.bilibili.com/video/BV1NEW000002']
const taskPicker = (page) => page.locator('.composer').getByRole('group', { name: '选择任务视频' })

test('a goal sent with a new link runs once on the new video in this conversation', async ({ page }) => {
  const api = await open(page)
  api.batch = {}
  api.runs.push(sample)
  await input(page).fill(supplemental[0] + '\n' + request)
  await expect(page.locator('.composer__match')).toContainText('自主规划')
  await input(page).press('Enter')
  await expect.poll(() => api.runsSent()).toMatchObject([{
    video_id: 'multi1', session_id: 'primary', question: request, web: false, papers: false,
    investigation: { order: 'last', context: 'after', clip: 'mp4' },
  }])
  await expect(panel(page).locator('img').first()).toHaveAttribute('src', /multi1\/frames/)
  await expect(page.locator('.source-picker__trigger')).toContainText('教程1')
  await expect(taskPicker(page)).toHaveCount(0)
  await expect(page.locator('.clip-studio')).toBeVisible()
  expect(api.sessions).toHaveLength(1)
  expect(api.studios).toHaveLength(0)
})

test('appended plans only offer this batch, keep a draft and wait for an explicit video choice', async ({ page }) => {
  const api = await open(page)
  api.batch = {}
  api.runs.push(sample)
  await ask(page, supplemental.join('\n') + '\n' + request)
  const choices = taskPicker(page)
  await expect(choices).toContainText('自主规划')
  await expect(choices).not.toContainText('已导入的片段')
  await expect(page.locator('.source-picker__trigger')).toContainText('已导入的片段')
  await input(page).fill('这是一条没发出去的草稿')
  expect(api.runsSent()).toHaveLength(0)
  await choices.getByRole('button', { name: '教程2' }).click()
  await expect(panel(page)).toContainText('最晚候选')
  await expect(input(page)).toHaveValue('这是一条没发出去的草稿')
  await expect(choices).toHaveCount(0)
  expect(api.runsSent()).toMatchObject([{ video_id: 'multi2', session_id: 'primary', investigation: { order: 'last' } }])
})

async function retryLinkedPlan(page) {
  const api = await open(page)
  api.batch = { fail: [1] }
  api.runs.push(sample)
  await ask(page, supplemental[0] + '\n' + request)
  await expect(taskPicker(page)).toContainText('自主规划')
  await page.locator('.source-picker__trigger').click()
  await page.getByRole('group', { name: '会话视频' }).getByRole('button', { name: '重试链接' }).click()
  const run = taskPicker(page).getByRole('button', { name: /切换并执行/ })
  await expect(run).toBeEnabled()
  await expect(page.locator('.source-picker__trigger')).toContainText('已导入的片段')
  expect(api.runsSent()).toHaveLength(0)
  return { api, run }
}

test('a failed linked plan survives retry without auto-switch and can be run explicitly', async ({ page }) => {
  const { api, run } = await retryLinkedPlan(page)
  await page.keyboard.press('Escape')
  const trigger = page.locator('.source-picker__trigger')
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(trigger).toBeFocused()
  await run.click()
  await expect(panel(page)).toContainText('最晚候选')
  expect(api.runsSent()).toMatchObject([{ video_id: 'multi2', session_id: 'primary', investigation: { order: 'last' } }])
  await expect(taskPicker(page)).toHaveCount(0)
})

test('closing the source menu on pointer down keeps the linked action under the pointer', async ({ page }) => {
  const { api, run } = await retryLinkedPlan(page)
  // Let the textarea lose focus with the menu still open. Pressing the action
  // dismisses the menu before the browser can finish the click.
  await expect(page.locator('.composer[data-focused]')).toHaveCount(0)
  const menu = page.getByRole('group', { name: '会话视频' })
  await expect(menu).toBeVisible()
  const box = await run.boundingBox()
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await page.mouse.move(point.x, point.y)
  await page.mouse.down()
  try {
    await expect(menu).toHaveCount(0)
    expect(await run.evaluate((button, { x, y }) => button.contains(document.elementFromPoint(x, y)), point)).toBe(true)
    expect(api.runsSent()).toHaveLength(0)
  } finally {
    await page.mouse.up()
  }
  await expect(panel(page)).toContainText('最晚候选')
  expect(api.runsSent()).toMatchObject([{ video_id: 'multi2', session_id: 'primary', investigation: { order: 'last' } }])
  await expect(taskPicker(page)).toHaveCount(0)
})

async function pauseRequest(page, pattern) {
  let release, start
  const started = new Promise(resolve => { start = resolve })
  const gate = new Promise(resolve => { release = resolve })
  await page.route(pattern, async route => {
    start()
    await gate
    await route.fallback()
  })
  return { started, release }
}

test('new input during plan resolution keeps one explicit action, cancel keeps the draft and the video', async ({ page }) => {
  const api = await open(page)
  api.batch = {}
  const link = await pauseRequest(page, '**/api/link-jobs')
  try {
    await ask(page, supplemental[0] + '\n' + request)
    await link.started
    await input(page).fill('继续看原片')
    link.release()
    await expect(taskPicker(page).getByRole('button', { name: '切换并执行' })).toBeEnabled()
    await expect(page.locator('.source-picker__status')).not.toContainText('新视频已就绪')
    await expect(taskPicker(page)).toContainText('找出我的黑色背包')
    await taskPicker(page).getByRole('button', { name: '取消任务' }).click()
    await expect(taskPicker(page)).toHaveCount(0)
    await expect(input(page)).toHaveValue('继续看原片')
    await expect(page.locator('.source-picker__trigger')).toContainText('已导入的片段')
    await page.locator('.source-picker__trigger').click()
    await page.getByRole('group', { name: '会话视频' }).getByRole('button', { name: /教程1/ }).click()
    await expect(page.locator('.source-picker__trigger')).toContainText('教程1')
    expect(api.runsSent()).toHaveLength(0)
  } finally { link.release() }
})

test('leaving the conversation while a linked plan resolves keeps it in the original chat only', async ({ page }) => {
  const api = await open(page, [], true)
  api.batch = {}
  api.runs.push(sample)
  const link = await pauseRequest(page, '**/api/link-jobs')
  const switchConversation = async name => {
    const more = page.getByRole('button', { name: '更多操作', exact: true })
    if (await more.isVisible()) {
      await more.click()
      await page.getByRole('menuitem', { name: '历史会话' }).click()
      await page.locator('.history .session-item__open:visible', { hasText: name }).click()
    } else {
      const sidebar = page.getByRole('complementary', { name: '会话侧栏' })
      await sidebar.getByRole('button', { name, exact: true }).click({ timeout: 3000 })
    }
  }
  try {
    await ask(page, supplemental[0] + '\n' + request)
    await link.started
    await switchConversation('另一段素材')
    await expect(page.locator('.topbar__title:visible').first()).toHaveText('另一段素材')
    link.release()
    await expect.poll(() => api.sourceJobs.size).toBe(1)
    await expect(taskPicker(page)).toHaveCount(0)
    await expect(page.locator('.topbar__title:visible').first()).toHaveText('另一段素材')
    await switchConversation('已导入的片段')
    await expect(page.locator('.source-picker__trigger')).toContainText('已导入的片段')
    const run = taskPicker(page).getByRole('button', { name: '切换并执行' })
    await expect(run).toBeEnabled()
    expect(api.runsSent()).toHaveLength(0)
    await run.click()
    await expect(panel(page)).toContainText('最晚候选')
    expect(api.runsSent()).toMatchObject([{ video_id: 'multi1', session_id: 'primary', question: request }])
  } finally { link.release() }
})

test('a cancelled plan cannot run after an in-flight manual source switch finishes', async ({ page }) => {
  const api = await open(page)
  api.batch = {}
  await ask(page, supplemental.join('\n') + '\n' + request)
  const session = await pauseRequest(page, '**/api/sessions/primary')
  try {
    await taskPicker(page).getByRole('button', { name: '教程2' }).click()
    await session.started
    const cancel = taskPicker(page).getByRole('button', { name: '取消任务' })
    await expect(cancel).toBeEnabled({ timeout: 2000 })
    await cancel.click()
    session.release()
    await expect(page.locator('.source-picker__trigger')).toContainText('教程2')
    await expect(taskPicker(page)).toHaveCount(0)
    await ask(page, '看看这里写了什么？')
    await expect.poll(() => api.runsSent()).toMatchObject([{ video_id: 'multi2', question: '看看这里写了什么？' }])
  } finally { session.release() }
})

test('a screenshot on the current video cannot silently send the new link to the old source', async ({ page }) => {
  const api = await open(page)
  api.batch = {}
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'shot.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') })
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  api.runs.push(sample)
  await ask(page, supplemental[0] + '\n' + request)
  await expect(panel(page)).toContainText('最晚候选')
  expect(api.sourceJobs.size).toBe(1)
  expect(api.runsSent()).toMatchObject([{ video_id: 'multi1', session_id: 'primary', question: request,
    images: ['a00000000001'], review: { after: 0 }, investigation: { order: 'last', clip: 'mp4' },
    web: false, papers: false }])
  expect(api.attached).toBe(1)
  await expect(taskPicker(page)).toHaveCount(0)
})

for (const [action, command] of [['/出题 3道', '出题'], ['/细看 00:01', '细看'], ['慢放开头五秒', '慢放']]) {
  test('a link and a single-video task run on the new video only · ' + command, async ({ page }) => {
    const api = await open(page)
    api.batch = {}
    await ask(page, supplemental[0] + '\n' + action)
    await expect.poll(() => api.runsSent()).toMatchObject([{ command, session_id: 'primary', video_id: 'multi1' }])
    await expect(taskPicker(page)).toHaveCount(0)
    expect(api.sessions).toHaveLength(1)
  })
}

test('a link with an expression action opens its media locally, without asking an agent', async ({ page }) => {
  const api = await open(page)
  api.batch = {}
  await ask(page, supplemental[0] + '\n/表情分析')
  await expect(page.locator('.source-player[data-expression] video')).toHaveAttribute('src', /multi1\/media$/)
  await expect(taskPicker(page)).toHaveCount(0)
  expect(api.runsSent()).toHaveLength(0)
})

test('a link with a GIF action generates against its own source only', async ({ page }) => {
  const api = await open(page)
  api.batch = {}
  await ask(page, supplemental[0] + '\n/GIF 00:02 到 00:04')
  await expect.poll(() => api.studios).toMatchObject([{ job: 'multi1', start: 2, end: 4, format: 'gif' }])
  await expect(taskPicker(page)).toHaveCount(0)
  expect(api.runsSent()).toHaveLength(0)
})

test('the source list fits a short viewport above a retained five-video task', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const api = await open(page)
  api.batch = {}
  const links = Array.from({ length: 5 }, (_, i) => supplemental[0].slice(0, -1) + (i + 1))
  await ask(page, links.join('\n') + '\n' + request)
  await expect(taskPicker(page)).toContainText('教程5')
  await page.locator('.source-picker__trigger').click()
  const menu = page.getByRole('group', { name: '会话视频' })
  await expect(menu).toBeInViewport({ ratio: .98, timeout: 2000 })
  await menu.getByRole('button', { name: /教程5/ }).click()
  await expect(page.locator('.source-picker__trigger')).toContainText('教程5')
  await expect(taskPicker(page)).toBeVisible()
  expect(api.runsSent()).toHaveLength(0)
})

test('reload restores only this batch and its screenshot, without submitting it until explicitly chosen', async ({ page }) => {
  const api = await open(page)
  api.batch = {}
  api.runs.push(sample)
  await page.locator('.composer input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  await ask(page, supplemental.join('\n') + '\n' + request)
  const choices = taskPicker(page)
  await expect(choices.getByRole('button', { name: '教程2' })).toBeEnabled()
  await page.reload()
  await expect(choices).toContainText('自主规划')
  await expect(choices).not.toContainText('已导入的片段')
  await expect(choices.getByRole('button', { name: '教程1' })).toBeEnabled()
  expect(api.runsSent()).toHaveLength(0)
  expect(api.batchUrls).toHaveLength(2)
  await choices.getByRole('button', { name: '教程2' }).click()
  await expect(panel(page)).toContainText('最晚候选')
  expect(api.attached).toBe(1)
  expect(api.runsSent()).toMatchObject([{ video_id: 'multi2', session_id: 'primary', images: ['a00000000001'],
    review: { after: 0 }, investigation: { order: 'last' }, web: false, papers: false }])
  await expect(choices).toHaveCount(0)
  await page.reload()
  await expect(page.locator('#import-question')).toBeVisible()
  await expect(choices).toHaveCount(0)
  expect(api.runsSent()).toHaveLength(1)
})

test('reload after cancelling a pending plan cannot resurrect or submit it', async ({ page }) => {
  const api = await open(page)
  api.batch = {}
  await ask(page, supplemental.join('\n') + '\n' + request)
  await expect(taskPicker(page).getByRole('button', { name: '教程2' })).toBeEnabled()
  await taskPicker(page).getByRole('button', { name: '取消任务' }).click()
  await expect(taskPicker(page)).toHaveCount(0)
  await page.reload()
  await expect(page.locator('#import-question')).toBeVisible()
  await page.locator('.btn--history:visible').first().click()
  await page.locator('.session-item__open:visible', { hasText: '已导入的片段' }).first().click()
  await expect(input(page)).toBeVisible()
  await expect(taskPicker(page)).toHaveCount(0)
  expect(api.runsSent()).toHaveLength(0)
})

test('reload before choosing the first task video keeps the original choices without an overview', async ({ page }) => {
  const api = new MockApi(page)
  api.batch = {}
  api.runs.push(sample)
  await api.install()
  await page.goto('/')
  const home = page.locator('#import-question')
  await home.fill(supplemental.join('\n') + '\n' + request)
  await home.press('Enter')
  const picker = page.getByRole('group', { name: '选择任务视频' })
  await expect(picker.getByRole('button', { name: '教程2' })).toBeEnabled()
  await page.reload()
  await expect(picker).toContainText('自主规划')
  expect(api.runsSent()).toHaveLength(0)
  await picker.getByRole('button', { name: '教程2' }).click()
  await expect(panel(page)).toContainText('最晚候选')
  expect(api.runsSent()).toMatchObject([{ video_id: 'multi2', session_id: 'multi1', question: request }])
  await expect(picker).toHaveCount(0)
})

test('a selected frame stays on the old video while a new link and plan wait for confirmation', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const api = await open(page)
  api.batch = {}
  api.runs.push(sample)
  await page.locator('.composer').getByRole('button', { name: /选帧/ }).click()
  const picker = page.locator('.bench .picker--embedded')
  await picker.locator('.picker__tile').nth(2).click()
  await picker.getByRole('button', { name: '完成' }).click()
  await expect(page.locator('.composer')).toContainText('F003')
  await ask(page, supplemental[0] + '\n' + request)
  const run = taskPicker(page).getByRole('button', { name: '切换并执行' })
  await expect(run).toBeEnabled()
  await expect(page.locator('.source-picker__trigger')).toContainText('已导入的片段')
  await expect(page.locator('.composer')).toContainText('F003')
  expect(api.runsSent()).toHaveLength(0)
  await run.click()
  await expect(panel(page)).toContainText('最晚候选')
  expect(api.runsSent()).toMatchObject([{ video_id: 'multi1', session_id: 'primary', question: request,
    scope: { type: 'all' }, investigation: { order: 'last' } }])
  await expect(page.locator('.composer')).not.toContainText('F003')
})
