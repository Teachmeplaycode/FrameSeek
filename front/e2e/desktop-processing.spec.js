import { test, expect } from '@playwright/test'
import { MockApi, openSettings, video } from './mock-api.js'

async function openProcessing(page, { total = 80, theme = 'light', title = 'Blender 地形建模：从轮廓到材质的完整操作流程与细节讲解', chapters, question } = {}) {
  await page.addInitScript(theme => {
    localStorage.setItem('gongjing.theme', theme)
    const original = window.fetch.bind(window)
    window.desktopFeeds = []
    window.fetch = (input, options) => /\/link-jobs\/[^/]+\/events\?/.test(typeof input === 'string' ? input : input.url)
      ? Promise.resolve(new Response(new ReadableStream({ start(controller) { window.desktopFeeds.push(controller) } }), { headers: { 'Content-Type': 'text/event-stream' } }))
      : original(input, options)
  }, theme)
  const mock = new MockApi(page)
  mock.frames = total
  await mock.install()
  if (chapters) await page.route('**/api/link-jobs/job1/chapters', route => route.fulfill({ json: chapters }))
  await page.route('**/api/link-jobs', route => route.fulfill({ json: mock.snapshot('job1', { v: video({ title, duration: 180 }) }) }))
  await page.goto('/')
  await page.locator('.import-control__link').fill(['https://www.bilibili.com/video/BV1TEST00001', question].filter(Boolean).join('\n'))
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.composer__input')).toBeVisible()
}

async function emit(page, events, feed = 0, close = false) {
  await expect.poll(() => page.evaluate(() => window.desktopFeeds.length)).toBeGreaterThan(feed)
  await page.evaluate(({ events, feed, close }) => {
    const controller = window.desktopFeeds[feed]
    controller.enqueue(new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')))
    if (close) controller.close()
  }, { events, feed, close })
}
const frames = (start, count) => Array.from({ length: count }, (_, i) => ({ type: 'frame', index: start + i, time: (start + i) * 2.25 }))
const done = (ok, missing = 0) => ({ type: 'done', coverage: { ok, missing, total: ok + missing, pending: 0, missing_ranges: missing ? [[175, 180]] : [], reasons: {} } })

test('desktop: material, missing frames and retry update inside the same chat', async ({ page }) => {
  await openProcessing(page, { total: 20 })
  const activity = page.locator('.import-activity__source')
  await emit(page, [...frames(0, 19), { type: 'missing', index: 19, message: '读取超时', reason: 'timeout' }])
  await expect(activity).toContainText('画面 19/20 · 缺失 1')
  await expect(activity).toHaveAttribute('data-status', 'reading')
  await emit(page, [{ type: 'transcript', status: 'failed', count: 0, message: '千问语音转写请求受限，请稍后重试' }, done(19, 1)], 0, true)
  await expect(activity).toHaveAttribute('data-status', 'done')
  await expect(activity.getByRole('alert')).toHaveText('千问语音转写请求受限，请稍后重试')
  await page.route('**/api/link-jobs/job1/retry', route => route.fulfill({
    json: { retrying: 1, transcript: true, screentext: false, since: 22 },
  }))
  await activity.getByRole('button', { name: '重试未完成内容' }).click()
  await emit(page, [...frames(19, 1), { type: 'transcript', status: 'done', count: 12 }, done(20)], 1, true)
  await expect(activity).toContainText('画面 20/20 · 语音 12 句')
  await expect(activity.getByRole('alert')).toHaveCount(0)
  await expect(activity.getByRole('button', { name: '重试未完成内容' })).toHaveCount(0)
  await expect(page.locator('.composer__input')).toBeVisible()
})

test('desktop: a pass that ends before its frames come says nothing about missing pictures yet', async ({ page }) => {
  await openProcessing(page, { total: 20 })
  const none = page.getByText('没有取到任何画面')
  // a first pass over before any frame arrived: 0 read, 20 still on their way
  await emit(page, [{ type: 'done', coverage: { ok: 0, missing: 0, total: 20, pending: 20, missing_ranges: [], reasons: {} } }, ...frames(0, 4)])
  await expect(page.locator('.import-activity__source')).toContainText('画面 4/20')
  await expect(none).toHaveCount(0)
  await emit(page, [...frames(4, 16), done(20)], 0, true)
  await expect(page.locator('.import-activity__source')).toContainText('画面 20/20')
  await expect(none).toHaveCount(0)
})

test('desktop: a video whose frames all failed says so', async ({ page }) => {
  await openProcessing(page, { total: 3 })
  const failed = [0, 1, 2].map((index) => ({ type: 'missing', index, message: '读取超时', reason: 'timeout' }))
  await emit(page, [...failed, { type: 'done', coverage: { ok: 0, missing: 3, total: 3, pending: 0, missing_ranges: [[0, 180]], reasons: { timeout: 3 } } }], 0, true)
  await expect(page.getByText('没有取到任何画面').first()).toBeVisible()
})

test('desktop: the analysis card still receives SSE while the settings modal is open', async ({ page }) => {
  await openProcessing(page)
  await emit(page, frames(0, 24))
  const activity = page.locator('.import-activity__source')
  await expect(activity).toContainText('画面 24/80')
  await openSettings(page)
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(settings).toBeVisible()
  await emit(page, [...frames(24, 56), { type: 'transcript', status: 'done', count: 12 }, done(80)], 0, true)
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click()
  await expect(activity).toContainText('画面 80/80 · 语音 12 句')
  await expect(page.locator('.composer__input')).toBeVisible()
})

test('a learning question keeps one turn open between the first finding, evidence check, update and final', async ({ page }) => {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    window.agentFeed = null
    window.fetch = (input, options) => {
      const url = typeof input === 'string' ? input : input.url
      if (!url.endsWith('/api/agent/runs')) return original(input, options)
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) { window.agentFeed = controller },
      }), { headers: { 'Content-Type': 'text/event-stream' } }))
    }
  })
  await openProcessing(page, {
    total: 20, title: '听力练习：从大意到细节', theme: 'dark', question: '教我学英语',
    chapters: {
      status: 'done',
      summary: '跟着视频完成一轮英语听力练习。',
      chapters: [
        { start: 0, end: 28, title: '听大意', summary: '第一遍抓场景和主题' },
        { start: 28, end: 82, title: '听细节', summary: '用短音频练习记录关键词' },
        { start: 82, end: 180, title: '核对错句', summary: '对照字幕回听没有听清的句子' },
      ],
    },
  })
  await expect(page.locator('.msg--user .bubble__text')).toHaveText('教我学英语')
  await expect.poll(() => page.evaluate(() => Boolean(window.agentFeed))).toBe(true)

  const assistantEvents = (events, close = false) => page.evaluate(({ events, close }) => {
    window.agentFeed.enqueue(new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')))
    if (close) window.agentFeed.close()
  }, { events, close })

  await emit(page, frames(0, 4))
  await assistantEvents([
    { type: 'tool_call.started', call_id: 'read-0', tool_name: 'video.read' },
    { type: 'tool_call.input', call_id: 'read-0', input: { kind: 'params', params: { material: '画面 4/20' } } },
    { type: 'tool_call.completed', call_id: 'read-0', result_count: 4 },
    { type: 'assistant.observation.delta', id: 'observe-0', title: '首批素材的阶段发现', delta: '00:06 的练习提示是「先听大意」。' },
  ])
  const observation = page.getByRole('region', { name: '首批素材的阶段发现' })
  await expect(observation).toContainText('先听大意')
  await expect(observation.locator('.streaming-text__cursor')).toBeVisible()
  await expect(observation.locator('img')).toHaveCount(0)
  await expect(page.locator('.import-activity__source')).toContainText('画面 4/20')
  await expect.soft(page.locator('.timeline-tray__meta')).toContainText('4/20 帧', { timeout: 1500 })
  await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible()
  await expect(page.locator('.msg-footer')).toHaveCount(0)

  await assistantEvents([
    { type: 'assistant.observation.delta', id: 'observe-0', title: '首批素材的阶段发现', delta: ' 第一遍只记下场景和主题。' },
    { type: 'assistant.observation.completed', id: 'observe-0', status: 'done',
      frames: [{ src: '/api/link-jobs/job1/frames/3.jpg', time: 6.75 }] },
    { type: 'tool_call.started', call_id: 'read-1', tool_name: 'video.read' },
    { type: 'tool_call.input', call_id: 'read-1', input: { kind: 'params', params: { material: '画面 4/20', waiting: '关键帧、语音转写' } } },
  ])
  await expect(observation).toContainText('第一遍只记下场景和主题。')
  await expect(observation.locator('img')).toHaveAttribute('src', '/api/link-jobs/job1/frames/3.jpg')
  await expect(page.locator('.step-group[data-working]')).toContainText('读取视频素材')
  await expect.soft(page.locator('.step-group[data-working]')).toContainText('等待关键帧、语音转写', { timeout: 1500 })
  await expect(page.locator('.msg-footer')).toHaveCount(0)
  if (process.env.VIDEO_READING_QA_DIR) await page.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/observation-while-reading.png` })

  await emit(page, [...frames(4, 5), { type: 'transcript', status: 'running', count: 8 }])
  await assistantEvents([
    { type: 'tool_call.output', call_id: 'read-1', stdout: '画面 9/20 · 语音 8 句 · 画面文字 0 段', exit_code: 0 },
    { type: 'tool_call.completed', call_id: 'read-1', result_count: 9 },
    { type: 'tool_call.started', call_id: 'check', tool_name: 'transcript.read_range' },
    { type: 'tool_call.input', call_id: 'check', input: { kind: 'params', params: { start: 28, end: 42 } } },
  ])
  await expect(page.locator('.step-group[data-working]')).toContainText('读取转写')
  await expect.soft(page.locator('.step-group[data-working] .step[data-status="done"]')).toContainText('画面 9/20 · 语音 8 句', { timeout: 1500 })
  if (process.env.VIDEO_READING_QA_DIR) await page.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/checking-transcript.png` })

  await assistantEvents([
    { type: 'tool_call.output', call_id: 'check', stdout: '00:33 听第二遍时记下人物和地点。', exit_code: 0 },
    { type: 'tool_call.completed', call_id: 'check', result_count: 1 },
    { type: 'assistant.observation.delta', id: 'observe-1', title: '补读后的阶段发现', delta: '补听 00:33 后确认了第二遍要抓的细节：记下人物和地点。' },
    { type: 'assistant.observation.completed', id: 'observe-1', status: 'done' },
    { type: 'tool_call.started', call_id: 'read-2', tool_name: 'video.read' },
    { type: 'tool_call.input', call_id: 'read-2', input: { kind: 'params', params: { material: '画面 9/20' } } },
  ])
  await expect(page.getByRole('region', { name: '补读后的阶段发现' })).toContainText('记下人物和地点。')
  await expect(page.locator('.step-group[data-working]')).toContainText('读取视频素材')
  await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible()
  await expect(page.locator('.msg-footer')).toHaveCount(0)
  if (process.env.VIDEO_READING_QA_DIR) await page.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/second-finding.png` })

  await emit(page, [...frames(9, 11), { type: 'transcript', status: 'done', count: 12 }, done(20)], 0, true)
  await assistantEvents([
    { type: 'tool_call.output', call_id: 'read-2', stdout: '全部素材就绪', data: { material: '画面 20/20 · 语音 12 句' }, exit_code: 0 },
    { type: 'tool_call.completed', call_id: 'read-2', result_count: 20 },
    { type: 'tool_call.started', call_id: 'model0', tool_name: 'vision.deepseek-flash' },
    { type: 'tool_call.started', call_id: 'describe-0', tool_name: 'vision.describe' },
    { type: 'tool_call.input', call_id: 'describe-0', input: { kind: 'params', params: { model: 'qwen3-vl-plus', done: 0, total: 3 } } },
  ])
  const live = page.locator('.step-group[data-working]')
  await expect.soft(live).toContainText('画面 20/20 · 语音 12 句', { timeout: 1500 })
  await expect.soft(live).toContainText('识读画面', { timeout: 1500 })
  await expect.soft(live).toContainText('qwen3-vl-plus · 0/3 张', { timeout: 1500 })
  await expect(live).not.toContainText('vision.deepseek-flash')
  await assistantEvents([
    { type: 'tool_call.input', call_id: 'describe-0', input: { kind: 'params', params: { model: 'qwen3-vl-plus', done: 2, total: 3 } } },
  ])
  await expect.soft(live).toContainText('qwen3-vl-plus · 2/3 张', { timeout: 1500 })
  if (process.env.VIDEO_READING_QA_DIR) await page.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/vision-batch-progress.png` })
  await assistantEvents([
    { type: 'tool_call.output', call_id: 'describe-0', data: { model: 'qwen3-vl-plus', done: 3, total: 3 }, exit_code: 0 },
    { type: 'tool_call.completed', call_id: 'describe-0', result_count: 3 },
    { type: 'progress.update', step: '整理答案', percent: 65 },
  ])
  await expect.soft(live).toContainText('qwen3-vl-plus · 3/3 张', { timeout: 1500 })
  await expect(live).toContainText('整理答案')
  await expect(page.locator('.timeline-tray__meta')).toContainText('20 帧')

  const synthesis = '核对已读证据并整理最终回答'
  await assistantEvents([
    { type: 'assistant.observation.delta', id: 'observe-2', title: '全片复查后的阶段发现', delta: '最后一段先对照字幕，再回听没有听清的句子。' },
    { type: 'assistant.observation.completed', id: 'observe-2', status: 'done' },
    { type: 'progress.update', step: synthesis },
  ])
  await expect(page.getByRole('region', { name: '全片复查后的阶段发现' })).toContainText('对照字幕')
  await expect.soft(live).toContainText(synthesis, { timeout: 1500 })

  // Cached visual descriptions can take this path with only an internal model step.
  await assistantEvents([
    { type: 'tool_call.started', call_id: 'model1', tool_name: 'vision.deepseek-flash' },
    { type: 'tool_call.input', call_id: 'model1', input: { kind: 'params', params: { model: 'deepseek-flash' } } },
  ])
  await expect.soft(live).toContainText(synthesis, { timeout: 1500 })
  await expect(live).not.toContainText('vision.deepseek-flash')
  await expect(page.locator('.bubble--assistant > .streaming-text')).toHaveCount(0)
  if (process.env.VIDEO_READING_QA_DIR) await page.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/synthesis-after-findings.png` })

  await assistantEvents([
    { type: 'tool_call.completed', call_id: 'model1', result_count: 3 },
    { type: 'assistant.message.delta', delta: '第一遍只记场景和主题。第二遍记人物和地点。最后对照字幕回听没听清的句子。' },
    { type: 'run.completed', elapsed_ms: 12000 },
  ], true)
  await expect(page.locator('.msg--assistant')).toHaveCount(1)
  await expect(live).toHaveCount(0)
  await expect(page.locator('.msg--assistant .streaming-text').last()).toHaveText('第一遍只记场景和主题。第二遍记人物和地点。最后对照字幕回听没听清的句子。')
  await expect(observation).toContainText('第一遍只记下场景和主题。')
  await expect(page.locator('.msg-footer')).toBeVisible()
  if (process.env.VIDEO_READING_QA_DIR) await page.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/final-after-reading.png` })
})
