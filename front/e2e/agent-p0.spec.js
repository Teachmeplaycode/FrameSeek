import { test, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { MockApi } from './mock-api.js'

const original = '分析下这个视频的表情'
const fixture = fileURLToPath(new URL('./fixtures/tears-of-steel.mp4', import.meta.url))
const link = 'https://www.bilibili.com/video/BV1TEST00001'
const home = page => page.locator('#import-question')
const input = page => page.locator('.composer__input')
const player = page => page.locator('.chat__thread .source-player[data-expression]')
const dismiss = page => page.getByRole('button', { name: '取消自动匹配' })
const retry = page => page.getByRole('button', { name: '重新回答', exact: true }).first()
const saved = (question, options = {}) => [
  { role: 'user', content: question, frames: [], status: 'done', ...options },
  { role: 'assistant', content: '历史回答', events: [], status: 'done' },
]

async function setup(page, history = [], open = true) {
  const api = new MockApi(page)
  api.source = { state: 'original', label: '原片' }
  api.addSession('primary', { title: '已导入原片', messages: history })
  await api.install()
  await page.goto('/')
  await expect(home(page)).toBeVisible()
  if (open) {
    await page.locator('.btn--history:visible').first().click()
    await page.locator('.session-item__open:visible', { hasText: '已导入原片' }).first().click()
    await expect(input(page)).toBeVisible()
  }
  return api
}

async function send(page, q) {
  await input(page).fill(q)
  await input(page).press('Enter')
}

test('ROUTE-25 · cancel one turn and match the next on the same video', async ({ page }) => {
  const api = await setup(page)
  await input(page).fill(original)
  await dismiss(page).click({ timeout: 3000 })
  await expect(input(page)).toHaveValue(original)
  await input(page).press('Enter')
  await expect.poll(() => api.runsSent().length).toBe(1)
  expect(api.runsSent()[0]).toMatchObject({ question: original, skip_match: true, web: false, papers: false })
  expect(api.runsSent()[0].command).toBeUndefined()
  await expect(player(page)).toHaveCount(0)
  await send(page, original)
  await expect(player(page)).toHaveCount(1)
  expect(api.runsSent()).toHaveLength(1)
})

test('ROUTE-25 · dismissing on home survives import', async ({ page }) => {
  const api = await setup(page, [], false)
  await home(page).fill(link + ' ' + original)
  await dismiss(page).click({ timeout: 3000 })
  await home(page).press('Enter')
  await expect.poll(() => api.runsSent().length).toBe(1)
  expect(api.runsSent()[0]).toMatchObject({ question: original, skip_match: true })
  await expect(player(page)).toHaveCount(0)
})

test('RETRY-03 · cancellation restored after reload is distinct from old missing metadata', async ({ page }) => {
  const api = await setup(page, saved(original, { skip_match: true }))
  await retry(page).click()
  await expect.poll(() => api.runsSent().length).toBe(1)
  expect(api.runsSent()[0]).toMatchObject({ question: original, skip_match: true })
  await expect(player(page)).toHaveCount(0)
})

test('RETRY-01 / SOURCE-03 · old question uses its own words once, leaves current draft intact', async ({ page }) => {
  const api = await setup(page, saved(original))
  await input(page).fill('我的新草稿，00:06 到 00:09 做成动图')
  await expect(retry(page)).toHaveAttribute('title', /表情分析/, { timeout: 2500 })
  await retry(page).evaluate(b => { b.click(); b.click() })
  await expect(player(page).locator('video')).toHaveCount(1)
  await expect(page.locator('.msg--user')).toHaveCount(2)
  await expect(input(page)).toHaveValue('我的新草稿，00:06 到 00:09 做成动图')
  await expect(page.getByText('历史回答', { exact: true })).toBeVisible()
  expect(api.runsSent()).toHaveLength(0)
  expect(api.studios).toHaveLength(0)
})

test('SCOPE-06 · device-only questions stay out of autocomplete, uploads and chat', async ({ page }) => {
  const api = await setup(page)
  const question = '内容不能离开设备，帮我看看画面'
  await send(page, question)
  await expect(page.getByRole('alert').filter({ hasText: /本机|设备内/ })).toBeVisible({ timeout: 2500 })
  await expect(input(page)).toHaveValue(question)
  expect(api.requests.some(r => JSON.stringify(r).includes(question))).toBe(false)
  await send(page, '内容不能离开设备，分析他的表情')
  await expect(player(page)).toHaveCount(1)
  expect(api.runsSent()).toHaveLength(0)
})

test('SCOPE-06 · device-only import stops before URL metadata or content leaves', async ({ page }) => {
  const api = await setup(page, [], false)
  await home(page).fill(link + ' 内容不能离开设备，分析他的表情')
  await home(page).press('Enter')
  await expect(page.getByText(/本机|设备内/).first()).toBeVisible({ timeout: 2500 })
  expect(api.requests.filter(r => r.method === 'POST' && /resolve|link-jobs|agent/.test(r.path))).toEqual([])
})

test('SCOPE-07 · no search is scoped to one question and retained on retry', async ({ page }) => {
  const api = await setup(page)
  await send(page, '只看视频，核实这个结论')
  await expect(page.locator('.msg-footer')).toHaveCount(1)
  await send(page, '查一下公开来源')
  await expect(page.locator('.msg-footer')).toHaveCount(2)
  await retry(page).click()
  await expect.poll(() => api.runsSent().length).toBe(3)
  expect(api.runsSent().map(({ web, papers }) => [web, papers])).toEqual([[false, false], [true, true], [false, false]])
})

test('CLIP-01/06 · ask on an unresolved event, correct invalid intervals inline and cancel', async ({ page }) => {
  const api = await setup(page, saved('片尾讲了什么？').map((m, i) => i ? { ...m, content: '片尾 [00:54]' } : m))
  await send(page, '把他笑的那段做成动图')
  const prompt = page.getByRole('region', { name: '确认剪片范围' })
  await expect(prompt).toContainText('还没有对应的表情标记')
  await expect(page.locator('.clip-studio')).toHaveCount(0)
  await prompt.getByLabel('开始时间').fill('00:09')
  await prompt.getByLabel('结束时间').fill('00:06')
  await prompt.getByText('预览片段').click()
  await expect(prompt.getByRole('alert')).toContainText('结束时间')
  expect(api.studios).toEqual([])
  await prompt.getByLabel('开始时间').fill('6')
  await prompt.getByLabel('结束时间').fill('9')
  await prompt.getByText('预览片段').click()
  await expect.poll(() => api.studios).toMatchObject([{ job: 'primary', start: 6, end: 9 }])
  await page.getByText('取消剪片', { exact: true }).click()
  await expect(page.locator('.clip-studio')).toHaveCount(0)
  expect(api.requests.filter(r => r.path.endsWith('/clip'))).toHaveLength(0)
  expect(api.runsSent()).toHaveLength(0)
})

test('ROUTE-28 · distinguish a count from a first event without claiming full coverage', async ({ page }) => {
  const api = await setup(page)
  await send(page, '他第一次笑是在哪一秒')
  await expect(player(page)).toContainText('不能确认全片第一次')
  await send(page, '他笑了几次')
  await expect(player(page)).toContainText('不能统计全片次数')
  expect(api.runsSent()).toHaveLength(0)
})

test('RETRY-01 / CLIP-04 · real ONNX samples on an old question lead to an observed interval', async ({ page }) => {
  const api = await setup(page, saved(original))
  await page.route('**/api/link-jobs/primary/media', route => route.fulfill({ path: fixture, contentType: 'video/mp4' }))
  await retry(page).click()
  const observed = player(page).getByRole('button', { name: /回看 .*惊讶表情/ }).first()
  await expect(observed).toBeVisible({ timeout: 20000 })
  await player(page).locator('video').evaluate(v => v.pause())
  await send(page, '把他惊讶的那段做成动图')
  await expect(page.locator('.clip-studio')).toBeVisible()
  await expect.poll(() => api.studios.length).toBe(1)
  expect(api.studios[0].start).toBeLessThan(2)
  expect(api.studios[0].end).toBeGreaterThan(api.studios[0].start)
  expect(api.studios[0].end).toBeLessThan(3)
  expect(api.runsSent()).toHaveLength(0)
  expect(api.requests.filter(r => r.path.endsWith('/clip'))).toHaveLength(0)
})

test('SOURCE-03 · double click submits once, a newly entered identical question is a new turn', async ({ page }) => {
  const api = await setup(page)
  await input(page).fill('核实这个结论')
  await page.locator('.composer__send').evaluate(button => { button.click(); button.click() })
  await expect(page.locator('.msg-footer')).toHaveCount(1)
  await send(page, '核实这个结论')
  await expect(page.locator('.msg-footer')).toHaveCount(2)
  expect(api.runsSent()).toHaveLength(2)
  expect(new Set(api.runsSent().map(r => r.request_id)).size).toBe(2)
})

test('SCOPE-01/04 · source location versus official vehicle information, with the same picture', async ({ page }) => {
  const api = await setup(page)
  for (const question of ['同款车后来还出现过吗', '帮我查这辆车的官网售价，车型为 2025 年款小米 SU7 标准版']) {
    await input(page).fill(question)
    await page.locator('.composer input[type=file]').setInputFiles(fileURLToPath(new URL('./fixtures/frame.jpg', import.meta.url)))
    await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
    await input(page).press('Enter')
    await expect(page.locator('.composer__send')).toBeVisible()
  }
  expect(api.runsSent().map(r => [r.web, r.images.length])).toEqual([[false, 1], [true, 1]])
  expect(api.runsSent()[0].papers).toBe(false)
})

test('SCOPE-04 · ask for a model before looking up an unnamed vehicle', async ({ page }) => {
  const api = await setup(page)
  await send(page, '查这辆车的官网售价')
  await expect(page.getByRole('alert')).toContainText('车型', { timeout: 2000 })
  await expect(input(page)).toHaveValue('查这辆车的官网售价')
  expect(api.runsSent()).toHaveLength(0)
})

test('ROUTE-12/16 · help and quoted commands do not trigger a search or a local player', async ({ page }) => {
  const api = await setup(page)
  for (const text of ['科普核查怎么用', '论文检索有什么用', '她说过‘分析这个人的表情’吗']) {
    await send(page, text)
    await expect(page.locator('.composer__send')).toBeVisible()
  }
  expect(api.runsSent().map(r => r.command)).toEqual([undefined, undefined, undefined])
  expect(api.runsSent().slice(0, 2).every(r => !r.web && !r.papers)).toEqual(true)
  await expect(player(page)).toHaveCount(0)
})

test('SOURCE-04 · multiple new links need an explicit choice before a single-video request', async ({ page }) => {
  const api = await setup(page, [], false)
  api.batch = {}
  await home(page).fill(link + '\nhttps://www.bilibili.com/video/BV1TEST00002\n帮我出三道选择题')
  await home(page).press('Enter')
  const picker = page.getByRole('group', { name: '选择任务视频' })
  await expect(picker).toBeVisible({ timeout: 3500 })
  expect(api.runsSent()).toHaveLength(0)
  await picker.getByRole('button', { name: '教程2' }).click()
  await expect.poll(() => api.runsSent()).toMatchObject([{ command: '出题', question_count: 3, video_id: 'multi2', session_id: 'multi1' }])
  await expect(picker).toHaveCount(0)
})

test('SOURCE-01 · change sources before the expression model returns and retry the old turn', async ({ page }) => {
  const api = await setup(page, saved(original))
  api.batch = {}
  await send(page, link)
  const row = page.locator('.import-activity__source', { hasText: '教程1' })
  await expect(row).toContainText('解析完成')
  const videoPicker = page.locator('.source-picker__trigger')
  await expect(videoPicker).toContainText('教程1')
  await videoPicker.click()
  await page.getByRole('group', { name: '会话视频' }).getByRole('button', { name: /已导入原片/ }).click()
  await expect(videoPicker).toContainText('已导入原片')
  let release
  const gate = new Promise(resolve => { release = resolve })
  await page.route('**/face_detection_yunet_2023mar.onnx', async route => {
    await gate
    await route.continue().catch(() => {})
  }, { times: 1 })
  try {
    await send(page, original)
    await expect(player(page).locator('video')).toHaveAttribute('src', /primary\/media$/)
    await row.getByRole('button', { name: '打开来源' }).click()
    await expect(videoPicker).toContainText('教程1')
    release()
    await expect(player(page)).toHaveCount(0)
    await retry(page).click()
    await expect(player(page).locator('video')).toHaveAttribute('src', /primary\/media$/)
    expect(api.runsSent()).toHaveLength(0)
  } finally { release() }
})

test('RETRY-05 · a deliberate new analysis keeps the earlier turn and starts once', async ({ page }) => {
  const api = await setup(page)
  await send(page, original)
  await expect(player(page)).toHaveCount(1)
  await player(page).getByRole('button', { name: '结束表情分析' }).click()
  await page.getByRole('button', { name: /重新分析表情/ }).evaluate(b => { b.click(); b.click() })
  await expect(player(page)).toHaveCount(1)
  await expect(page.locator('.msg--user .bubble__text')).toHaveText([original, original], { timeout: 2500 })
  expect(api.runsSent()).toHaveLength(0)
})

test('SOURCE-02 · two concurrent imports finishing backwards keep each task with its own source', async ({ page }) => {
  const api = await setup(page, [], false)
  api.batch = {}
  let release
  const gate = new Promise(resolve => { release = resolve })
  await page.route('**/api/link-jobs', async route => {
    if (route.request().postDataJSON().url === link) await gate
    await route.fallback()
  })
  try {
    await home(page).fill(link + ' 帮我出三道选择题')
    await home(page).press('Enter')
    await expect(page.locator('.import-activity__source')).toContainText('解析链接')
    await page.getByRole('button', { name: '首页', exact: true }).click()
    await expect(home(page)).toBeVisible()
    await home(page).fill('https://www.bilibili.com/video/BV1TEST00002 ' + original)
    await home(page).press('Enter')
    await expect(player(page).locator('video')).toHaveAttribute('src', /multi1\/media$/)
    release()
    await expect.poll(() => api.runsSent()).toMatchObject([{ command: '出题', video_id: 'multi2', question_count: 3 }])
    await expect(player(page).locator('video')).toHaveAttribute('src', /multi1\/media$/)
    await expect(page.locator('.msg--user')).toHaveCount(1)
    expect(api.batchUrls).toEqual(['https://www.bilibili.com/video/BV1TEST00002', link])
  } finally { release() }
})

test('ROUTE-23/09 · real decoded frames and local ONNX for the first natural request and its follow-up', async ({ page }, info) => {
  const api = await setup(page, [], false)
  await page.route('**/api/link-jobs/job1/media', route => route.fulfill({ path: fixture, contentType: 'video/mp4' }))
  await home(page).fill(link + '\n' + original)
  await home(page).press('Enter')
  const card = player(page)
  const video = card.locator('video')
  const cue = card.getByRole('button', { name: /回看 .*惊讶表情/ }).first()
  await expect(cue).toBeVisible({ timeout: 20000 })
  await expect(page.locator('.msg--user .bubble__text')).toHaveText([original])
  await expect(video).toHaveAttribute('src', /job1\/media$/)
  expect(await video.evaluate(media => [media.videoWidth, media.videoHeight])).toEqual([864, 360])
  await cue.click()
  await expect.poll(() => video.evaluate(media => !media.seeking && !media.paused && media.currentTime < 2)).toBe(true)
  if (process.env.AGENT_QA_DIR) {
    await page.screenshot({ path: process.env.AGENT_QA_DIR + '/' + info.project.name + '-first-onnx.png' })
    console.log('ROUTE-23', await cue.innerText(), await video.evaluate(media => ({ time: media.currentTime, duration: media.duration })))
  }
  await card.getByRole('button', { name: '结束表情分析' }).click()
  await send(page, original)
  await expect(cue).toBeVisible({ timeout: 20000 })
  await expect(page.locator('.msg--user .bubble__text')).toHaveText([original, original])
  expect(api.requests.filter(r => r.method === 'POST' && r.path === '/api/link-jobs')).toHaveLength(1)
  expect(api.runsSent()).toHaveLength(0)
})

test('RETRY-02 · slow motion retains the saved source, range, attached picture and frame selection', async ({ page }) => {
  const question = '慢放 00:05 到 00:07，和截图核对'
  const id = '123456789abc'
  const api = await setup(page, saved(question, {
    command: '慢放', web: false, papers: false, frames: [2],
    images: [{ id, url: '/api/link-jobs/primary/attachments/' + id + '.jpg' }],
  }))
  await input(page).fill('不要带上新的草稿或选区')
  await retry(page).click()
  await expect.poll(() => api.runsSent()).toMatchObject([{
    video_id: 'primary', question, command: '慢放', web: false, papers: false,
    scope: { type: 'frames', frames: [2] }, images: [id],
  }])
  await expect(input(page)).toHaveValue('不要带上新的草稿或选区')
})

for (const command of ['反诈识别', '抄作业']) {
  test('COMPAT-02 · historical answer stays readable without regeneration · ' + command, async ({ page }) => {
    const api = await setup(page, saved('', { command }))
    await expect(page.locator('.msg--user .message-command')).toContainText('/' + command + '（已下线）')
    await expect(page.getByText('历史回答', { exact: true })).toBeVisible()
    await expect(retry(page)).toHaveCount(0)
    await input(page).fill('/')
    const options = page.getByRole('listbox', { name: '常用任务' }).getByRole('option')
    await expect(options).toHaveCount(11)
    await expect(options.filter({ hasText: /反诈识别|抄作业/ })).toHaveCount(0)
    await send(page, link + ' /' + command)
    await expect(page.getByRole('alert').filter({ hasText: '已下线' })).toBeVisible()
    await expect(input(page)).toHaveValue(link + ' /' + command)
    expect(api.runsSent()).toEqual([])
    expect(api.requests.filter(r => r.method === 'POST' && ['/api/link-jobs', '/api/videos'].includes(r.path))).toEqual([])
  })

  for (const local of [false, true]) {
    test('COMPAT-02 · no import from a retired first question · ' + command + (local ? ' file' : ' link'), async ({ page }) => {
      const api = await setup(page, [], false)
      const text = (local ? '' : link + ' ') + '/' + command + '：请处理'
      if (local) await page.locator('.import-slide input[type=file]').setInputFiles(fixture)
      await home(page).fill(text)
      await home(page).press('Enter')
      await expect(page.getByRole('alert').filter({ hasText: '已下线' })).toBeVisible()
      await expect(home(page)).toHaveValue(text)
      expect(api.runsSent()).toEqual([])
      expect(api.requests.filter(r => r.method === 'POST' && /^\/api\/(links|videos|link-jobs|uploads)/.test(r.path))).toEqual([])
    })
  }
}

for (const [web, papers] of [[false, true], [true, false], [false, false]]) {
  test('SCOPE-05 · explicit verification and paper tools respect saved switches · ' + [web, papers], async ({ page }) => {
    await page.addInitScript(settings => localStorage.setItem('composer.switches', JSON.stringify(settings)), { web, papers })
    const api = await setup(page)
    for (const command of ['核实', '论文']) {
      await send(page, '/' + command + ' 研究材料中的结论')
      await expect(page.locator('.composer__send')).toBeVisible()
      expect(api.runsSent().at(-1)).toMatchObject({ command, web: web && (command !== '论文' || papers), papers })
    }
    expect(api.runsSent()).toHaveLength(2)
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('composer.switches')))).toMatchObject({ web, papers })
  })
}
