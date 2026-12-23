import { test, expect } from '@playwright/test'
import { MockApi, video } from './mock-api.js'

test.use({ reducedMotion: 'no-preference' })

async function openImport(page, { pictures = false } = {}) {
  const mock = new MockApi(page)
  mock.frames = 2
  mock.pictures = pictures
  const title = pictures ? '解析转场图文' : '解析转场教程'
  const source = pictures ? { ...mock.pictureVideo(), title } : video({ title })
  const snapshot = mock.snapshot('job1', { v: source })
  await mock.install()
  await page.addInitScript(({ pictures, snapshot }) => {
    const original = window.fetch.bind(window)
    const outcome = new Promise(resolve => {
      window.releaseImport = () => resolve(Response.json(snapshot))
    })
    const trace = { requestStartedOnHome: [], coveredHome: false, coveredDestination: false, sameWipeRevealed: false }
    window.importHandoff = trace
    window.importAnswers = []
    window.observeImportHandoff = () => {
      const app = document.querySelector('.app')
      const wipe = app.querySelector('.wipe')
      const pixel = wipe.querySelector('.wipe__pixel:nth-child(81)')
      const destination = pictures ? '.app--pictures .composer__input' : '.app--chat .composer__input'
      // Observe the browser's actual layout changes so Node-side polling cannot miss the swap.
      const observer = new MutationObserver(() => {
        const isHome = app.classList.contains('app--idle')
        const inDestination = Boolean(document.querySelector(destination)?.getClientRects().length)
        const pixelsVisible = pixel.getBoundingClientRect().width > 10
        if (isHome && pixelsVisible) trace.coveredHome = true
        if (inDestination && pixelsVisible) trace.coveredDestination = true
        if (trace.coveredDestination && inDestination && !wipe.getClientRects().length) {
          trace.sameWipeRevealed = wipe.isConnected && wipe === app.querySelector('.wipe')
          observer.disconnect()
        }
      })
      observer.observe(app, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'style'] })
    }
    window.fetch = (input, options) => {
      const pathname = new URL(typeof input === 'string' ? input : input.url, location.href).pathname
      if (pathname === '/api/link-jobs' && options?.method === 'POST') {
        trace.requestStartedOnHome.push(Boolean(document.querySelector('.app--idle .import-control__link')?.getClientRects().length))
        return pictures ? Promise.resolve(Response.json(snapshot)) : outcome
      }
      if (pathname === '/api/link-jobs/job1/events') {
        return Promise.resolve(new Response(new ReadableStream({
          start(controller) { window.importFeed = controller },
        }), { headers: { 'Content-Type': 'text/event-stream' } }))
      }
      if (pathname === '/api/agent/runs' && options?.method === 'POST') {
        window.importAnswers.push(JSON.parse(options.body))
        return Promise.resolve(new Response(new ReadableStream({
          start(controller) { window.answerFeed = controller },
        }), { headers: { 'Content-Type': 'text/event-stream' } }))
      }
      return original(input, options)
    }
  }, { pictures, snapshot })
  await page.goto('/')
  const input = page.locator('.import-control__link')
  await input.fill('https://www.bilibili.com/video/BV1TEST00001')
  await page.evaluate(() => window.observeImportHandoff())
  return { input, title, events: mock.jobEvents(source) }
}

async function expectHandoff(page) {
  await expect.poll(() => page.evaluate(() => window.importHandoff)).toEqual({
    requestStartedOnHome: [true],
    coveredHome: true,
    coveredDestination: true,
    sameWipeRevealed: true,
  })
}

async function sendEvents(page, events, { close = false, channel = 'importFeed' } = {}) {
  await expect.poll(() => page.evaluate((name) => Boolean(window[name]), channel)).toBe(true)
  await page.evaluate(({ events, close, channel }) => {
    const feed = window[channel]
    feed.enqueue(new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')))
    if (close) feed.close()
  }, { events, close, channel })
}

test('a background import keeps the swarm preference when starting its overview', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('composer.switches', JSON.stringify({ swarm: true })))
  const { input } = await openImport(page)
  await input.press('Enter')
  await expectHandoff(page)
  await page.getByRole('button', { name: '首页', exact: true }).click()
  await expect(page.locator('.import-control__link')).toBeVisible()
  await page.evaluate(() => window.releaseImport())
  await expect.poll(() => page.evaluate(() => window.importAnswers.length)).toBe(1)
  expect(await page.evaluate(() => window.importAnswers[0])).toMatchObject({
    video_id: 'job1', swarm: true, papers: false, web: false,
  })
})

test('a slow chat module stays behind the same wipe until the composer mounts', async ({ page }) => {
  let delayed = false
  await page.route(/\/stages\/ChatStage\.jsx(?:\?|$)/, async route => {
    delayed = true
    // Simulate module delivery taking longer than the entire normal wipe.
    await new Promise(resolve => setTimeout(resolve, 1300))
    await route.continue()
  })
  const { input } = await openImport(page)
  await input.press('Enter')
  await expectHandoff(page)
  expect(delayed).toBe(true)
  await page.evaluate(() => window.releaseImport())
})

test('real import starts under the homepage, crosses the pixel wipe, and keeps streaming in chat', async ({ page }) => {
  const { input, title, events } = await openImport(page)
  await input.evaluate(element => {
    // Both Enter events arrive before the transition has removed the focused homepage input.
    for (let index = 0; index < 2; index += 1) {
      element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    }
  })
  await expectHandoff(page)

  const activity = page.locator('.import-activity__source')
  await expect(activity.getByRole('status')).toHaveText('解析链接')
  await expect(page.locator('.composer__input')).toBeVisible()
  expect(await page.evaluate(() => window.importAnswers)).toEqual([])
  await page.evaluate(() => window.releaseImport())
  await sendEvents(page, events.slice(0, 2))
  await expect(activity).toContainText(title)
  await expect(activity).toContainText('画面 1/2')
  await expect(activity).toHaveAttribute('data-status', 'reading')
  await expect.poll(() => page.evaluate(() => window.importAnswers)).toMatchObject([{
    video_id: 'job1',
    question: '请按时间顺序观看视频，分段记录重要发现，最后总结主要内容。',
    web: false,
    papers: false,
    scope: { type: 'all' },
  }])

  await sendEvents(page, [{
    type: 'assistant.observation.delta', id: 'first-observation', title: '顺序观看发现', delta: '第一批画面已经看到了桌面的轮廓。',
  }, {
    type: 'assistant.observation.completed', id: 'first-observation', status: 'done',
  }], { channel: 'answerFeed' })
  await expect(page.getByRole('region', { name: '顺序观看发现' })).toContainText('第一批画面已经看到了桌面的轮廓。')
  await expect(activity).toHaveAttribute('data-status', 'reading')
  const finalAnswer = page.locator('.bubble--assistant > .streaming-text')
  await expect(finalAnswer).toHaveCount(0)

  await sendEvents(page, events.slice(2), { close: true })
  await expect(activity).toContainText('画面 2/2 · 语音 12 句')
  await expect(activity.getByRole('status')).toHaveText('解析完成')
  await sendEvents(page, [
    { type: 'assistant.message.delta', delta: '这是完整总结。' },
    { type: 'run.completed', elapsed_ms: 1000 },
  ], { channel: 'answerFeed', close: true })
  await expect(finalAnswer).toHaveText('这是完整总结。')
  expect(await page.evaluate(() => window.importAnswers)).toHaveLength(1)
})

test('an image result already available during the wipe reveals the picture workspace', async ({ page }) => {
  const { title, events } = await openImport(page, { pictures: true })
  await page.locator('.import-control__submit').click()
  await expectHandoff(page)

  await expect(page.getByRole('heading', { name: title })).toBeVisible()
  await sendEvents(page, events, { close: true })
  await expect(page.locator('.import-activity__source').getByRole('status')).toHaveText('解析完成')
  await expect(page.locator('.app--pictures')).toBeVisible()
  await expect(page.locator('.app--chat')).toHaveCount(0)
  await expect(page.locator('.chat__empty h1')).toHaveText('关于这组图片，你想知道什么？')
  expect(await page.evaluate(() => window.importAnswers)).toEqual([])
})
