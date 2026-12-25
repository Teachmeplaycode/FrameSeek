import { expect, test } from '@playwright/test'
import { MockApi, video } from './mock-api.js'
import { VIDEO_IMPORT_OVERVIEW } from '../src/lib/importProgress.js'

const title = '长片的自动概览'
const draft = { id: 'local', job_id: 'job1', version: 1, revision: 1, phase: 'preview',
  enabled: true, index_version: '123456789abcd', max_versions: 12, with_text: 1, shards: 4, frames: 12,
  supported: 1, claims: 1, waiting: ['语音转写'], speech_failed: [] }

function saved(state) {
  const content = state.version === 1 ? '首版摘录 [原声 00:03] 开场' : '新增片尾 [画面文字 60:01] 结束'
  const item = state.version === 1
    ? { marker: '[原声 00:03]', kind: 'speech', start: 3, end: 3, ok: true }
    : { marker: '[画面文字 60:01]', kind: 'screentext', start: 3601, end: 3601, ok: true }
  return { id: 2, role: 'assistant', status: 'done', content, events: [
    { type: 'assistant.message.delta', delta: content },
    { type: 'evidence.checked', items: [item], summary: { counts: { [item.kind]: 1 }, total: 1, failed: 0 } },
    { type: 'run.completed', overview: { ...state }, model: 'local-extractive', elapsed_ms: 30 },
  ] }
}

for (const [mode, width] of [['网页窄屏', 390], ['桌面', 1440]]) {
  test(mode + ' · 恢复旧预览，离线再上线只更新原回答，查看旧版并控制自动更新', async ({ page, browserName }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.addInitScript(desktop => {
      localStorage.setItem('zhenxun.guide.v1', '1')
      if (desktop) window.frameSeekDesktop = { platform: 'darwin' }
    }, width > 800)
    const mock = new MockApi(page)
    mock.addSession('job1', { title, messages: [
      { role: 'user', content: VIDEO_IMPORT_OVERVIEW, status: 'done' }, saved(draft),
      { role: 'user', content: '刚才的问题', status: 'done' },
      { role: 'assistant', content: '用户编辑过的回答', status: 'done' },
    ] })
    mock.sessions[0].detail.video.duration = 3700
    await mock.install()
    let online = false
    let state = { ...draft }
    const actions = []
    await page.route('**/api/link-jobs/job1/overviews/local*', async route => {
      if (!online) return route.abort()
      const query = new URL(route.request().url()).searchParams
      if (query.has('version')) return route.fulfill({ json: { overview: draft,
        content: saved(draft).content, items: saved(draft).events[1].items } })
      if (route.request().method() === 'POST') {
        const { action } = route.request().postDataJSON()
        actions.push(action)
        state = { ...state, revision: state.revision + 1, enabled: action === 'resume', cancelled: action === 'cancel' }
      }
      mock.sessions[0].detail.messages[1] = saved(state)
      return route.fulfill({ json: Number(query.get('since')) === state.revision ? { unchanged: true } : { message: saved(state) } })
    })
    const reopen = async () => {
      await page.goto('/')
      await page.locator('.btn--history').click()
      await page.locator('.history .session-item__open', { hasText: title }).click()
    }
    await reopen()
    const overview = page.getByRole('region', { name: '自动概览版本' })
    await expect(overview).toContainText('首版预览')
    await expect(overview).toContainText('暂时无法同步')
    online = true
    state = { ...draft, version: 2, revision: 2, index_version: 'abcd1234ef', waiting: [], phase: 'verified',
      supported: 9, claims: 9, with_text: 4, frames: 64 }
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(overview).toContainText('摘录核验完成')
    await expect(page.getByText(/用户编辑过的回答/)).toHaveCount(1)
    await expect(page.locator('.msg--assistant')).toHaveCount(2)
    await expect(page.locator('.msg--assistant').first()).toContainText('新增片尾')
    await overview.getByRole('button', { name: '对照旧版' }).click()
    await expect(overview).toContainText('首版摘录')
    await expect(overview).toContainText('1 → 9')
    expect(await overview.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    if (process.env.OVERVIEW_SHOTS) await page.screenshot({ path: process.env.OVERVIEW_SHOTS + '/' + browserName + '-' + mode + '.png' })
    await overview.getByRole('button', { name: '暂停自动更新' }).click()
    await expect(overview).toContainText('自动更新已暂停')
    await overview.getByRole('button', { name: '恢复自动更新' }).click()
    await expect(overview.getByRole('button', { name: '暂停自动更新' })).toBeEnabled()
    await overview.getByRole('button', { name: '取消更新' }).click()
    await overview.getByRole('button', { name: '永久停止更新' }).click()
    await expect(overview).toContainText('已停止更新')
    await reopen()
    await expect(overview).toContainText('已停止更新')
    await expect(page.locator('.msg--assistant')).toHaveCount(2)
    expect(actions).toEqual(['pause', 'resume', 'cancel'])
    expect(mock.runsSent()).toHaveLength(0)
  })
}

test('visual excerpts keep their model attribution and clickable timestamps on both versions', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const mock = new MockApi(page)
  const previous = { ...draft, with_text: 0, with_visual: 1, visual_samples: 1, phase: 'gaps', waiting: [] }
  const current = { ...previous, version: 2, revision: 2, claims: 8, supported: 8,
    phase: 'verified', frames: 16, visual_samples: 16, with_visual: 4 }
  const data = saved(current)
  const marker = '[画面 00:03.5]'
  data.content = data.events[0].delta = marker + ' 「黑色背景中有一个白色方块」'
  data.events[1].items = [{ marker, kind: 'frame', start: 3.5, end: 3.5, ok: true }]
  data.events[1].summary.counts = { frame: 1 }
  mock.addSession('job1', { title, messages: [
    { role: 'user', content: VIDEO_IMPORT_OVERVIEW, status: 'done' }, data,
  ] })
  mock.sessions[0].detail.video.duration = 3600
  await mock.install()
  await page.route('**/api/link-jobs/job1/overviews/local*', route => route.fulfill({
    json: new URL(route.request().url()).searchParams.has('version')
      ? { overview: previous, content: data.content, items: data.events[1].items } : { unchanged: true },
  }))
  await page.goto('/')
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item__open', { hasText: title }).click()
  const panel = page.getByRole('region', { name: '自动概览版本' })
  await expect(panel).toContainText('画面摘录已核对')
  await expect(panel).toContainText('视觉模型')
  await expect(panel).toContainText('有画面描述的分片 4/4')
  await expect(panel).toContainText('帧间')
  await panel.getByRole('button', { name: '对照旧版' }).click()
  const old = panel.locator('.overview-history__old')
  await expect(old).toContainText('视觉模型')
  await expect(old).toContainText('有画面描述的分片 1 → 4')
  await expect(page.locator('button.ev-chip--frame[data-at="3.5"]')).toHaveCount(2)
  await panel.getByRole('button', { name: '显示摘录时间' }).click()
  await expect(old.getByRole('button', { name: '画面 00:03.5' })).toBeVisible()
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  if (process.env.OVERVIEW_SHOTS) await page.screenshot({ path: process.env.OVERVIEW_SHOTS + '/' + browserName + '-visual.png' })
  await old.getByRole('button', { name: '画面 00:03.5' }).click()
  const frames = page.getByRole('tabpanel', { name: '画面', exact: true })
  await expect(frames.locator('[data-index="0"][data-flash]')).toBeVisible()
  expect(mock.runsSent()).toHaveLength(0)
})

test('only an automatic import sends the opt-in flag, not a hand-typed follow-up', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill('https://www.bilibili.com/video/BV1TEST00001')
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.msg--assistant').first()).toContainText('视频概览已完成')
  expect(mock.runsSent()[0]).toMatchObject({ question: VIDEO_IMPORT_OVERVIEW, auto_overview: true, web: false, papers: false })
  const input = page.locator('.composer__input')
  await input.fill('再解释一下第一段')
  await input.press('Enter')
  await expect.poll(() => mock.runsSent().length).toBe(2)
  expect(mock.runsSent()[1].auto_overview).toBeFalsy()
})

async function uploadLocal(page, { duration = 3600, task, hold, attachment = false, retry = false } = {}) {
  const mock = new MockApi(page)
  await mock.install()
  const v = video({ platform: 'local', video_id: 'course.mp4', title, duration })
  let attempts = 0
  await page.route('**/api/videos', async route => {
    if (++attempts === 1 && retry) return route.abort('connectionreset')
    if (hold) await hold
    mock.addSession('upload1', { title })
    mock.sessions[0].detail.video = v
    await route.fulfill({ json: mock.snapshot('upload1', { v }) })
  })
  await page.goto('/')
  const files = page.locator('.home-composer__box input[type=file]')
  await files.setInputFiles({
    name: 'course.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(4096),
  })
  if (attachment) await files.setInputFiles('e2e/fixtures/frame.jpg')
  if (task) await page.locator('.import-control__link').fill(task)
  await page.locator('.import-control__submit').click()
  if (retry) await page.getByRole('button', { name: '重新上传' }).click()
  return mock
}

test('a local video of one hour opens exactly one automatic overview', async ({ page }) => {
  const mock = await uploadLocal(page)
  await expect(page.locator('.msg--assistant')).toContainText('视频概览已完成')
  expect(mock.runsSent()).toMatchObject([{
    video_id: 'upload1', question: VIDEO_IMPORT_OVERVIEW, auto_overview: true, scope: { type: 'all' },
    web: false, papers: false,
  }])
  await page.getByRole('button', { name: '重新回答', exact: true }).click()
  await expect(page.locator('.msg--assistant')).toHaveCount(2)
  await expect.poll(() => mock.runsSent().length).toBe(2)
  const [automatic, again] = mock.runsSent()
  expect(again).toMatchObject({ video_id: 'upload1', question: VIDEO_IMPORT_OVERVIEW, web: false, papers: false })
  expect(again.auto_overview).toBeFalsy()
  expect(again.request_id).not.toBe(automatic.request_id)
})

for (const retry of [false, true]) test(`a background ${retry ? 're-upload' : 'upload'} keeps its overview on the original source when reopened`, async ({ page }) => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  const mock = await uploadLocal(page, { duration: 3700, hold, retry })
  try {
    await page.getByRole('button', { name: '首页', exact: true }).click()
    await expect(page.locator('.import-control__link')).toBeVisible()
    release()
    await expect.poll(() => mock.runsSent().length).toBe(1)
    await page.locator('.btn--history').click()
    await page.locator('.history .session-item__open', { hasText: title }).click()
    await expect(page.locator('.msg--assistant')).toContainText('视频概览已完成')
    await page.locator('.composer__input').fill('再解释一下第一段')
    await page.locator('.composer__input').press('Enter')
    await expect.poll(() => mock.runsSent().length).toBe(2)
    expect(mock.runsSent()).toMatchObject([
      { video_id: 'upload1', auto_overview: true, web: false, papers: false },
      { video_id: 'upload1', question: '再解释一下第一段' },
    ])
    expect(mock.runsSent()[1].auto_overview).toBeFalsy()
  } finally {
    release()
  }
})

for (const [scenario, duration, disabled] of [['short', 3599.999, false], ['opted-out', 3700, true]]) {
  test(`a local ${scenario} video waits for a question`, async ({ page }) => {
    if (disabled) await page.addInitScript(() => localStorage.setItem('composer.switches', JSON.stringify({ autoOverview: false })))
    const mock = await uploadLocal(page, { duration })
    await expect(page.locator('.import-activity__source')).toContainText('解析完成')
    await expect(page.locator('.chat__empty h1')).toBeVisible()
    expect(mock.runsSent()).toEqual([])
  })
}

test('a restored grouped overview updates and regenerates only the requested child video', async ({ page }) => {
  const mock = new MockApi(page)
  const grouped = (state, id) => ({
    ...saved(state), id, turn_id: 'group', source_order: id - 2,
    source: { id: state.job_id, title: id === 2 ? title : '第二个视频', duration: 3700, kind: 'video' },
  })
  const child = { ...draft, job_id: 'child', id: 'other' }
  mock.addSession('job1', { title, messages: [
    { role: 'user', status: 'done', content: VIDEO_IMPORT_OVERVIEW, turn_id: 'group', video_id: 'job1', web: false, papers: false },
    grouped(draft, 2), grouped(child, 3),
  ] })
  mock.sessions[0].detail.video.duration = 3700
  mock.sourceJobs.set('child', { sessionId: 'job1', order: 1,
    snapshot: mock.snapshot('child', { done: true, v: video({ title: '第二个视频', duration: 3700 }) }) })
  await mock.install()
  await page.route('**/api/link-jobs/job1/overviews/local*', route => route.fulfill({ json: { unchanged: true } }))
  await page.route('**/api/link-jobs/child/overviews/other*', route => route.fulfill({ json: {
    message: grouped({ ...child, version: 2, revision: 2, waiting: [], phase: 'verified' }, 3),
  } }))
  await page.goto('/')
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item__open', { hasText: title }).click()
  const answers = page.locator('.msg--assistant')
  await expect(answers).toHaveCount(2)
  await expect(answers.nth(1)).toContainText('新增片尾')
  await expect(answers.first()).toContainText('首版摘录')
  expect(mock.runsSent()).toEqual([])
  await answers.nth(1).getByRole('button', { name: '重新回答' }).click()
  await expect.poll(() => mock.runsSent()).toMatchObject([{
    video_id: 'child', session_id: 'job1', question: VIDEO_IMPORT_OVERVIEW, web: false, papers: false,
  }])
  expect(mock.runsSent()[0].auto_overview).toBeFalsy()
  await expect(page.getByRole('region', { name: '自动概览版本' })).toHaveCount(2)
})

test('an explicit question and screenshot take priority on a long local upload', async ({ page }) => {
  const task = '请说明这张图的内容'
  const mock = await uploadLocal(page, { task, attachment: true })
  await expect.poll(() => mock.runsSent()).toMatchObject([{
    video_id: 'upload1', question: task, images: ['a00000000001'],
  }])
  expect(mock.runsSent()[0].auto_overview).toBeFalsy()
})

test('subsecond gaps remain distinguishable and long lists can be expanded', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const mock = new MockApi(page)
  const state = { ...draft, phase: 'gaps', enabled: false, cancelled: true, waiting: [],
    source_issues: { speech: 'unavailable', screen: 'failed' },
    speech_failed: [[59.999, 60.001]], speech_missing: Array.from({ length: 31 }, (_, i) => [i, i + .002]) }
  mock.addSession('job1', { title, messages: [
    { role: 'user', content: VIDEO_IMPORT_OVERVIEW, status: 'done' }, saved(state),
  ] })
  mock.sessions[0].detail.video.duration = 3700
  await mock.install()
  await page.goto('/')
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item__open', { hasText: title }).click()
  const block = page.getByRole('region', { name: '自动概览版本' })
  await expect(block).toContainText('语音转写不可用')
  await expect(block).toContainText('画面文字识别失败')
  await block.getByText('语音转写失败 1 段').click()
  await expect(block.getByText('00:59.999–01:00.001')).toBeVisible()
  await block.getByText('语音尚未核实 31 段').click()
  await expect(block.getByText('00:00.000–00:00.002')).toBeVisible()
  await expect(block.getByText('00:30.000–00:30.002')).toHaveCount(0)
  await block.getByRole('button', { name: /更多区间/ }).click()
  await block.getByRole('button', { name: /更多区间/ }).click()
  await expect(block.getByText('00:30.000–00:30.002')).toBeVisible()
  expect(await block.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
})
