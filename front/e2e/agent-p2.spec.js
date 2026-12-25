import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

const input = page => page.locator('.composer__input')
const player = page => page.locator('.chat__thread .source-player[data-expression]')
const scan = page => player(page).getByRole('region', { name: '表情事件检索' })
const send = async (page, question) => {
  await input(page).fill(question)
  await input(page).press('Enter')
}

async function open(page) {
  const api = new MockApi(page)
  api.source = { state: 'original', label: '原片', revision: 'fixture-a', screenshot_review: true, screenshot_window: true }
  api.addSession('primary', { title: '已导入的片段' })
  await api.install()
  await page.goto('/')
  await page.locator('.btn--history:visible').first().click()
  await page.locator('.session-item__open:visible', { hasText: '已导入的片段' }).first().click()
  await expect(input(page)).toBeVisible()
  return api
}

// Exercise the normal video decoder, task scheduler and UI. A deterministic worker
// supplies labels by video time, so these tests make no model accuracy claims.
async function gestures(page, delay = 2) {
  await page.addInitScript(ms => {
    const Native = window.Worker
    window.probe = { frames: [], workers: [], active: 0, starts: 0, ms }
    window.Worker = class {
      constructor(url, options) {
        if (options?.name !== 'frameseek-expression') return new Native(url, options)
        window.probe.active++
        window.probe.starts++
        this.frames = []
        window.probe.workers.push(this.frames)
      }
      postMessage({ base, time, frame }) {
        if (frame && !frame.data.some(Boolean)) window.probe.empty = time
        if (!base) window.probe.frames.push(time)
        if (!base) this.frames.push(time)
        const label = (time >= 2 && time < 4 || time >= 9 && time < 11 || time >= 14 && time < 16) ? 'happy' : 'neutral'
        const response = base ? { ready: true } : { result: window.probe.holes?.includes(time)
          ? null : window.probe.skip ? { status: window.probe.skip } : { label } }
        const reply = () => this.onmessage?.({ data: response })
        if (!base && time === 0 && window.probe.holdFirst) window.probe.releaseFirst = reply
        else if (window.probe.ms === 0) queueMicrotask(reply)
        else this.timer = setTimeout(reply, window.probe.ms)
      }
      terminate() {
        if (!this.closed) window.probe.active--
        this.closed = true
        clearTimeout(this.timer)
        this.onmessage = null
      }
    }
  }, delay)
}

test('LONG-04 · resizing an incoming result keeps the player in view without scrolling during layout', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    // A real observer and scroll setter. Synchronous writes here caused WebKit
    // to report undelivered resize notifications while loading the player.
    const Observer = window.ResizeObserver
    const scroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    let measuring = false
    window.layout = { deliveries: 0, writes: 0 }
    window.ResizeObserver = class extends Observer {
      constructor(callback) {
        super((entries, observer) => {
          measuring = entries.some(entry => entry.target.classList.contains('chat__thread'))
          if (measuring) window.layout.deliveries++
          try { callback(entries, observer) } finally { measuring = false }
        })
      }
    }
    Object.defineProperty(Element.prototype, 'scrollTop', { ...scroll, set(top) {
      if (measuring && this.classList.contains('chat__scroll')) window.layout.writes++
      scroll.set.call(this, top)
    } })
  })
  await gestures(page)
  const api = new MockApi(page)
  api.source = { state: 'original', label: '原片', revision: 'fixture-a' }
  await api.install()
  await page.goto('/')
  const home = page.locator('#import-question')
  await home.fill('00:10 到 00:15 他笑了几次')
  await page.locator('.import-slide input[type=file]').setInputFiles({
    name: 'sample.mp4', mimeType: 'video/mp4', buffer: Buffer.from('mock upload'),
  })
  await home.press('Enter')
  await expect(scan(page)).toContainText('检出 2 段微笑')
  await expect(scan(page).getByRole('button', { name: /回看 00:10/ })).toBeInViewport()
  const layout = await page.evaluate(() => window.layout)
  expect(layout.deliveries).toBeGreaterThan(0)
  expect(layout.writes).toBe(0)
  expect(errors).toEqual([])
  expect(api.runsSent()).toHaveLength(0)
})

test('EVENT-01 · seeking the visible player does not move the independent first-event search', async ({ page }) => {
  await gestures(page, 0)
  const api = await open(page)
  // Hold one result until the visible seek actually happens. Delaying every
  // frame made this race depend on timer scheduling across busy workers.
  await page.evaluate(() => { window.probe.holdFirst = true })
  await send(page, '他第一次笑是在哪一秒')
  await expect(scan(page)).toBeVisible({ timeout: 3000 })
  const video = player(page).locator('video')
  await expect.poll(() => page.evaluate(() => window.probe.frames)).toEqual([0])
  await video.evaluate(v => { v.currentTime = 21 })
  await expect.poll(() => video.evaluate(v => v.currentTime)).toBeCloseTo(21)
  await page.evaluate(() => {
    window.probe.holdFirst = false
    window.probe.releaseFirst()
  })
  const first = scan(page).getByRole('button', { name: /回看 .*微笑/ }).first()
  await expect(first).toHaveAccessibleName(/00:02\.0/)
  await expect(scan(page)).toContainText('最早的微笑候选 · 00:02.0', { timeout: 16000 })
  await expect(scan(page)).toContainText('已取样 200/200 帧')
  expect(await page.evaluate(() => window.probe.frames[0])).toBe(0)
  expect(await video.evaluate(v => v.currentTime)).toBeCloseTo(21)
  expect(await page.evaluate(() => window.probe.frames)).toEqual(Array.from({ length: 200 }, (_, i) => i / 5))
  await first.click()
  await expect.poll(() => video.evaluate(v => v.currentTime)).toBeLessThan(4)
  expect(api.runsSent()).toHaveLength(0)
  expect(await page.evaluate(() => window.probe.active)).toBe(0)
})

test('EVENT-01/05 · retry an empty canvas at the same time, keep opaque black and repair only missing pixels', async ({ page }) => {
  await gestures(page)
  const api = await open(page)
  await page.evaluate(() => {
    const draw = CanvasRenderingContext2D.prototype.drawImage
    window.probe.blank = true
    window.probe.draws = []
    CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
      if (source instanceof HTMLVideoElement && !source.isConnected) {
        const tick = Math.round(source.currentTime * 5)
        const seen = window.probe.draws.includes(tick)
        window.probe.draws.push(tick)
        if ((tick === 0 && !seen) || (tick === 2 && window.probe.blank)) return
        if (tick === 1) return this.fillRect(0, 0, this.canvas.width, this.canvas.height)
      }
      return draw.call(this, source, ...args)
    }
  })
  await send(page, '前1秒他笑了几次')
  await expect(scan(page)).toContainText('已取样', { timeout: 5000 })
  await expect(scan(page).getByRole('button', { name: '停止检索' })).toHaveCount(0)
  expect(await page.evaluate(() => window.probe.empty)).toBeUndefined()
  expect(await page.evaluate(() => window.probe.frames)).toEqual([0, .2, .6, .8])
  expect(await page.evaluate(() => window.probe.draws)).toEqual([0, 0, 1, 2, 2, 3, 4])
  await expect(scan(page)).toContainText('已取样 4/5 帧')
  await expect(scan(page)).toContainText('未查时段 00:00.4–00:00.6')
  await page.evaluate(() => { window.probe.blank = false })
  await scan(page).getByRole('button', { name: '补查缺口' }).click()
  await expect(scan(page)).toContainText('已取样 5/5 帧 · 复用 4 帧')
  expect(await page.evaluate(() => window.probe.frames)).toEqual([0, .2, .6, .8, .4])
  expect(api.runsSent()).toHaveLength(0)
})

test('EVENT-02/03 · only count intersections with the requested interval and replay at source time', async ({ page }) => {
  await gestures(page)
  const api = await open(page)
  await send(page, '00:10 到 00:15 他笑了几次')
  await expect(scan(page)).toContainText('检出 2 段微笑', { timeout: 4000 })
  await expect(scan(page)).toContainText('00:10.0–00:15.0')
  await expect(scan(page).getByRole('button', { name: /回看 .*微笑/ })).toHaveCount(2)
  await expect(scan(page).getByRole('button', { name: /回看 00:10.0–00:11.0 微笑/ })).toBeVisible()
  const second = scan(page).getByRole('button', { name: /回看 00:14.0–00:15.0 微笑/ })
  await second.click()
  await expect.poll(() => player(page).locator('video').evaluate(v => v.currentTime)).toBeGreaterThanOrEqual(14)
  expect(await page.evaluate(() => window.probe.frames)).toEqual(Array.from({ length: 25 }, (_, i) => 10 + i / 5))
  await expect(page.locator('.execution-record').last()).toContainText('本机表情检索')
  expect(api.runsSent()).toHaveLength(0)
})

test('EVENT-04 · clarify a subjective question locally without sending it for an emotional judgment', async ({ page }) => {
  await gestures(page)
  const api = await open(page)
  await send(page, '他是真的开心吗')
  await expect(page.locator('.msg--assistant').last()).toContainText('无法判断真实情绪', { timeout: 2500 })
  await expect(page.locator('.msg--assistant').last()).toContainText('多人')
  await send(page, '他皱眉几次')
  await expect(page.locator('.msg--assistant').last()).toContainText('无法可靠识别皱眉')
  expect(await page.evaluate(() => window.probe.starts)).toBe(0)
  expect(api.runsSent()).toHaveLength(0)
})

test('EVENT-04 · abstentions stay unknown and cannot open a first-event preview', async ({ page }) => {
  await gestures(page)
  const api = await open(page)
  await page.evaluate(() => { window.probe.skip = 'multiple' })
  await send(page, '前5秒他笑了几次')
  await expect(scan(page)).toContainText('取样画面中无法判断表情')
  await expect(scan(page)).toContainText('多人同框')
  await expect(page.locator('.execution-record').last()).toContainText('无法判断')
  await send(page, '把第一次做成 GIF')
  await expect(scan(page)).toContainText('全片', { timeout: 5000 })
  await expect(scan(page)).toContainText('取样画面中无法判断表情', { timeout: 15000 })
  expect(api.studios).toHaveLength(0)
  expect(api.runsSent()).toHaveLength(0)
})

test('EVENT-05 · a gap is not a negative result, and an explicit repair uses earlier work', async ({ page }) => {
  await gestures(page)
  await open(page)
  const missing = [0, .2, 2, 2.2, 2.4, 2.6, 2.8, 3, 3.2, 3.4, 3.6, 3.8]
  await page.evaluate(holes => { window.probe.holes = holes }, missing)
  await send(page, '00:00 到 00:12 他第一次笑是在哪一秒')
  await expect(scan(page)).toContainText('还有 2 段未查')
  await expect(scan(page)).toContainText('00:00.0–00:00.4')
  await expect(scan(page)).toContainText('00:02.0–00:04.0')
  await expect(scan(page)).not.toContainText('最早的微笑候选')
  await expect(scan(page)).toContainText('最大间隔 2.2 秒')
  await page.evaluate(() => { window.probe.holes = []; window.probe.frames = [] })
  await scan(page).getByRole('button', { name: '补查缺口' }).click()
  await expect(scan(page)).toContainText('最早的微笑候选 · 00:02.0')
  expect(await page.evaluate(() => window.probe.frames)).toEqual(missing)
  await expect(scan(page)).toContainText('复用 48 帧')
})

test('EVENT-06 · a later follow-play cue cannot become the first smile in the GIF preview', async ({ page }) => {
  await gestures(page)
  const api = await open(page)
  await send(page, '从 00:09 开始分析他的表情')
  await expect(player(page).getByRole('button', { name: /回看 .*微笑/ }).first()).toBeVisible()
  await page.evaluate(() => { window.probe.frames = [] })
  await send(page, '把第一次笑做成 GIF')
  await expect.poll(() => api.studios.length, { timeout: 16000 }).toBe(1)
  expect(api.studios[0]).toMatchObject({ start: 2, end: 4, format: 'gif' })
  const workers = await page.evaluate(() => window.probe.workers)
  expect(workers).toHaveLength(2)
  expect(workers[0][0]).toBeGreaterThanOrEqual(9)
  expect(workers[1][0]).toBe(0)
  await expect(page.locator('.clip-studio')).toBeVisible()
  expect(api.requests.filter(r => r.path.endsWith('/clip'))).toHaveLength(0)
  expect(api.runsSent()).toHaveLength(0)
})

test('EVENT-06 · no unverified draft or automatic export before a repair', async ({ page }) => {
  await gestures(page)
  const api = await open(page)
  await page.evaluate(() => { window.probe.holes = [0] })
  await send(page, '把第一次笑做成 GIF')
  await expect(scan(page)).toContainText('还有 1 段未查', { timeout: 16000 })
  expect(api.studios).toHaveLength(0)
  await expect(page.locator('.clip-studio')).toHaveCount(0)
  await page.evaluate(() => { window.probe.holes = [] })
  await scan(page).getByRole('button', { name: '补查缺口' }).click()
  await expect.poll(() => api.studios.length).toBe(1)
  expect(api.studios[0]).toMatchObject({ start: 2, end: 4 })
  expect(api.requests.filter(r => r.path.endsWith('/clip'))).toHaveLength(0)
})

test('EVENT-06 · a short first-event GIF request rechecks the opening, a listed candidate is separate', async ({ page }) => {
  await gestures(page)
  const api = await open(page)
  await send(page, '00:10 到 00:15 他什么时候笑了')
  await expect(scan(page)).toContainText('检出 2 段微笑')
  await send(page, '把第一次做成 GIF')
  await expect.poll(() => api.studios.length, { timeout: 15000 }).toBe(1)
  expect(api.studios[0]).toMatchObject({ start: 2, end: 4 })
  expect(await page.evaluate(() => window.probe.frames.length)).toBe(200)
  expect(api.runsSent()).toHaveLength(0)
})

test('EVENT-05 · short follow-ups keep the same visible target, never narrate unexamined footage', async ({ page }) => {
  await gestures(page)
  const api = await open(page)
  await send(page, '00:10 到 00:15 他笑了几次')
  await expect(scan(page)).toContainText('检出 2 段微笑')
  await send(page, '第一次呢')
  await expect(scan(page)).toContainText('最早的微笑候选 · 00:10.0', { timeout: 3000 })
  await send(page, '全片都没有吗')
  await expect(scan(page)).toContainText('检出 3 段微笑', { timeout: 15000 })
  await send(page, '总共呢')
  await expect(scan(page)).toContainText('复用 200 帧')
  expect(await page.evaluate(() => window.probe.frames.length)).toBe(200)
  expect(api.runsSent()).toHaveLength(0)
})

test('LONG-01/03 · expand without hiding hits, stop and resume, invalidate on a source replacement', async ({ page }) => {
  await gestures(page, 8)
  const api = await open(page)
  await send(page, '00:10 到 00:15 他笑了几次')
  await expect(scan(page)).toContainText('检出 2 段微笑')
  const more = scan(page).getByRole('button', { name: '继续查全片' })
  await expect(more).toBeVisible({ timeout: 3000 })
  await more.click()
  const stop = scan(page).getByRole('button', { name: '停止检索' })
  await expect(stop).toBeVisible()
  await expect(scan(page).getByRole('button', { name: /回看 00:10.0/ })).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.probe.frames.length)).toBeGreaterThan(32)
  await stop.click()
  await expect(scan(page)).toContainText('已停止', { timeout: 1000 })
  expect(await page.evaluate(() => window.probe.active)).toBe(0)
  await scan(page).getByRole('button', { name: '继续检索' }).click()
  await expect(scan(page)).toContainText('检出 3 段微笑', { timeout: 16000 })
  const frames = await page.evaluate(() => window.probe.frames)
  expect(new Set(frames).size).toBe(200)
  // The worker may have been interrupted with a single frame outstanding.
  expect(frames.length).toBeLessThanOrEqual(201)
  api.source.revision = 'same-name-new-bytes'
  await page.evaluate(() => { window.probe.frames = []; window.probe.holes = [10] })
  await send(page, '00:10 到 00:15 他笑了几次')
  await expect(scan(page)).toContainText('还有 1 段未查')
  expect(await page.evaluate(() => window.probe.frames.length)).toBe(25)
  await expect(scan(page)).not.toContainText('复用')
  expect(api.runsSent()).toHaveLength(0)
})

test('LONG-04 · background release, resume and explicit stop for three rounds', async ({ page }) => {
  await gestures(page, 35)
  const api = await open(page)
  const hide = hidden => page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
  for (let i = 0; i < 3; i++) {
    api.source.revision = 'revision-' + i
    await send(page, '他笑了几次')
    const stop = scan(page).getByRole('button', { name: '停止检索' })
    await expect(stop).toBeVisible({ timeout: 3000 })
    await expect(scan(page).getByRole('button', { name: /回看 .*微笑/ }).first()).toBeVisible()
    await hide(true)
    await expect(scan(page)).toContainText('已暂停')
    expect(await page.evaluate(() => window.probe.active)).toBe(0)
    await hide(false)
    await expect.poll(() => page.evaluate(() => window.probe.active)).toBe(1)
    await stop.click()
    await expect(scan(page)).toContainText('已停止', { timeout: 1000 })
    const count = await page.evaluate(() => window.probe.frames.length)
    await hide(true)
    await hide(false)
    await scan(page).getByRole('button', { name: /回看 .*微笑/ }).first().click()
    await expect.poll(() => player(page).locator('video').evaluate(v => v.currentTime)).toBeGreaterThanOrEqual(2)
    expect(await page.evaluate(() => window.probe.active)).toBe(0)
    expect(await page.evaluate(() => window.probe.frames.length)).toBe(count)
  }
  expect(api.runsSent()).toHaveLength(0)
})

test('LONG-01 · an attached target checks the chosen range first, then only the rest on request', async ({ page }) => {
  const api = await open(page)
  const calls = []
  await page.route('**/api/agent/runs', async route => {
    const req = route.request().postDataJSON()
    calls.push(req)
    const time = req.review?.exclude ? 52 : 34
    const data = { start: req.review?.after || 0, end: req.review?.before || 120, exclude: req.review?.exclude,
      discrete: true, checked: [time], matches: [{ time, score: .8, frame: 1 }] }
    const events = [
      { type: 'tool_call.started', call_id: 's', tool_name: 'screenshot.locate' },
      { type: 'tool_call.output', call_id: 's', exit_code: 0, data },
      { type: 'tool_call.completed', call_id: 's', result_count: 1 },
      { type: 'run.completed', model_free: true },
    ]
    await route.fulfill({ contentType: 'text/event-stream', body: events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') })
  })
  await input(page).fill('00:15 到 00:45 这辆车在那一个时间点出现的')
  await page.locator('.composer input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  await input(page).press('Enter')
  const results = page.getByRole('region', { name: '截图定位结果' })
  await expect(results.first()).toContainText('00:34')
  expect(calls[0]).toMatchObject({ web: false, papers: false, review: { after: 15, before: 45 } })
  await results.first().getByRole('button', { name: '继续查其余时段' }).click()
  await expect(results.last()).toContainText('00:52')
  await expect(results.first()).toContainText('00:34')
  expect(calls[1].review).toEqual({ exclude: [15, 45] })
  expect(calls[1].images).toEqual(calls[0].images)
  expect(api.attached).toBe(1)
  expect(calls).toHaveLength(2)
})
