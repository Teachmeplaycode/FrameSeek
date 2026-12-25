import { test, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { MockApi } from './mock-api.js'

const link = 'https://www.bilibili.com/video/BV1ct4y1b782/'
const fixture = fileURLToPath(new URL('./fixtures/tears-of-steel.mp4', import.meta.url))
const player = page => page.getByRole('complementary', { name: '表情分析', exact: true })
const input = page => page.locator('.composer__input')
const imports = api => api.requests.filter(r => r.method === 'POST' && r.path === '/api/link-jobs')
const agentRuns = api => api.requests.filter(r => r.method === 'POST' && r.path === '/api/agent/runs')

async function home(page, original = true) {
  const api = new MockApi(page)
  if (original) api.source = { state: 'original', label: '平台原片' }
  await api.install()
  await page.goto('/')
  return api
}

async function chat(page, original = true) {
  const api = await home(page, original)
  await page.locator('.import-control__link').fill(link)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await expect(page.locator('.msg--assistant .msg-footer')).toHaveCount(1)
  return api
}

async function command(page, text = '/表情分析') {
  await input(page).fill(text)
  await input(page).press('Enter')
}

test('expression: no home entry, no separate form, no model preload for ordinary imports or original playback', async ({ page }) => {
  const models = []
  page.on('request', r => { if (r.url().endsWith('.onnx')) models.push(r.url()) })
  await home(page)
  const homeInput = page.locator('.import-control__link')
  await expect(homeInput).toBeVisible()
  await expect(page.getByText(/表情分析|分析链接中的表情|在本机分析表情/)).toHaveCount(0)
  await page.locator('.import-slide input[type=file]').setInputFiles(fixture)
  await expect(page.getByText(/表情分析|在本机分析表情/)).toHaveCount(0)
  await homeInput.fill(link)
  await expect(page.getByText(/表情分析|分析链接中的表情/)).toHaveCount(0)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.msg--assistant .msg-footer')).toHaveCount(1)
  await input(page).fill('讲了什么')
  await input(page).press('Enter')
  await page.locator('.msg--assistant .streaming-text .ts-chip').first().click()
  await expect(page.locator('.source-player video')).toBeVisible()
  await expect(page.locator('.expression')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '表情分析', exact: true })).toHaveCount(0)
  expect(models).toEqual([])
})

test('expression: one Enter runs a local tool inside the chat and replays real expression cues on the existing video', async ({ page }) => {
  const api = await chat(page)
  // Only the original served by the imported job is substituted. Decoding and both ONNX graphs run normally.
  await page.route('**/api/link-jobs/job1/media', route => route.fulfill({ path: fixture, contentType: 'video/mp4' }))
  const before = api.requests.length
  await command(page)
  const card = player(page)
  await expect(page.locator('.chat__thread .message-command').last()).toHaveAttribute('data-command', '表情分析')
  await expect(page.locator('.chat__thread .source-player[data-expression]')).toHaveCount(1)
  await expect(page.getByRole('dialog', { name: '表情分析' })).toHaveCount(0)
  await expect(input(page)).toHaveValue('')
  const video = card.locator('video')
  await expect(video).toHaveAttribute('src', /\/api\/link-jobs\/job1\/media$/)
  const first = card.getByRole('button', { name: /回看 .*惊讶表情/ }).first()
  await expect(first).toBeVisible({ timeout: 20000 })
  await video.evaluate(v => { v.currentTime = 6.7 })
  await expect(card.getByRole('button', { name: /回看 .*怒容/ }).first()).toBeVisible()
  await first.click()
  await expect.poll(() => video.evaluate(v => !v.seeking && !v.paused && v.currentTime < 2)).toBe(true)
  expect(api.requests.slice(before).filter(r => r.method === 'POST')).toEqual([])
  expect(imports(api)).toHaveLength(1)
  await card.getByRole('button', { name: '结束表情分析' }).click()
  await expect(card).toHaveCount(0)
  await page.getByRole('button', { name: /重新分析表情/ }).click()
  await expect(player(page).getByRole('button', { name: /回看 .*惊讶表情/ }).first()).toBeVisible({ timeout: 20000 })
  await expect(player(page).getByRole('button', { name: /回看 .*怒容/ })).toHaveCount(0)
})

test('expression: the standard command picker uses the existing source and preserves a start time', async ({ page }) => {
  const api = await chat(page)
  await input(page).fill('从 00:02 开始')
  await page.getByRole('button', { name: '常用任务' }).click()
  const option = page.getByRole('option', { name: /表情分析/ })
  await expect(option.locator('.lucide-scan-face')).toBeVisible()
  await option.click()
  await expect(input(page)).toHaveValue('从 00:02 开始')
  await expect(page.locator('.composer__command')).toHaveAttribute('data-command', '表情分析')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(player(page).getByText('未检测到人脸')).toBeVisible()
  await expect.poll(() => player(page).locator('video').evaluate(v => v.currentTime)).toBeGreaterThanOrEqual(2)
  await command(page, '/表情分析 00:01')
  await expect(page.locator('.chat__thread video.source-player__video')).toHaveCount(1)
  await expect(player(page).getByText('未检测到人脸')).toBeVisible()
  expect(imports(api)).toHaveLength(1)
  expect(api.explicitRunsSent()).toEqual([])
})

test('expression: a normal import with a command runs once without an agent or another import', async ({ page }) => {
  const api = await home(page)
  await page.locator('.import-control__link').fill(link + ' /表情分析')
  await page.locator('.import-control__submit').click()
  await expect(player(page).getByText('未检测到人脸')).toBeVisible()
  expect(imports(api)).toHaveLength(1)
  expect(agentRuns(api)).toEqual([])
})

test('expression: cached-only originals show a local explanation and never relaunch the import', async ({ page }) => {
  const api = await chat(page, false)
  await command(page)
  await expect(page.getByText(/没有可播放的原片/)).toBeVisible()
  await expect(page.locator('.expression, .source-player')).toHaveCount(0)
  expect(imports(api)).toHaveLength(1)
  expect(api.explicitRunsSent()).toEqual([])
})

test('expression: a saved multi-video chat analyzes only its active source and releases it on switch', async ({ page }) => {
  const api = new MockApi(page)
  api.source = { state: 'original', label: '平台原片' }
  api.addSession('primary', { title: '先前的视频' })
  api.batch = {}
  await api.install()
  await page.goto('/')
  await page.locator('.btn--history:visible').first().click()
  await page.locator('.history .session-item__open', { hasText: '先前的视频' }).click()
  await command(page, link)
  const row = title => page.locator('.import-activity__source', { hasText: title })
  await expect(row('教程1')).toContainText('解析完成')
  const videoPicker = page.locator('.source-picker__trigger')
  await expect(videoPicker).toContainText('教程1')
  await videoPicker.click()
  await page.getByRole('group', { name: '会话视频' }).getByRole('button', { name: /先前的视频/ }).click()
  await expect(videoPicker).toContainText('先前的视频')
  await row('教程1').getByRole('button', { name: '打开来源' }).click()
  await expect(videoPicker).toContainText('教程1')
  await command(page)
  await expect(player(page).locator('video')).toHaveAttribute('src', /\/multi1\/media$/)
  await expect(player(page).getByText('未检测到人脸')).toBeVisible()
  await row('先前的视频').getByRole('button', { name: '打开来源' }).click()
  await expect(player(page)).toHaveCount(0)
  await command(page)
  await expect(player(page).locator('video')).toHaveAttribute('src', /\/primary\/media$/)
  await expect(player(page).getByText('未检测到人脸')).toBeVisible()
  expect(imports(api)).toHaveLength(1)
  expect(agentRuns(api)).toEqual([])
})

test('expression: tool can run while a reply streams without replacing the answer or starting another run', async ({ page }) => {
  const api = await chat(page)
  const finish = api.holdNextRun()
  try {
    await command(page, '讲了什么')
    await expect.poll(() => api.heldRuns.size).toBe(1)
    await command(page)
    await expect(player(page).getByText('未检测到人脸')).toBeVisible()
    expect(api.heldRuns.size).toBe(1)
    expect(api.explicitRunsSent()).toHaveLength(1)
  } finally {
    finish()
  }
  await expect(page.locator('.msg--assistant .msg-footer')).toHaveCount(2)
  await page.locator('.msg--assistant .streaming-text .ts-chip').first().click()
  await expect(player(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: '关闭原片' })).toBeVisible()
  await command(page)
  await expect(page.getByRole('button', { name: '关闭原片' })).toHaveCount(0)
  await expect(player(page).getByText('未检测到人脸')).toBeVisible()
  expect(imports(api)).toHaveLength(1)
  expect(api.explicitRunsSent()).toHaveLength(1)
})

test('expression: an unavailable original can be retried without reimporting it', async ({ page }) => {
  const api = await chat(page)
  api.mediaBroken = true
  await command(page)
  await expect(player(page).getByText(/原视频暂时播放不了/)).toBeVisible()
  api.mediaBroken = false
  await player(page).getByRole('button', { name: '重试播放原片' }).click()
  await expect(player(page).getByText('未检测到人脸')).toBeVisible()
  expect(imports(api)).toHaveLength(1)
  expect(api.explicitRunsSent()).toEqual([])
})

test('expression: invalid start times or extra links never dispatch an agent or duplicate the video', async ({ page }) => {
  const api = await chat(page)
  await command(page, '/表情分析 80:00')
  await expect(page.getByRole('alert')).toContainText('起点超出视频时长')
  for (const text of [link + ' /表情分析', '/表情分析 ' + link]) {
    await command(page, text)
    await expect(page.getByRole('alert')).toContainText('无需再贴链接')
  }
  expect(imports(api)).toHaveLength(1)
  expect(api.explicitRunsSent()).toEqual([])
  await expect(player(page)).toHaveCount(0)
})

test('expression: a picture conversation does not offer the tool or send its command to the agent', async ({ page }) => {
  const api = await home(page)
  api.frames = 2
  await page.locator('.import-slide input[type=file]').setInputFiles(['e2e/fixtures/frame.jpg', 'e2e/fixtures/ocr-course.png'])
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.chat__empty h1')).toContainText('这组图片')
  await page.getByRole('button', { name: '常用任务' }).click()
  await expect(page.getByRole('option', { name: /总结/ })).toBeVisible()
  await expect(page.getByRole('option', { name: /表情分析/ })).toHaveCount(0)
  await command(page)
  await expect(page.getByRole('alert')).toContainText('表情分析需要视频')
  expect(agentRuns(api)).toEqual([])
})

test('expression: a failed model has in-place retry, no new source or model question', async ({ page }) => {
  const api = await chat(page)
  await page.route('**/face_detection_yunet_2023mar.onnx', r => r.fulfill({ status: 503 }), { times: 1 })
  await command(page)
  await expect(player(page).getByRole('alert')).toContainText('模型加载失败')
  await player(page).getByRole('button', { name: '重试' }).click()
  await expect(player(page).getByText('未检测到人脸')).toBeVisible()
  expect(imports(api)).toHaveLength(1)
  expect(api.explicitRunsSent()).toEqual([])
})

test.describe('mobile', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true })
  test('expression: select the task from the phone composer and view results inline', async ({ page }) => {
    const api = await chat(page)
    await page.getByRole('button', { name: '常用任务' }).tap()
    await page.getByRole('option', { name: /表情分析/ }).tap()
    await page.getByRole('button', { name: '发送', exact: true }).tap()
    const card = player(page)
    await expect(card.getByText('未检测到人脸')).toBeVisible()
    expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    expect(await card.evaluate(el => el.closest('.chat__thread') !== null)).toBe(true)
    await card.getByRole('button', { name: '结束表情分析' }).tap()
    await expect(card).toHaveCount(0)
    expect(imports(api)).toHaveLength(1)
    expect(api.explicitRunsSent()).toEqual([])
  })
})
