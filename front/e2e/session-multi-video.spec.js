import { expect, test } from '@playwright/test'
import { MockApi, openBench, openMore } from './mock-api.js'

const PRIMARY = '现有教程会话'
const SECONDARY = '另一条会话'
const LINKS = Array.from({ length: 5 }, (_, i) => `https://www.bilibili.com/video/BV1TEST0000${i + 1}`)

async function openPrimary(page) {
  const api = new MockApi(page)
  api.addSession('primary', {
    title: PRIMARY,
    messages: [
      { role: 'user', content: '原有问题', status: 'done' },
      { role: 'assistant', content: '原有回答', status: 'done', events: [] },
    ],
  })
  api.addSession('secondary', { title: SECONDARY })
  await api.install()
  await page.goto('/')
  await page.locator('.btn--history').click()
  await page.locator('.history .session-item__open', { hasText: PRIMARY }).click()
  await expect(page.getByRole('heading', { name: PRIMARY, exact: true })).toBeVisible()
  return api
}

const sidebar = (page) => page.getByRole('complementary', { name: '会话侧栏' })
const conversation = (page, title) => sidebar(page).getByRole('button', { name: title, exact: true })

async function send(page, text) {
  await page.locator('.composer__input').fill(text)
  await page.locator('.composer__input').press('Enter')
}

async function openSource(page, title) {
  const row = page.locator('.import-activity__source').filter({ has: page.getByText(title, { exact: true }) })
  await row.getByRole('button', { name: '打开来源' }).click()
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
}

const picker = (page) => page.locator('.composer').getByRole('button', { name: /切换视频/ })
async function switchTo(page, title) {
  await picker(page).click()
  await page.getByRole('group', { name: '会话视频' }).getByRole('button', { name: title, exact: false }).click()
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
}

test('a single pasted link opens once in place and the composer switches back without a new chat or question', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  await expect(picker(page)).toHaveCount(0)
  await send(page, LINKS[0])
  await expect(page.getByRole('heading', { name: '教程1', exact: true })).toBeVisible()
  await expect(picker(page)).toContainText('教程1')
  await expect(page.getByText('原有回答', { exact: true })).toBeVisible()
  await switchTo(page, PRIMARY)
  await switchTo(page, '教程1')
  expect(api.sessions.map(({ summary }) => summary.id).sort()).toEqual(['primary', 'secondary'])
  expect(api.runsSent()).toEqual([])
  await send(page, '刚才那个人在做什么？')
  await expect.poll(() => api.runsSent()).toMatchObject([{ video_id: 'multi1', session_id: 'primary' }])
})

async function delayRequest(page, url) {
  let release, started
  const gate = new Promise((resolve) => { release = resolve })
  const waiting = new Promise((resolve) => { started = resolve })
  await page.route(url, async (route) => {
    started()
    await gate
    await route.fallback()
  })
  return { waiting, release }
}

test('pasted links stay out of both inline completion and its network requests', async ({ page }) => {
  const api = await openPrimary(page)
  api.completion = '不应该补全'
  const input = page.locator('.composer__input')
  const text = `${LINKS[0]}?a=sample 看开头`
  await input.fill(text)
  await page.waitForTimeout(650) // beyond the completion debounce
  await expect(page.locator('.composer__ghost')).toHaveCount(0)
  expect(api.requests.filter(({ path }) => path.endsWith('/complete'))).toEqual([])
  await input.press('Tab')
  await expect(input).toHaveValue(text)
})

test('a draft cancels a late jump even after the new video has resolved', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  const session = await delayRequest(page, '**/api/sessions/primary')
  try {
    await send(page, LINKS[0])
    await session.waiting
    await page.locator('.composer__input').fill('正在输入的追问')
    session.release()
    await expect(page.locator('.source-picker')).toContainText('新视频已就绪')
    await expect(picker(page)).toContainText(PRIMARY)
    await expect(page.locator('.composer__input')).toHaveValue('正在输入的追问')
    await switchTo(page, '教程1')
    await expect(page.locator('.composer__input')).toHaveValue('正在输入的追问')
  } finally {
    session.release()
  }
})

test('the old video remains usable during import and a linked question waits for the active answer', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  const link = await delayRequest(page, '**/api/link-jobs')
  const finish = api.holdNextRun()
  try {
    await send(page, LINKS[0] + '\n讲讲新片的开头')
    await link.waiting
    await send(page, '原片的第一个镜头拍了什么？')
    await expect.poll(() => api.runsSent()).toMatchObject([{ video_id: 'primary', question: '原片的第一个镜头拍了什么？' }])
    link.release()
    await expect(page.locator('.source-picker')).toContainText('新视频已就绪')
    await expect(picker(page)).toContainText(PRIMARY)
    expect(api.runsSent()).toHaveLength(1)
    finish()
    await expect.poll(() => api.runsSent()).toMatchObject([
      { video_id: 'primary' },
      { session_id: 'primary', video_id: 'multi1', question: '讲讲新片的开头' },
    ])
    await expect(page.locator('.chat__answer-source').last()).toHaveText('教程1')
    await expect(picker(page)).toContainText(PRIMARY)
  } finally {
    link.release()
    finish()
  }
})

test('retrying an unavailable link only asks the failed video its original question and never steals focus', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = { fail: [2] }
  await send(page, LINKS.slice(0, 3).join('\n') + '\n分别说说第一幕')
  await expect.poll(() => api.runsSent()).toHaveLength(2)
  await expect(picker(page)).toContainText(PRIMARY)
  await picker(page).click()
  const menu = page.getByRole('group', { name: '会话视频' })
  await menu.getByRole('button', { name: '重试链接' }).click()
  await expect.poll(() => api.runsSent()).toHaveLength(3)
  expect(api.runsSent().map(({ video_id }) => video_id).sort()).toEqual(['multi1', 'multi3', 'multi4'])
  expect(api.runsSent().every((item) => item.question === '分别说说第一幕' && item.session_id === 'primary')).toBe(true)
  await expect(picker(page)).toContainText(PRIMARY)
})

test('pasting while an answer streams keeps Stop available and leaves that video selected', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  const finish = api.holdNextRun()
  try {
    await send(page, '这里讲的第一点是什么？')
    const stop = page.getByRole('button', { name: '停止', exact: true })
    await expect(stop).toBeVisible()
    await page.locator('.composer__input').fill(LINKS[0])
    await page.getByRole('button', { name: '加入会话', exact: true }).click()
    await expect(stop).toBeVisible()
    await expect(page.locator('.source-picker')).toContainText('新视频已就绪')
    await expect(picker(page)).toContainText(PRIMARY)
    finish()
    await expect(stop).toHaveCount(0)
    await expect(picker(page)).toContainText(PRIMARY)
    await page.locator('.source-picker').getByRole('button', { name: '切换', exact: true }).click()
    await expect(picker(page)).toContainText('教程1')
    expect(api.runsSent()).toHaveLength(1)
  } finally {
    finish()
  }
})

test('a pasted Bilibili video already in this chat reuses it without merging distinct parts', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  await send(page, LINKS[0] + '?p=2')
  await expect(picker(page)).toContainText('教程1')
  await send(page, LINKS[0])
  await expect(picker(page)).toContainText('教程2')
  await send(page, LINKS[0] + '/?p=2&share_source=mock\n这里讲了什么？')
  await expect(picker(page)).toContainText('教程1')
  expect(api.batchUrls).toEqual([LINKS[0] + '?p=2', LINKS[0]])
  await expect.poll(() => api.runsSent()).toMatchObject([{ session_id: 'primary', video_id: 'multi1', question: '这里讲了什么？' }])
  await expect(page.locator('.import-activity__source')).toHaveCount(3)
})

test('user navigation wins while a single linked question is resolving in the background', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  const link = await delayRequest(page, '**/api/link-jobs')
  try {
    await send(page, LINKS[0] + '\n这次讲的是哪个地区？')
    await link.waiting
    await conversation(page, SECONDARY).click()
    await expect(page.getByRole('heading', { name: SECONDARY, exact: true })).toBeVisible()
    link.release()
    await expect.poll(() => api.runsSent()).toMatchObject([{ session_id: 'primary', video_id: 'multi1' }])
    await expect(page.getByRole('heading', { name: SECONDARY, exact: true })).toBeVisible()
    await expect(picker(page)).toHaveCount(0)
    await conversation(page, PRIMARY).click()
    await expect(picker(page)).toContainText(PRIMARY)
    await switchTo(page, '教程1')
    await expect(page.locator('.msg--user .bubble__text').last()).toHaveText('这次讲的是哪个地区？')
  } finally {
    link.release()
  }
})

test('reopening between server persistence and a late import response keeps exactly one row for that job', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  let release
  const gate = new Promise((resolve) => { release = resolve })
  await page.route('**/api/link-jobs', (route) => api.handle({
    request: () => route.request(),
    fulfill: async (result) => { await gate; return route.fulfill(result) },
  }))
  try {
    await send(page, LINKS[0] + '\n这段视频是什么意思？')
    await expect.poll(() => api.sourceJobs.size).toBe(1)
    await conversation(page, SECONDARY).click()
    await expect(page.getByRole('heading', { name: SECONDARY, exact: true })).toBeVisible()
    await conversation(page, PRIMARY).click()
    await expect(picker(page)).toContainText(PRIMARY)
    release()
    await expect.poll(() => api.runsSent()).toMatchObject([{ video_id: 'multi1', session_id: 'primary' }])
    await expect(page.locator('.import-activity__source')).toHaveCount(2)
    await expect(picker(page)).toContainText('1/2')
    await switchTo(page, '教程1')
    await expect(picker(page)).toContainText('2/2')
  } finally {
    release()
  }
})

test('a missing target in a session response never silently opens the root or sends a draft there', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  await send(page, LINKS[0])
  await expect(picker(page)).toContainText('教程1')
  await page.route('**/api/sessions/primary', async (route) => {
    const child = api.sourceJobs.get('multi1').snapshot
    return route.fulfill({ json: { ...child, session_id: 'primary', sources: [child] } })
  })
  await page.locator('.composer__input').fill('继续说')
  await picker(page).click()
  await page.getByRole('group', { name: '会话视频' }).getByRole('button', { name: new RegExp(PRIMARY) }).click()
  await expect(page.locator('.source-picker')).toContainText('暂时无法打开')
  await expect(picker(page)).toContainText('教程1')
  await expect(page.locator('.composer__input')).toHaveValue('继续说')
  expect(api.runsSent()).toHaveLength(0)
})

test('the quiz skill uses the currently opened video in a multi-source conversation', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  await send(page, LINKS[0])
  await expect(picker(page)).toContainText('教程1')
  await switchTo(page, PRIMARY)
  await expect(page.locator('.import-activity__source', { hasText: '教程1' })).toContainText('解析完成')
  await openSource(page, '教程1')
  await page.getByRole('button', { name: '常用任务', exact: true }).click()
  await page.getByRole('option', { name: /出题/ }).click()
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => api.runsSent()).toMatchObject([{
    command: '出题', question_count: 8, video_id: 'multi1', session_id: 'primary',
  }])
})

test('regenerating an old single-source answer still sends it to that source', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  await send(page, LINKS[0])
  await expect(picker(page)).toContainText('教程1')
  await switchTo(page, PRIMARY)
  await expect(page.locator('.import-activity__source', { hasText: '教程1' })).toContainText('解析完成')
  await openSource(page, '教程1')
  const original = page.locator('.msg--assistant').filter({ hasText: '原有回答' })
  await original.hover()
  await original.getByRole('button', { name: '重新回答' }).click()
  await expect.poll(() => api.runsSent()).toMatchObject([{ video_id: 'primary', question: '原有问题' }])
})

test('seeking from an observation frame opens the answer’s source within its conversation', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  await send(page, LINKS[0])
  await expect(picker(page)).toContainText('教程1')
  await switchTo(page, PRIMARY)
  await expect(page.locator('.import-activity__source', { hasText: '教程1' })).toContainText('解析完成')
  await openSource(page, '教程1')
  const frame = '/api/link-jobs/multi1/frames/2.jpg'
  api.runs.push([
    { type: 'assistant.observation.delta', id: 'other', title: '顺序观看发现', delta: '第二条视频里的开场步骤。' },
    { type: 'assistant.observation.completed', id: 'other', status: 'done', frames: [{ src: frame, time: 37.5 }] },
    { type: 'assistant.message.delta', delta: '确定了附加教程的开场步骤。' },
    { type: 'run.completed', elapsed_ms: 500 },
  ])
  await send(page, '这个教程开场做了什么？')
  const finding = page.getByRole('region', { name: '顺序观看发现', exact: true })
  await expect(finding.locator('img')).toBeVisible()
  await openSource(page, PRIMARY)
  await expect(finding.locator('img')).toHaveAttribute('src', frame)
  await finding.getByRole('button', { name: '放大 00:37.50' }).click()
  await page.getByRole('dialog', { name: '放大查看 00:37.50' }).getByRole('button', { name: '在时间轴上定位' }).click()
  await expect(page.getByRole('heading', { name: '教程1', exact: true })).toBeVisible()
  await expect(sidebar(page).locator('[data-current]')).toContainText(PRIMARY)
})

test('a screenshot draft stays with the source that owns its upload', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  await send(page, LINKS[0])
  await expect(picker(page)).toContainText('教程1')
  await switchTo(page, PRIMARY)
  await expect(page.locator('.import-activity__source', { hasText: '教程1' })).toContainText('解析完成')
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') })
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  await openSource(page, '教程1')
  await expect(page.locator('.image-chip')).toHaveCount(0)
  await openSource(page, PRIMARY)
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => api.runsSent()).toMatchObject([{ video_id: 'primary', images: ['a00000000001'] }])
})

test('a late step comment response cannot overwrite the opened source', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  await send(page, LINKS[0])
  await expect(picker(page)).toContainText('教程1')
  await switchTo(page, PRIMARY)
  await expect(page.locator('.import-activity__source', { hasText: '教程1' })).toContainText('解析完成')
  await page.route('**/api/link-jobs/*/steps/auto', (route) => {
    const isPrimary = route.request().url().includes('/primary/')
    return route.fulfill({ json: { run: { stage: 'done' }, steps: { status: 'done', kind: 'operation',
      steps: [{ n: 1, time: 12, action: isPrimary ? '原教程步骤' : '附加教程步骤', frame: 1 }] } } })
  })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  await page.route('**/api/link-jobs/*/step-comments', async (route) => {
    if (route.request().method() === 'POST') {
      await gate
      return route.fulfill({ json: { status: 'empty', message: '原教程评论' } })
    }
    const isPrimary = route.request().url().includes('/primary/')
    return route.fulfill({ json: isPrimary ? { status: 'none' } : { status: 'empty', message: '附加教程评论' } })
  })
  try {
    await openBench(page, '步骤')
    await expect(page.locator('.step-card')).toContainText('原教程步骤')
    await openMore(page, '步骤的更多操作')
    const response = page.waitForResponse((res) => res.url().includes('/primary/step-comments') && res.request().method() === 'POST')
    await page.getByRole('menuitem', { name: /读评论区/ }).click()
    await expect(page.getByText('正在读评论区和弹幕', { exact: true })).toBeVisible()
    await openSource(page, '教程1')
    await openBench(page, '步骤')
    await expect(page.locator('.step-card')).toContainText('附加教程步骤')
    await expect(page.locator('.steps-tab__voices')).toContainText('附加教程评论')
    release()
    await (await response).finished()
    await expect(page.locator('.steps-tab__voices')).toContainText('附加教程评论')
  } finally {
    release()
  }
})

test('five video jobs stay with the current conversation through switching and reopening', async ({ page }, testInfo) => {
  const api = await openPrimary(page)
  api.batch = {}
  let release
  const gate = new Promise((resolve) => { release = resolve })
  await page.route('**/api/link-jobs/multi*/events*', async (route) => {
    await gate
    await route.fallback()
  })

  const imports = () => api.requests.filter(({ path, method }) => path === '/api/link-jobs' && method === 'POST')
  const progress = page.getByRole('region', { name: '来源和解析进度' })
  const completed = progress.locator('.import-activity__source[data-status="done"]')
  const checkAttachedSources = async () => {
    await expect(completed.locator('strong').filter({ hasText: /^教程[1-5]$/ })).toHaveCount(5)
    await expect(sidebar(page).locator('.session-item__open')).toHaveCount(2)
  }

  try {
    await send(page, LINKS.join('\n'))
    await expect.poll(() => imports().map(({ body }) => body.url).sort()).toEqual([...LINKS].sort())
    expect(imports().map(({ body }) => body.session_id)).toEqual(Array(5).fill('primary'))

    await expect(sidebar(page).locator('[data-current]')).toContainText(PRIMARY)
    await expect(page.locator('.msg--assistant .streaming-text').first()).toHaveText('原有回答')
    await expect(progress.locator('.import-activity__source[data-status="reading"]')).toHaveCount(5)

    await conversation(page, SECONDARY).click()
    await expect(page.getByRole('heading', { name: SECONDARY, exact: true })).toBeVisible()
    await expect(progress).toHaveCount(0)
    release()
    await expect.poll(() => [...api.sourceJobs.values()].filter(({ snapshot }) => !snapshot.running).length).toBe(5)

    await conversation(page, PRIMARY).click()
    await expect(sidebar(page).locator('[data-current]')).toContainText(PRIMARY)
    await checkAttachedSources()
    await expect(page.locator('.msg--assistant .streaming-text').first()).toHaveText('原有回答')

    await page.reload()
    await page.locator('.btn--history').click()
    await page.locator('.history .session-item__open', { hasText: PRIMARY }).click()
    await checkAttachedSources()
    await progress.screenshot({ path: testInfo.outputPath('five-sources-after-reopen.png') })
    expect(api.runsSent()).toEqual([])
    expect(api.requests.some(({ path }) => path.startsWith('/api/compare'))).toBe(false)

    await openBench(page, '对照')
    const compare = page.locator('.compare-tab')
    const build = compare.getByRole('button', { name: /对照这|先选/ })
    await expect(build).toBeDisabled()
    await compare.getByRole('checkbox', { name: PRIMARY }).uncheck()
    for (let i = 1; i <= 5; i += 1) {
      await compare.getByRole('checkbox', { name: `教程${i}`, exact: true }).check()
    }
    await expect(build).toHaveText('对照这 5 个教程')
    await build.click()
    await expect(compare.locator('.compare-row')).toHaveCount(2)
    expect(api.compared.ids).toEqual(['multi1', 'multi2', 'multi3', 'multi4', 'multi5'])
    await compare.locator('.compare-row').first().locator('.compare-cell').first().click()
    await expect(page.getByRole('heading', { name: '教程1', exact: true })).toBeVisible()
    await expect(sidebar(page).locator('[data-current]')).toContainText(PRIMARY)
    await expect(page.locator('.msg--assistant .streaming-text').first()).toHaveText('原有回答')
  } finally {
    release()
  }
})

test('an ongoing answer keeps running through switching conversations and shows its final answer when reopened', async ({ page }) => {
  const api = await openPrimary(page)
  const release = api.holdNextRun()
  const question = '请继续理解原教程'
  const stop = page.getByRole('button', { name: '停止', exact: true })

  try {
    await send(page, question)
    await expect(stop).toBeVisible()
    await expect.poll(() => api.runsSent().map(({ question }) => question)).toEqual([question])

    await conversation(page, SECONDARY).click()
    await expect(page.getByRole('heading', { name: SECONDARY, exact: true })).toBeVisible()
    await expect(stop).toHaveCount(0)
    await expect(page.getByText(question, { exact: true })).toHaveCount(0)

    await conversation(page, PRIMARY).click()
    await expect(page.getByRole('heading', { name: PRIMARY, exact: true })).toBeVisible()
    await expect(stop).toBeVisible()
    await expect(page.getByText(question, { exact: true })).toHaveCount(1)
    await expect(page.getByText('已停止', { exact: true })).toHaveCount(0)

    release()
    await expect(page.locator('.msg--assistant .streaming-text').last()).toContainText('会影响部分药物')
    await expect(stop).toHaveCount(0)
    expect(api.runsSent().map(({ video_id }) => video_id)).toEqual(['primary'])
  } finally {
    release()
  }
})

test('explicit Stop only stops the selected conversation', async ({ page }) => {
  const api = await openPrimary(page)
  const releasePrimary = api.holdNextRun()
  const stop = page.getByRole('button', { name: '停止', exact: true })
  let releaseSecondary
  try {
    await send(page, '继续读第一条')
    await expect.poll(() => api.runsSent().map(({ video_id }) => video_id)).toEqual(['primary'])
    await conversation(page, SECONDARY).click()
    await expect(page.getByRole('heading', { name: SECONDARY, exact: true })).toBeVisible()

    releaseSecondary = api.holdNextRun()
    await send(page, '看看第二条')
    await expect.poll(() => api.runsSent().map(({ video_id }) => video_id)).toEqual(['primary', 'secondary'])
    await stop.click()
    await expect(page.getByText('已停止', { exact: true })).toBeVisible()

    await conversation(page, PRIMARY).click()
    await expect(stop).toBeVisible()
    await expect(page.getByText('已停止', { exact: true })).toHaveCount(0)
    releasePrimary()
    await expect(page.locator('.msg--assistant .streaming-text').last()).toContainText('会影响部分药物')
    await expect(stop).toHaveCount(0)
  } finally {
    releasePrimary()
    releaseSecondary?.()
  }
})

test('a question submitted with five links persists once with five answers even when the runs finish in the background', async ({ page }, testInfo) => {
  const api = await openPrimary(page)
  api.batch = {}
  const question = '分别总结这五段视频'
  const submitted = []
  const resolving = []
  let releaseImports
  let releaseAgents
  const importGate = new Promise((resolve) => { releaseImports = resolve })
  const agentGate = new Promise((resolve) => { releaseAgents = resolve })
  await page.route('**/api/link-jobs', async (route) => {
    resolving.push(route.request().postDataJSON().url)
    await importGate
    await route.fallback()
  })
  await page.route('**/api/agent/runs', async (route) => {
    const body = route.request().postDataJSON()
    if (body.question === question) {
      submitted.push(body)
      await agentGate
    }
    await route.fallback()
  })

  const assertAnswers = async () => {
    await expect(page.locator('.msg--user .bubble__text', { hasText: question })).toHaveCount(1)
    await expect(page.locator('.chat__answer-source', { hasText: /^教程[1-5]$/ })).toHaveCount(5)
    await expect(page.locator('.msg--assistant .streaming-text', { hasText: '会影响部分药物' })).toHaveCount(5)
    await expect(page.getByText('已停止', { exact: true })).toHaveCount(0)
  }

  try {
    await send(page, [...LINKS, question].join('\n'))
    await expect.poll(() => [...resolving].sort()).toEqual([...LINKS].sort())
    await conversation(page, SECONDARY).click()
    await expect(page.getByRole('heading', { name: SECONDARY, exact: true })).toBeVisible()
    expect(submitted).toEqual([])
    releaseImports()

    await expect.poll(() => submitted.map(({ video_id }) => video_id).sort()).toEqual(['multi1', 'multi2', 'multi3', 'multi4', 'multi5'])
    expect(submitted.every(({ session_id }) => session_id === 'primary')).toBe(true)
    expect(new Set(submitted.map(({ turn_id }) => turn_id)).size).toBe(1)
    expect(submitted[0].turn_id).toBeTruthy()
    expect(submitted.map(({ source_order }) => source_order).sort()).toEqual([0, 1, 2, 3, 4])
    await expect(page.getByText(question, { exact: true })).toHaveCount(0)
    releaseAgents()

    await expect.poll(() => api.sessions.find(({ summary }) => summary.id === 'primary').detail.messages
      .filter((message) => message.role === 'assistant' && message.turn_id === submitted[0].turn_id).length).toBe(5)
    await conversation(page, PRIMARY).click()
    await assertAnswers()
    await page.reload()
    await page.locator('.btn--history').click()
    await page.locator('.history .session-item__open', { hasText: PRIMARY }).click()
    await assertAnswers()
    await page.screenshot({ path: testInfo.outputPath('grouped-answer-after-reload.png') })
  } finally {
    releaseImports()
    releaseAgents()
  }
})

test('a single conversation can upload and parse a new local video into its sources', async ({ page }) => {
  const api = await openPrimary(page)
  await expect(page.locator('.composer').getByRole('button', { name: '加视频' })).toBeVisible()
  await page.locator('.composer input[type=file]').setInputFiles({
    name: '新补充教程.mp4',
    mimeType: 'video/mp4',
    buffer: Buffer.from('fake-mp4-content'),
  })
  const row = page.locator('.import-activity__source', { hasText: '新补充教程' })
  await expect(row).toContainText('解析完成')
  await openSource(page, '新补充教程')
  await expect(sidebar(page).locator('[data-current]')).toContainText(PRIMARY)
  expect(api.requests.some(({ method, path }) => method === 'POST' && path === '/api/videos')).toBe(true)
})

test('pasting a new video link with a screenshot attachment parses the link and asks with that screenshot', async ({ page }) => {
  const api = await openPrimary(page)
  api.batch = {}
  await page.locator('.composer input[type=file]').setInputFiles({
    name: 'shot.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
  })
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  await send(page, `帮我在这段新视频里找这个界面 ${LINKS[0]}`)
  await expect(page.locator('.import-activity__source', { hasText: '教程1' })).toContainText('解析完成')
  await expect.poll(() => api.runsSent()).toMatchObject([{
    video_id: 'multi1',
    session_id: 'primary',
    question: '帮我在这段新视频里找这个界面',
    images: ['a00000000001'],
  }])
})
