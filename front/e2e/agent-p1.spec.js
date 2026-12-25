import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

const input = page => page.locator('.composer__input')
const player = page => page.locator('.chat__thread .source-player[data-expression]')
const send = async (page, question) => {
  await input(page).fill(question)
  await input(page).press('Enter')
}

async function open(page, messages = [], capabilities = {}) {
  const api = new MockApi(page)
  api.source = { state: 'original', label: '原片', ...capabilities }
  api.addSession('primary', { title: '已导入的片段', messages })
  await api.install()
  await page.goto('/')
  await page.locator('.btn--history:visible').first().click()
  await page.locator('.session-item__open:visible', { hasText: '已导入的片段' }).first().click()
  await expect(input(page)).toBeVisible()
  return api
}

// Deterministic worker boundary for timing, not an accuracy test. Playback,
// sampling, seeking and the UI use the normal browser video and application.
async function smiles(page) {
  await page.addInitScript(() => {
    const Native = window.Worker
    window.workerStarts = 0
    window.Worker = class {
      constructor(url, options) {
        if (options?.name !== 'frameseek-expression') return new Native(url, options)
        window.workerStarts++
      }
      postMessage(data) {
        const response = data.base ? { ready: true } : { result: { label: 'happy' } }
        setTimeout(() => this.onmessage?.({ data: response }), 5)
      }
      terminate() { this.onmessage = null }
    }
  })
}

test('FLOW-02 · second observed smile, GIF, then extend the same range without a new analysis', async ({ page }) => {
  await smiles(page)
  const api = await open(page)
  await send(page, '他什么时候笑了')
  const cues = player(page).getByRole('button', { name: /回看 .*微笑/ })
  await expect(cues).toHaveCount(1)
  await player(page).locator('video').evaluate(v => { v.currentTime = 8 })
  await expect(cues).toHaveCount(2)
  await player(page).locator('video').evaluate(v => v.pause())
  await send(page, '第二次呢')
  await expect(page.getByRole('button', { name: /回看第 2 段/ }).last()).toBeVisible({ timeout: 2200 })
  await expect(page.locator('.msg--assistant').last()).toContainText('已复用标记')
  await send(page, '把第二次做成动图')
  await expect.poll(() => api.studios.length).toBe(1)
  const { start, end } = api.studios[0]
  expect(start).toBeGreaterThanOrEqual(7.9)
  expect(end).toBeGreaterThan(start)
  await send(page, '前后再多留一秒')
  await expect.poll(() => api.studios.length).toBe(2)
  expect(api.studios[1].start).toBeCloseTo(start - 1)
  expect(api.studios[1].end).toBeCloseTo(end + 1)
  expect(await page.evaluate(() => window.workerStarts)).toBe(1)
  expect(api.runsSent()).toHaveLength(0)
  expect(api.requests.filter(r => r.path.endsWith('/clip'))).toHaveLength(0)
})

test('FLOW-01/05 · finish localization before preview, retry just the failed generation and cancel', async ({ page }) => {
  await smiles(page)
  const api = await open(page)
  const phrase = '分析他的表情，然后把他笑的那段做成 GIF'
  await send(page, phrase)
  const video = player(page).locator('video')
  await expect(video).toBeVisible()
  await expect(page.locator('.clip-studio')).toHaveCount(0)
  await video.evaluate(async v => {
    if (!v.duration) await new Promise(resolve => v.addEventListener('loadedmetadata', resolve, { once: true }))
    v.currentTime = v.duration - 1.8
    await v.play()
  })
  await expect(page.locator('.clip-studio')).toBeVisible({ timeout: 5000 })
  await expect.poll(() => api.studios).toHaveLength(1)
  expect(api.studios[0].start).toBeGreaterThan(35)
  const exports = []
  await page.route('**/api/link-jobs/primary/clip**', route => {
    exports.push(route.request().url())
    return route.fulfill({ status: 503, json: { message: '暂时失败' } })
  })
  const generate = page.locator('.clip-studio__make')
  await generate.click()
  await expect(page.locator('.clip-studio__error')).toBeVisible()
  await expect(generate).toContainText('重试生成')
  await generate.click()
  await expect.poll(() => exports.length).toBe(2)
  expect(exports[0]).toBe(exports[1])
  await page.getByText('取消剪片', { exact: true }).click()
  await expect(page.locator('.clip-studio')).toHaveCount(0)
  expect(api.studios).toHaveLength(1)
  expect(await page.evaluate(() => window.workerStarts)).toBe(1)
  expect(api.runsSent()).toHaveLength(0)
})

test('FLOW-01 · a different expression never satisfies a requested smile', async ({ page }) => {
  await smiles(page)
  const api = await open(page)
  await send(page, '分析他的表情，然后把他惊讶的那段做成 GIF')
  await expect(player(page).getByRole('button', { name: /回看 .*微笑/ })).toBeVisible()
  await expect(player(page).getByRole('button', { name: /剪取/ })).toHaveCount(0)
  await player(page).locator('video').evaluate(async v => { v.currentTime = v.duration - .6; await v.play() })
  await expect(page.locator('.execution-record').last().locator('summary')).toContainText('无匹配', { timeout: 3000 })
  await expect(page.locator('.clip-studio')).toHaveCount(0)
  expect(api.studios).toHaveLength(0)
})

test('FLOW-03 · switching sources never carries the previous selection to the new one', async ({ page }) => {
  await smiles(page)
  const api = await open(page)
  api.batch = {}
  await send(page, 'https://www.bilibili.com/video/BV1TEST00001')
  const row = title => page.locator('.import-activity__source', { hasText: title })
  await expect(row('教程1')).toContainText('解析完成')
  const videoPicker = page.locator('.source-picker__trigger')
  await expect(videoPicker).toContainText('教程1')
  await videoPicker.click()
  await page.getByRole('group', { name: '会话视频' }).getByRole('button', { name: /已导入的片段/ }).click()
  await expect(videoPicker).toContainText('已导入的片段')
  await send(page, '他什么时候笑了')
  const cues = player(page).getByRole('button', { name: /回看 .*微笑/ })
  await expect(cues).toHaveCount(1)
  await player(page).locator('video').evaluate(v => { v.currentTime = 10 })
  await expect(cues).toHaveCount(2)
  await row('教程1').getByRole('button', { name: '打开来源' }).click()
  await expect(player(page)).toHaveCount(0)
  await send(page, '把第二个做成 GIF')
  await expect(page.getByRole('region', { name: '确认剪片范围' })).toContainText('没有对应')
  expect(api.studios).toHaveLength(0)
  await row('已导入的片段').getByRole('button', { name: '打开来源' }).click()
  await expect(page.locator('.topbar__title:visible').first()).toHaveText('已导入的片段')
  await send(page, '选第一段')
  await send(page, '把这段做成动图')
  await expect.poll(() => api.studios.length).toBe(1)
  expect(api.studios[0].job).toBe('primary')
  expect(api.studios[0].end).toBeLessThan(5)
  await send(page, '前后各加1秒')
  await expect.poll(() => api.studios.length).toBe(2)
  expect(api.studios[1].start).toBe(0)
  expect(api.studios[1].end).toBeCloseTo(api.studios[0].end + 1)
  await send(page, '把他生气的那段做成动图')
  await expect(page.getByRole('region', { name: '确认剪片范围' }).last()).toContainText('还没有对应的表情')
  expect(api.studios).toHaveLength(2)
})

async function findVehicle(page, options = {}) {
  const calls = []
  const api = await open(page, [], { screenshot_review: true })
  await page.route('**/api/agent/runs', async route => {
    const req = route.request().postDataJSON()
    calls.push(req)
    const start = req.review?.after || 0
    const matches = options.empty || start > 0 ? [] : [
      { frame: 0, time: 5, score: .81, bbox: [.1, .2, .5, .7] },
      { frame: 1, time: 16, score: .64, bbox: [.2, .2, .55, .7] },
    ]
    const data = { matches, start, end: 120, discrete: true, checked: [5, 16, 65].filter(t => t >= start), gaps: [[65, 120]] }
    const events = [
      { type: 'tool_call.started', call_id: 'look', tool_name: 'screenshot.locate' },
      { type: 'tool_call.output', call_id: 'look', exit_code: 0, data },
      { type: 'tool_call.completed', call_id: 'look', result_count: matches.length },
      { type: 'assistant.message.delta', delta: matches.length ? '仅凭外观无法确认是同一物件。' : '已检查的画面里没有明显匹配。' },
      { type: 'run.completed', model_free: true, elapsed_ms: 700 },
    ]
    await route.fulfill({ contentType: 'text/event-stream', body: events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') })
  })
  await input(page).fill('这辆车在那一个时间点出现的')
  await page.locator('.composer input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  await expect(page.locator('.composer__match')).toContainText('截图定位', { timeout: 2200 })
  await input(page).press('Enter')
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]).toMatchObject({ review: {}, web: false, papers: false, video_id: 'primary' })
  return { api, calls }
}

test('FLOW-04 / FIND-02 · selected car is replayed locally and the follow-up looks only later', async ({ page }) => {
  const { api, calls } = await findVehicle(page)
  const result = page.getByRole('region', { name: '截图定位结果' }).first()
  await expect(result).toContainText('相似')
  await expect(result).toContainText('3 帧')
  await expect(result.locator('.object-outline').first()).toBeVisible()
  await result.getByRole('button', { name: /回看.*00:16/ }).click()
  await expect(page.locator('.source-player video')).toBeVisible()
  await page.getByRole('button', { name: '关闭原片' }).click()
  await send(page, '刚才那个再放慢点')
  await expect(page.locator('.manual-replay')).toContainText('00:15')
  expect(calls).toHaveLength(1)
  expect(api.requests.filter(r => r.path.endsWith('/replay'))).toHaveLength(1)
  await expect(page.locator('.composer__send')).toBeVisible()
  await send(page, '同款车后来还出现过吗')
  await expect.poll(() => calls.length).toBe(2)
  expect(calls[1].images).toEqual(calls[0].images)
  expect(calls[1].review.after).toBeGreaterThan(16)
  expect(calls[1].web || calls[1].papers).toBe(false)
  await expect(page.getByRole('region', { name: '截图定位结果' }).last()).toContainText('未发现')
})

test('FIND-03/04 · empty result keeps coverage and allows a new region without another upload', async ({ page }) => {
  const { api, calls } = await findVehicle(page, { empty: true })
  const result = page.getByRole('region', { name: '截图定位结果' }).first()
  await expect(result).toContainText('最大间隔')
  await result.getByRole('button', { name: '框选目标重查' }).click()
  const image = result.getByRole('button', { name: /框选物品/ })
  await image.press('Enter')
  await image.press('ArrowLeft')
  await result.getByRole('button', { name: '按选框复查' }).click()
  await expect.poll(() => calls.length).toBe(2)
  expect(calls[1].review.region).toEqual([.39, .4, .59, .6])
  expect(calls[1].images).toEqual(calls[0].images)
  expect(api.attached).toBe(1)
})

test('FIND-04 · undo a mistaken candidate before a follow-up, preserving evidence', async ({ page }) => {
  const { calls } = await findVehicle(page)
  const result = page.getByRole('region', { name: '截图定位结果' })
  await result.getByRole('button', { name: /回看候选/ }).first().click()
  await page.getByRole('button', { name: '关闭原片' }).click()
  await result.getByRole('button', { name: '撤销选择' }).click({ timeout: 1500 })
  await send(page, '同款车后来还出现过吗')
  await expect(page.locator('.msg--assistant').last()).toContainText('请先点选')
  await expect(result.getByRole('button', { name: /回看候选/ })).toHaveCount(2)
  expect(calls).toHaveLength(1)
})

test('FIND-04 · an older server gives a compatibility hint without an unsupported request', async ({ page }) => {
  const api = await open(page)
  await input(page).fill('这辆车什么时候出现')
  await page.locator('.composer input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  await expect(page.locator('.composer')).toContainText('当前版本不支持截图补查', { timeout: 1500 })
  await input(page).press('Enter')
  await expect.poll(() => api.runsSent().length).toBe(1)
  expect(api.runsSent()[0].review).toBeUndefined()
  expect(api.runsSent()[0]).toMatchObject({ web: false, papers: false })
})

test('FIND-04 · visual model switched off still allows local review, never ordinary image QA', async ({ page }) => {
  await page.route('**/api/health', route => route.fulfill({ json: { ok: true, vision: false, platforms: ['local'], ffmpeg: true } }))
  const api = await open(page, [], { screenshot_review: true })
  await expect(page.locator('.chat__vision-note')).toContainText('仍可附一张截图', { timeout: 2000 })
  await page.locator('.composer input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  await send(page, '图片里有什么？')
  await expect(page.locator('.chat__vision-note[role=alert]')).toContainText('需要启用视觉模型')
  expect(api.runsSent()).toHaveLength(0)
  await input(page).fill('')
  await page.locator('.composer__send').click()
  await expect.poll(() => api.runsSent().length).toBe(1)
  expect(api.runsSent()[0]).toMatchObject({ review: {}, web: false, papers: false })
})

test('TRACE-04/05 · one observable step on replay, no raw parameters on screen or in exported execution records', async ({ page }) => {
  const command = { type: 'tool_call.started', tool_name: 'screenshot.locate', call_id: 't1', t: .2 }
  const secret = 'FIXTURE_PRIVATE_PARAMETER'
  const messages = [
    { role: 'user', content: '原来的问题' },
    { role: 'assistant', content: '只有原来的回答', events: [], status: 'done' },
    { role: 'user', content: '候选在哪一段' },
    { role: 'assistant', content: '在 [00:05]，请回看', status: 'done', events: [
      command, command,
      { type: 'tool_call.input', call_id: 't1', input: { params: { prompt: secret, reason: secret, start: 2, end: 8 } } },
      { type: 'tool_call.output', call_id: 't1', stdout: secret, stderr: secret, data: { matches: [{ frame: 0, time: 5 }], attachment: secret }, t: .8 },
      { type: 'tool_call.completed', call_id: 't1', result_count: 1, t: .9 },
      { type: 'run.completed', elapsed_ms: 950, summary: secret, t: .95 },
    ] },
  ]
  await open(page, messages)
  const old = page.locator('.msg--assistant').first()
  await expect(old).toContainText('只有原来的回答')
  await expect(old.locator('.execution-record, .step-group')).toHaveCount(0)
  const answer = page.locator('.msg--assistant').last()
  await expect(answer.locator('.step')).toHaveCount(1, { timeout: 2000 })
  const toggle = answer.locator('.step-group .thought-line__head')
  await toggle.click()
  await answer.locator('.step__row').click()
  await expect(answer).not.toContainText(secret)
  const download = page.waitForEvent('download')
  await answer.getByRole('button', { name: '导出执行记录' }).click()
  const file = await (await download).path()
  const raw = await (await import('node:fs/promises')).readFile(file, 'utf8')
  expect(raw).not.toMatch(/FIXTURE_PRIVATE|attachment|params|prompt|t1|primary|\/api\//)
  const trace = JSON.parse(raw)
  expect(trace.actions).toHaveLength(1)
  expect(trace.actions[0]).toMatchObject({ start: 2, end: 8, state: '完成' })
  await toggle.click()
  await expect(answer.getByRole('button', { name: /回看候选/ })).toBeVisible()
})

test('TRACE-01 · only sampled expression frames count and a stopped player freezes the record', async ({ page }) => {
  await smiles(page)
  await open(page)
  await send(page, '分析他的表情')
  await expect(player(page).getByRole('button', { name: /回看 .*微笑/ })).toBeVisible()
  await player(page).getByRole('button', { name: '结束表情分析' }).click()
  const record = page.locator('.execution-record').last()
  await expect(record).toContainText('已停止', { timeout: 2000 })
  await record.locator('summary').click()
  await expect(record).toContainText(/已取样 [1-9]\d* 帧/)
  await expect(record).toContainText('首个标记')
  await expect(record).toContainText('未调用问答模型')
  await expect(record.getByRole('button', { name: /回看/ }).first()).toBeVisible()
})

test('COST-03 · retry transient rate limits at most twice on one ID and let Stop interrupt backoff', async ({ page }) => {
  await open(page)
  const starts = []
  await page.route('**/api/agent/runs*', route => {
    starts.push(route.request().postDataJSON().request_id)
    return route.fulfill({ status: 429, headers: { 'Retry-After': '1' }, json: {} })
  })
  await page.route('**/api/agent/runs/*/stop*', route => route.fulfill({ json: { ok: true, status: 'pending' } }))
  await send(page, '总结视频')
  await expect(page.locator('.step-group[data-working]')).toContainText('限流', { timeout: 1800 })
  await page.getByRole('button', { name: '停止', exact: true }).click()
  await expect(page.locator('.msg--assistant').last()).toContainText('已停止', { timeout: 900 })
  await send(page, '这段视频的重点是什么')
  await expect(page.getByRole('button', { name: '续接回答' }).last()).toBeVisible({ timeout: 5500 })
  expect(starts).toHaveLength(4)
  expect(new Set(starts.slice(1)).size).toBe(1)
  expect(starts[0]).not.toEqual(starts[1])
})

test('COST-04 · three tabs share two detectors, queued close and release never leak work', async ({ context, page }) => {
  const tabs = [page, await context.newPage(), await context.newPage()]
  for (const [index, tab] of tabs.entries()) {
    await smiles(tab)
    await open(tab)
    await send(tab, '分析他的表情')
    if (index < 2) await expect.poll(() => tab.evaluate(() => window.workerStarts)).toBe(1)
  }
  const queued = tabs[2]
  await expect(player(queued)).toContainText('正在排队', { timeout: 2000 })
  expect(await queued.evaluate(() => window.workerStarts)).toBe(0)
  const close = tab => player(tab).getByRole('button', { name: '结束表情分析' }).click()
  await close(queued)
  await close(page)
  await send(queued, '分析他的表情')
  await expect.poll(() => queued.evaluate(() => window.workerStarts)).toBe(1)
  await close(queued)
  await close(tabs[1])
  await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).held.filter(l => l.name.startsWith('frameseek-expression')).length)).toBe(0)
  expect(await queued.evaluate(() => window.workerStarts)).toBe(1)
})

test('FLOW-02 / UX-04 · keyboard changes the actual selection, the next question extends it', async ({ page }) => {
  const api = await open(page)
  await send(page, '把6秒到9秒做成 GIF')
  const start = page.getByRole('slider', { name: '起点' }).first()
  await expect(start).toHaveAttribute('tabindex', '0', { timeout: 1800 })
  await start.press('Shift+ArrowRight')
  await expect(start).toHaveAttribute('aria-valuenow', '7')
  await send(page, '前后再多留一秒')
  await expect.poll(() => api.studios.length).toBe(2)
  expect(api.studios[1]).toMatchObject({ start: 6, end: 10 })
  await send(page, '把车开走的那段做成动图')
  await expect(page.getByRole('region', { name: '确认剪片范围' })).toContainText('还不能确定')
  expect(api.studios).toHaveLength(2)
})

test('TRACE-03 · when the original is unavailable the detector never starts', async ({ page }) => {
  await smiles(page)
  await open(page, [], { state: 'cache', label: '缓存画面' })
  await send(page, '分析他的表情')
  await expect(page.locator('.execution-record')).toContainText('受限', { timeout: 2000 })
  expect(await page.evaluate(() => window.workerStarts)).toBe(0)
})

test('TRACE-05 · search, study and player rows never expose free-form query, explanation or stdout', async ({ page }) => {
  const secret = 'FIXTURE_PRIVATE_TEXT'
  const events = ['web.search', 'study.write_questions', 'player.fast_forward', 'browser.use', 'internal.' + secret].flatMap((tool_name, i) => {
    const call_id = 'tool-' + i
    return [
      { type: 'tool_call.started', tool_name, call_id },
      { type: 'tool_call.input', call_id, input: { params: { task: secret, query: secret, label: secret, start: 2, end: 5 } } },
      { type: 'tool_call.output', call_id, stderr: secret, stdout: secret,
        data: { reason: secret, task: secret, actions: [{ action: secret }] } },
      { type: 'tool_call.completed', call_id, result_count: 1 },
    ]
  })
  await open(page, [{ role: 'user', content: '实例' }, { role: 'assistant', content: '已完成', status: 'done', events }])
  await page.locator('.thought-line__head').click()
  await expect(page.locator('.step__row')).toHaveCount(5)
  for (const row of await page.locator('.step__row').all()) await row.click()
  await expect(page.locator('.step-group')).not.toContainText(secret, { timeout: 500 })
  await expect(page.locator('.step-group')).toContainText('编写题目')
  await page.locator('.thought-line__head').click()
  await expect(page.locator('.thought-line__trace')).toHaveAttribute('inert', '')
})

async function capture(page, name, info) {
  if (process.env.AGENT_QA_DIR) await page.screenshot({
    path: process.env.AGENT_QA_DIR + '/' + info.project.name + '-' + name + '.png',
  })
}
async function tapTarget(locator, label, width, onScreen = false) {
  await expect(locator).toBeVisible()
  const box = await locator.boundingBox()
  if (process.env.AGENT_QA_DIR) console.log(width, label, JSON.stringify(box))
  if (width <= 728) {
    expect.soft(box.width, label + ' width').toBeGreaterThanOrEqual(44)
    expect.soft(box.height, label + ' height').toBeGreaterThanOrEqual(44)
  }
  if (onScreen) {
    expect.soft(box.x, label + ' left').toBeGreaterThanOrEqual(-.5)
    expect.soft(box.x + box.width, label + ' right').toBeLessThanOrEqual(width + .5)
    await expect.soft(locator, label + ' in view').toBeInViewport({ ratio: .8, timeout: 1000 })
  }
}

test.describe('mobile clip controls', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } })

  test('UX-01 · a late layout change keeps the speed control under the finger', async ({ page }) => {
    const api = new MockApi(page)
    api.source = { state: 'original', label: '原片' }
    api.addSession('primary', { title: '剪辑片段', messages: [] })
    await api.install()
    await page.route('**/api/health', route => route.fulfill({ json: { ok: true, vision: false, platforms: ['local'], ffmpeg: true } }))
    await page.goto('/')
    await page.locator('.btn--history:visible').first().click()
    await page.locator('.session-item__open:visible', { hasText: '剪辑片段' }).first().click()
    await send(page, '把 00:02.11 到 00:05 导出成 MP4')
    const studio = page.locator('.clip-studio')
    await expect(studio.getByRole('tab', { name: 'MP4 片段' })).toBeInViewport()
    const speed = studio.getByRole('slider', { name: /速度/ })
    const target = await speed.evaluate(async el => {
      const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()))
      el.scrollIntoView({ block: 'center', behavior: 'instant' })
      const { x, y, height } = el.getBoundingClientRect()
      // A new line of activity arrives at the end of the thread in the same frame.
      el.closest('.chat__thread').style.paddingBottom = '35px'
      for (let i = 0; i < 5; i++) await frame()
      return { x: Math.round(x + 2), y: Math.round(y + height / 2) }
    })
    expect(await speed.evaluate((el, p) => document.elementFromPoint(p.x, p.y) === el, target)).toBe(true)
    await page.touchscreen.tap(target.x, target.y)
    await expect(speed).toHaveValue('0.5')
    expect(api.runsSent()).toHaveLength(0)
    expect(api.requests.filter(r => r.path.endsWith('/clip'))).toHaveLength(0)
  })
})

for (const [width, height] of [[320, 640], [390, 844], [728, 900], [1440, 960]]) {
  test('UX-01 · back to latest leaves clip controls readable at ' + width, async ({ page }, info) => {
    await page.setViewportSize({ width, height })
    const api = await open(page)
    await send(page, '把 00:02.11 到 00:05 导出成 MP4')
    const studios = page.locator('.clip-studio')
    await expect(studios).toHaveCount(1)
    await send(page, '把 00:06 到 00:09 做成 GIF')
    await expect(studios).toHaveCount(2)
    await expect(studios.last().getByRole('tab', { name: 'GIF 动图' })).toBeInViewport()
    await page.getByRole('button', { name: /对话目录.*2 轮|展开对话目录/ }).click()
    await page.locator('.turn-directory__item').first().click()
    await expect(page.locator('.turn-directory')).toHaveCount(0)
    const speed = studios.first().getByRole('slider', { name: /速度/ })
    await speed.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
    const jump = page.getByRole('button', { name: '回到底部' })
    await tapTarget(jump, 'return to latest', width, true)
    await tapTarget(speed, 'speed control', width, true)
    await speed.fill('0.5')
    await expect(studios.first().locator('.clip-studio__slider-head')).toContainText('0.5')
    await capture(page, 'jump-clip-' + width, info)
    // Compare all three boxes in one layout frame, including during keyboard dismissal.
    const bounds = await jump.evaluate(el => {
      const dock = el.closest('.chat__dock')
      const { top, bottom } = el.getBoundingClientRect()
      return { top, bottom, dock: dock.getBoundingClientRect().top, composer: dock.querySelector('.composer').getBoundingClientRect().top }
    })
    expect(bounds.top, 'no floating control over the reading area').toBeGreaterThanOrEqual(bounds.dock - .5)
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.composer)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1)
    if (width === 390) {
      await input(page).focus()
      await expect(page.locator('.workspace-rail')).toBeHidden()
    }
    await jump.click()
    await expect(jump).toHaveCount(0)
    if (width === 390) await expect(page.locator('.workspace-rail')).toBeVisible()
    await expect(studios.last().locator('.clip-studio__make')).toBeInViewport({ ratio: .95 })
    await expect.poll(() => page.locator('.chat__scroll').evaluate(async pane => {
      // Account for relayout after removing the return button from the dock.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      const root = getComputedStyle(pane).overflowY === 'visible' ? document.scrollingElement : pane
      return root.scrollHeight - root.clientHeight - root.scrollTop
    }), { timeout: 2000 }).toBeLessThan(2)
    expect(api.requests.filter(r => r.path.endsWith('/clip'))).toHaveLength(0)
  })

  test('UX-01/05 · task, evidence, controls and reversible review at ' + width, async ({ page }, info) => {
    await page.setViewportSize({ width, height })
    const { calls } = await findVehicle(page)
    const result = page.getByRole('region', { name: '截图定位结果' })
    const candidate = result.getByRole('button', { name: /回看候选/ }).first()
    await expect(result).toContainText('相似画面')
    await tapTarget(candidate, 'first evidence', width, true)
    await expect(page.locator('.chat__jump')).toHaveCount(0, { timeout: 1000 })
    await capture(page, 'result-' + width, info)
    await tapTarget(result.getByRole('button', { name: '框选目标重查' }), 'correct', width)
    await tapTarget(page.locator('.composer__send'), 'send', width, true)
    await tapTarget(page.getByRole('button', { name: '常用任务' }).last(), 'commands', width, true)
    await tapTarget(page.locator('.composer__bar button', { hasText: '截图' }), 'attach', width)
    await tapTarget(input(page), 'composer', width, true)
    await candidate.click()
    const close = page.getByRole('button', { name: '关闭原片' })
    await tapTarget(close, 'close player', width, true)
    await close.click()
    await expect(candidate).toHaveAttribute('aria-pressed', 'true')
    await expect.soft(candidate).toBeInViewport({ timeout: 1500 })
    await result.getByRole('button', { name: '复查附近' }).click()
    await result.getByRole('button', { name: '暂不补查' }).click()
    const undo = result.getByRole('button', { name: '撤销选择' })
    await tapTarget(undo, 'undo selection', width)
    await undo.click()
    await expect(candidate).toHaveAttribute('aria-pressed', 'false')
    expect(calls).toHaveLength(1)
    const toggle = page.locator('.step-group .thought-line__head')
    await tapTarget(toggle, 'record', width)
    await toggle.click()
    await tapTarget(page.locator('.step__row').first(), 'detail', width)
    await toggle.click()
    await input(page).fill('总结视频')
    await tapTarget(page.locator('.composer .task-dismiss'), 'dismiss', width, true)
    await page.locator('.composer .task-dismiss').click()
    await expect(input(page)).toBeFocused()
    await expect(page.locator('.composer__decision')).toContainText('本轮普通问答')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await capture(page, 'correction-' + width, info)
  })
}

test('UX-02/04 · composition Enter, rotation, slash keyboard focus and single submission', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const api = await open(page)
  const text = input(page)
  await text.fill('/')
  await text.press('ArrowDown')
  await expect(text).toHaveAttribute('aria-controls', 'composer-task-menu', { timeout: 900 })
  await expect(text).toHaveAttribute('aria-activedescendant', 'composer-task-menu-1')
  await text.press('Escape')
  await expect(page.locator('#composer-task-menu')).toHaveCount(0)
  await expect(text).toBeFocused()
  await text.fill('总结视频')
  await text.dispatchEvent('compositionstart', { data: '拼音' })
  await text.press('Enter')
  await expect(text).toHaveValue('总结视频')
  expect(api.runsSent()).toHaveLength(0)
  await text.dispatchEvent('compositionend', { data: '视频' })
  await text.press('Shift+Enter')
  await text.pressSequentially('1')
  await page.setViewportSize({ width: 728, height: 390 })
  await expect(text).toHaveValue('总结视频\n1')
  await expect(page.locator('.composer__send')).toBeInViewport({ ratio: .9 })
  await capture(page, 'rotation-728', info)
  await page.locator('.composer__send').click()
  await expect.poll(() => api.runsSent().length).toBe(1)
  await expect(page.locator('.msg-footer').last()).toBeVisible()
  expect(api.runsSent()).toHaveLength(1)
})

test('UX-03 · hidden interval never becomes a cue, stop releases the model', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await smiles(page)
  await open(page)
  await send(page, '分析他的表情')
  const panel = player(page)
  const video = panel.locator('video')
  const cues = panel.getByRole('button', { name: /回看 .*微笑/ })
  await expect(cues).toHaveCount(1)
  await tapTarget(panel.getByRole('button', { name: '结束表情分析' }), 'stop detector', 390, true)
  await tapTarget(cues.first(), 'cue', 390, true)
  await capture(page, 'expression-390', info)
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(panel).toContainText('已暂停分析')
  await video.evaluate(v => { v.currentTime = 10 })
  await expect.poll(() => video.evaluate(v => v.currentTime)).toBeGreaterThan(10.75)
  await expect(cues).toHaveCount(1)
  await page.evaluate(() => {
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(cues).toHaveCount(2)
  await expect(cues.last()).toHaveAttribute('aria-label', /00:1[01]/)
  await panel.getByRole('button', { name: '结束表情分析' }).click()
  await expect(page.locator('.execution-record')).toContainText('已停止')
  await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).held.filter(l => l.name.startsWith('frameseek-expression')).length)).toBe(0)
})
