import { expect, test } from '@playwright/test'
import { COMMANDS } from '../src/lib/commands.js'
import { MockApi } from './mock-api.js'

const link = 'https://www.bilibili.com/video/BV1TEST00001'
const home = page => page.locator('#import-question')
const card = page => page.locator('.chat__thread .source-player[data-expression]')
const imports = api => api.requests.filter(r => r.method === 'POST' && r.path === '/api/link-jobs')
const menu = page => page.getByRole('listbox', { name: '常用任务' })
const menuButton = page => page.getByRole('button', { name: '常用任务', exact: true })

async function setup(page) {
  const api = new MockApi(page)
  api.source = { state: 'original', label: '平台原片' }
  api.addSession('existing', { title: '已解析的视频' })
  await api.install()
  await page.goto('/')
  await expect(home(page)).toBeVisible()
  return api
}
async function chat(page) {
  const api = await setup(page)
  await page.locator('.btn--history:visible').first().click()
  await page.locator('.history .session-item__open', { hasText: '已解析的视频' }).click()
  await expect(page.locator('.composer__input')).toBeVisible()
  return api
}
async function paste(input, text) {
  await input.evaluate((el, value) => {
    const data = new DataTransfer()
    data.setData('text/plain', value)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, text)
}

for (const key of ['反诈识别', '抄作业']) {
  for (const [variant, text] of [
    ['full-width', '／ ' + key + '：处理视频 ' + link],
    ['spaces', '请使用 ' + key + ' 技能 ' + link],
    ['punctuation', link + '，/' + key],
    ['explicit verb and command noun', '请执行命令 /' + key + ' ' + link],
  ]) {
    test('COMPAT-02 · paste preserves retired input and blocks import · ' + key + ' ' + variant, async ({ page }) => {
      const api = await setup(page)
      await paste(home(page), text)
      await expect(home(page)).toHaveValue(new RegExp(key))
      await page.locator('.home-composer__send').click()
      await expect(page.getByRole('alert').filter({ hasText: '已下线' })).toBeVisible()
      expect(api.runsSent()).toEqual([])
      expect(api.requests.filter(r => r.method === 'POST' && /^\/api\/(links|videos|link-jobs|uploads)/.test(r.path))).toEqual([])
    })
  }

  test('COMPAT-02 · retired requests in appended links cannot become agent calls · ' + key, async ({ page }) => {
    const api = await chat(page)
    for (const text of [link + '；／' + key, '请执行 /' + key + '：只看前半段', link + ' 帮我执行 ／' + key,
      '请执行以下命令：/' + key + ' ' + link, '/总结 /' + key]) {
      await send(page, text)
      await expect(page.getByRole('alert').filter({ hasText: '已下线' })).toBeVisible()
      await expect(page.locator('.composer__input')).toHaveValue(text)
    }
    expect(api.runsSent()).toEqual([])
    expect(api.requests.filter(r => r.method === 'POST' && /^\/api\/(links|videos|link-jobs|uploads)/.test(r.path))).toEqual([])
  })
}
async function send(page, question) {
  const input = page.locator('.composer__input')
  await input.fill(question)
  await input.press('Enter')
}

for (const phrase of ['只在本机上处理', '不要把视频发给云端', '不要访问网络，复述原话']) {
  test('SCOPE-06 · a pasted permission before a URL is kept · ' + phrase, async ({ page }) => {
    const api = await setup(page)
    await paste(home(page), phrase + ' ' + link)
    await expect(home(page)).toHaveValue(phrase, { timeout: 2000 })
    await home(page).press('Enter')
    if (phrase.startsWith('不要访问网络')) {
      await expect.poll(() => api.runsSent()).toMatchObject([{ question: phrase, web: false, papers: false }])
      return
    }
    await expect(page.getByRole('alert').filter({ hasText: '仅本机' })).toBeVisible()
    expect(api.requests.filter(r => r.method === 'POST' && /^\/api\/(links|videos|link-jobs|uploads|agent)/.test(r.path))).toEqual([])
  })
}

const locateQuestion = '请核实这辆车在视频里第几秒出现'
test('SOURCE-04 / SCOPE-01 · wait for the selected video and reuse just one attachment', async ({ page }) => {
  const api = await setup(page)
  api.source.screenshot_review = true
  api.batch = {}
  await home(page).fill([link, link.replace(/1$/, '2'), locateQuestion].join('\n'))
  await page.locator('.import-slide input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
  await home(page).press('Enter')
  const picker = page.getByRole('group', { name: '选择任务视频' })
  await expect(picker).toBeVisible()
  expect(api.runsSent()).toEqual([])
  await picker.getByRole('button', { name: '教程2' }).click()
  await expect.poll(() => api.runsSent()).toMatchObject([
    { session_id: 'multi1', video_id: 'multi2', images: [expect.any(String)], review: {}, web: false, papers: false },
  ])
  await expect(picker).toHaveCount(0)
  expect(api.requests.filter(r => r.method === 'POST' && r.path.endsWith('/attachments'))).toHaveLength(1)
  expect(api.runsSent()[0].command).toBeUndefined()
})

for (const mode of ['lookup', 'dismiss', 'select']) {
  test('SCOPE-01 / ROUTE-25 · import with a screenshot · ' + mode, async ({ page }) => {
    const api = await setup(page)
    api.source.screenshot_review = true
    api.batch = {}
    const multi = mode !== 'lookup'
    await home(page).fill([link, multi && link.replace(/1$/, '2'), locateQuestion].filter(Boolean).join('\n'))
    await page.locator('.import-slide input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
    if (mode === 'select') {
      await menuButton(page).click()
      await menu(page).getByRole('option', { name: /总结/ }).click()
      await expect(page.locator('#import-link-hint')).not.toContainText('截图定位')
    } else {
      await expect(page.locator('#import-link-hint')).toContainText('自动匹配 · 截图定位', { timeout: 2000 })
      if (mode === 'dismiss') {
        await page.getByRole('button', { name: '取消自动匹配' }).click()
        await expect(page.locator('#import-link-hint')).toContainText('本轮普通问答')
      }
    }
    await home(page).press('Enter')
    await expect.poll(() => api.runsSent().length, { timeout: 4500 }).toBe(multi ? 2 : 1)
    await expect(page.getByRole('group', { name: '选择任务视频' })).toHaveCount(0)
    for (const request of api.runsSent()) {
      expect(request).toMatchObject({ question: locateQuestion, web: false, papers: false, images: [expect.any(String)] })
      expect(request.command).toBe(mode === 'select' ? '总结' : undefined)
      expect(request.review).toEqual(mode === 'lookup' ? {} : undefined)
      expect(request.skip_match).toBe(mode === 'dismiss' ? true : undefined)
    }
    if (mode === 'lookup') {
      const retry = page.getByRole('button', { name: '重新回答', exact: true }).first()
      await expect(retry).toHaveAttribute('title', '重新回答 · 截图定位')
      await retry.click()
      await expect.poll(() => api.runsSent().length).toBe(2)
      const second = api.runsSent()[1]
      expect(second).toMatchObject({ question: locateQuestion, web: false, papers: false, review: {},
        video_id: api.runsSent()[0].video_id, images: api.runsSent()[0].images })
      expect(second.command).toBeUndefined()
    }
  })
}

for (const width of [320, 390, 728, 1440]) {
  test('home task menu keeps the first and last choices reachable with attachments at ' + width + 'px', async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 320 ? 640 : width === 1440 ? 960 : 844 })
    const api = await setup(page)
    api.source.screenshot_review = true
    api.batch = {}
    await home(page).fill([link, link.replace(/1$/, '2'), locateQuestion].join('\n'))
    await page.locator('.import-slide input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
    await expect(page.locator('#import-link-hint')).toContainText('自动匹配 · 截图定位')
    const draft = await home(page).inputValue()
    const choices = menu(page).getByRole('option')
    for (const [option, key] of [[choices.first(), '总结'], [choices.last(), 'GIF']]) {
      await menuButton(page).click()
      await expect(option).toContainText('/' + key)
      if (key === 'GIF') await option.scrollIntoViewIfNeeded()
      const button = option.getByRole('button')
      // A translucent header can intercept a fully visible option. Check both edges as well as the click point.
      await expect.poll(() => button.evaluate(el => {
        const { x, y, width, height } = el.getBoundingClientRect()
        return [2, height / 2, height - 2].every(dy => el.contains(document.elementFromPoint(x + width / 2, y + dy)))
      })).toBe(true)
      if (width <= 760) await expect.poll(async () => (await button.boundingBox()).height).toBeGreaterThanOrEqual(44)
      if (process.env.AGENT_QA_DIR) {
        await page.screenshot({ path: process.env.AGENT_QA_DIR + '/' + info.project.name + '-picker-' + width + '-' + key + '.png' })
      }
      await option.click()
      await expect(page.locator('.import-slide .composer__command')).toHaveAttribute('data-command', key)
      await expect(home(page)).toHaveValue(draft)
      await expect(page.locator('.home-composer__attachment')).toHaveCount(3)
    }
    expect(imports(api)).toHaveLength(0)
    expect(api.runsSent()).toEqual([])
  })
}

test.describe('short touch viewport', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 568 } })

  test('tapping the home task menu again after scrolling keeps the tap above bottom navigation', async ({ page }) => {
    await setup(page)
    await home(page).fill([link, link.replace(/1$/, '2'), locateQuestion].join('\n'))
    await page.locator('.import-slide input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
    await menuButton(page).tap()
    await menu(page).getByRole('option', { name: /总结/ }).tap()
    await expect(home(page)).toBeFocused()
    await page.evaluate(() => window.scrollTo(0, 0))
    await menuButton(page).tap()
    await expect(menu(page)).toBeVisible()
    await menu(page).getByRole('option', { name: /GIF/ }).tap()
    await expect(page.locator('.import-slide .composer__command')).toHaveAttribute('data-command', 'GIF')
    await expect(page.locator('.home-composer__attachment')).toHaveCount(3)
  })
})

test('home and lobby share all available commands with chat, retaining attached links and existing text', async ({ page }) => {
  const api = await setup(page)
  expect(COMMANDS).toHaveLength(11)
  await menuButton(page).click()
  await expect(menu(page).locator('.slash-menu__key')).toHaveText(COMMANDS.map(c => '/' + c.key))
  await home(page).press('Escape')
  await expect(menu(page)).toBeHidden()
  await home(page).fill(link + ' /时')
  await home(page).dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  await expect(menu(page)).toBeVisible()
  await home(page).press('Tab')
  await expect(home(page)).toHaveValue('')
  await expect(page.locator('.import-slide .composer__command')).toHaveAttribute('data-command', '时间线')
  await expect(page.locator('.home-composer__attachment')).toHaveCount(1)
  await home(page).fill('只关注后半段')
  await menuButton(page).click()
  await menu(page).getByRole('option', { name: /总结/ }).click()
  await page.getByRole('button', { name: '查看指令' }).click()
  await expect(page.locator('.composer__instruction')).toContainText('总结这个视频')
  await expect(home(page)).toHaveValue('只关注后半段')
  await page.getByRole('button', { name: '移除任务' }).click()
  await expect(home(page)).toHaveValue('只关注后半段')
  await page.locator('.btn--history:visible').first().click()
  await page.locator('.history .session-item__open', { hasText: '已解析的视频' }).click()
  await expect(page.locator('.topbar__title:visible').first()).toHaveText('已解析的视频')
  const more = page.getByRole('button', { name: '更多操作', exact: true })
  if (await more.isVisible()) {
    await more.click()
    await page.getByRole('menuitem', { name: '快捷搜索' }).click()
    const palette = page.getByRole('dialog', { name: '全局快捷搜索' })
    await palette.getByRole('combobox').fill('新建分析任务')
    await palette.getByRole('option', { name: /新建分析任务/ }).click()
  } else {
    await page.getByRole('button', { name: '新会话', exact: true }).click()
  }
  const lobby = page.getByRole('region', { name: '新会话素材' })
  await expect(lobby).toBeVisible()
  await lobby.getByRole('button', { name: '常用任务' }).click()
  await expect(menu(page).getByRole('option')).toHaveCount(COMMANDS.length)
  await menu(page).getByRole('option').last().click()
  await expect(lobby.locator('.composer__command')).toHaveAttribute('data-command', 'GIF')
  expect(imports(api)).toHaveLength(0)
})

test('home command with no supplement runs once instead of generating a default overview', async ({ page }) => {
  const api = await setup(page)
  await home(page).fill('/')
  await home(page).press('ArrowDown')
  await home(page).press('Enter')
  await expect(page.locator('.composer__command')).toHaveAttribute('data-command', '时间线')
  await paste(home(page), '【帮我总结一下这条视频】 - 哔哩哔哩 ' + link)
  await expect(home(page)).toHaveValue('')
  await home(page).press('Enter')
  await expect(page.locator('.msg--assistant .msg-footer')).toHaveCount(1)
  expect(api.runsSent()).toMatchObject([{ command: '时间线', question: '' }])
  await expect(page.locator('.msg--user .message-command')).toHaveAttribute('data-command', '时间线')
  await expect(page.locator('.msg--user .bubble__text')).toHaveCount(0)
  expect(imports(api)).toHaveLength(1)
})
for (const text of ['分析这个人的表情', '/表情分析 00:02']) {
  test('paste link and first request together · ' + text, async ({ page }) => {
    const api = await setup(page)
    await paste(home(page), link + '\n' + text)
    await expect(home(page)).toHaveValue(text)
    await home(page).press('Enter')
    await expect(card(page).locator('video')).toHaveCount(1)
    await expect(page.locator('.msg--user .bubble__text')).toHaveText(text.startsWith('/') ? '00:02' : text)
    expect(imports(api)).toHaveLength(1)
    expect(api.runsSent()).toEqual([])
  })
}

test('natural and explicit expression requests run the same tool on the existing video, even during a reply', async ({ page }) => {
  const api = await chat(page)
  const release = api.holdNextRun()
  try {
    await send(page, '讲了什么')
    await expect.poll(() => api.heldRuns.size).toBe(1)
    await send(page, '分析这个人的表情')
    await expect(card(page)).toHaveCount(1)
    const user = page.locator('.msg--user').last()
    await expect(user.locator('.message-command')).toContainText('自动匹配')
    await expect(user.locator('.bubble__text')).toHaveText('分析这个人的表情')
    await expect(user).not.toContainText('补充问题')
    await send(page, '/表情分析 00:02')
    await expect(card(page)).toHaveCount(1)
    await expect.poll(() => card(page).locator('video').evaluate(v => v.currentTime)).toBeGreaterThanOrEqual(2)
    expect(api.runsSent()).toHaveLength(1)
    expect(imports(api)).toEqual([])
  } finally { release() }
})

const remote = {
  总结: '帮我概括下这个视频的主要内容',
  时间线: '按时间顺序列出关键事件',
  卡点: '我跟着做卡住了，下一步点哪里？',
  出题: '帮我出三道选择题',
  科普核查: '这段科普的说法靠谱吗？',
  核实: '核实下这个说法，给出来源',
  论文: '找几篇关于表情识别的论文',
  细看: '仔细看看 00:20 的画面',
  慢放: '逐帧看一下 00:05 到 00:07 的动作',
}
test('each server task sends a single command with original words, quiz counts, and existing switch settings', async ({ page }) => {
  const api = await chat(page)
  const count = Object.keys(remote).length
  expect(count + 2).toBe(COMMANDS.length)
  const tools = page.getByRole('button', { name: '更多工具' })
  if (await tools.isVisible()) {
    await tools.click()
    const web = page.getByRole('menuitemcheckbox', { name: /联网/ })
    await web.click()
    await expect(web).not.toBeChecked()
    await tools.click()
  } else {
    await page.locator('.chip-btn', { hasText: '联网' }).click()
  }
  for (const [command, question] of Object.entries(remote)) {
    await send(page, question)
    await expect(page.locator('.msg--user .message-command').last()).toHaveAttribute('data-command', command)
    await expect(page.locator('.composer__send')).toBeVisible()
    expect(api.runsSent().at(-1)).toMatchObject({
      question, command, web: false, papers: true, video_id: 'existing',
      ...(command === '出题' ? { question_count: 3 } : {}),
    })
  }
  expect(api.runsSent()).toHaveLength(count)
  expect(imports(api)).toHaveLength(0)
})

test('a normal question remains normal and a manual choice overrides a conflicting natural request', async ({ page }) => {
  const api = await chat(page)
  await send(page, '教我怎么做人脸表情识别')
  await expect(page.locator('.msg-footer')).toHaveCount(1)
  expect(api.runsSent()[0].command).toBeUndefined()
  await menuButton(page).click()
  await menu(page).getByRole('option', { name: /总结/ }).click()
  await send(page, '分析这个人的表情')
  await expect(page.locator('.msg-footer')).toHaveCount(2)
  expect(api.runsSent()[1]).toMatchObject({ command: '总结', question: '分析这个人的表情' })
  await send(page, '/慢放 00:10 到 00:13')
  await expect(page.locator('.msg-footer')).toHaveCount(3)
  expect(api.runsSent()[2]).toMatchObject({ command: '慢放', question: '00:10 到 00:13' })
  await expect(card(page)).toHaveCount(0)
})

test('an imported GIF request opens the clip editor and preserves the written interval', async ({ page }) => {
  const api = await setup(page)
  await paste(home(page), '把 00:05 到 00:08 做成表情包 GIF ' + link)
  await home(page).press('Enter')
  await expect(page.locator('.clip-studio')).toBeVisible()
  await expect(page.locator('.msg--user .message-command')).toHaveAttribute('data-command', 'GIF')
  await expect.poll(() => api.studios).toMatchObject([{ text: '把 00:05 到 00:08 做成表情包 GIF', start: 5, end: 8, format: 'gif' }])
  expect(api.runsSent()).toEqual([])
  expect(imports(api)).toHaveLength(1)
})
test('an additional source with an intent uses the new source once, preserving task and words', async ({ page }) => {
  const api = await chat(page)
  api.batch = {}
  await send(page, link + ' 找几篇相关论文')
  await expect.poll(() => api.runsSent()).toMatchObject([{ command: '论文', question: '找几篇相关论文', video_id: 'multi1' }])
  expect(imports(api)).toHaveLength(1)
})

test('a pasted time range supplements a chosen task and an ordinary question stays in the draft', async ({ page }) => {
  const api = await setup(page)
  await paste(home(page), link + '\n他为什么笑了')
  await expect(home(page)).toHaveValue('他为什么笑了')
  await expect(page.locator('#import-link-hint')).toBeHidden()
  await home(page).fill('')
  await menuButton(page).click()
  await menu(page).getByRole('option', { name: /慢放/ }).click()
  await paste(home(page), link + ' 00:05 到 00:08')
  await expect(home(page)).toHaveValue('00:05 到 00:08')
  await home(page).press('Enter')
  await expect.poll(() => api.runsSent()).toMatchObject([{ command: '慢放', question: '00:05 到 00:08' }])
  expect(imports(api)).toHaveLength(1)
})

test('a topic does not replace the requested tool and feature questions stay in chat', async ({ page }) => {
  const api = await chat(page)
  for (const question of ['帮我搜一下表情包相关的论文', '找几篇关于出题策略的论文', '支持表情分析吗？']) {
    await send(page, question)
    await expect(page.locator('.composer__send')).toBeVisible()
    await expect(page.locator('.msg--user .bubble__text').last()).toHaveText(question)
  }
  expect(api.runsSent().map(r => r.command)).toEqual(['论文', '论文', undefined])
  await expect(card(page)).toHaveCount(0)
  await expect(page.locator('.clip-studio')).toHaveCount(0)
})

for (const width of [320, 390]) {
  test('touch home picker fits and starts the selected local player at ' + width + 'px', async ({ browser }) => {
    const page = await browser.newPage({ viewport: { width, height: width === 320 ? 640 : 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' })
    try {
      const api = await setup(page)
      await paste(home(page), link)
      const toolbar = page.locator('.home-composer__toolbar')
      expect(await toolbar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      await menuButton(page).tap()
      const bounds = await menu(page).boundingBox()
      expect(bounds.y).toBeGreaterThanOrEqual(0)
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(page.viewportSize().height)
      await menu(page).getByRole('option', { name: /表情分析/ }).tap()
      await expect(page.locator('.home-composer__attachment')).toHaveCount(1)
      await page.getByRole('button', { name: '解析链接', exact: true }).tap()
      await expect(card(page)).toHaveCount(1)
      const input = page.locator('.composer__input')
      await input.fill('找几篇关于出题策略的论文')
      await expect(page.locator('.composer__match')).toHaveText('自动匹配 · 论文')
      await expect(page.locator('.composer__match')).toBeInViewport()
      await input.fill('这个工具支持表情分析吗？')
      await expect(page.locator('.composer__match')).toHaveCount(0)
      expect(api.runsSent()).toEqual([])
      expect(imports(api)).toHaveLength(1)
    } finally { await page.close() }
  })
}

for (const [question, command] of [['分析这个人的表情', null], ['制作一张 GIF', null], ['帮我出 4 道选择题', '出题']]) {
  test('background import keeps the intended task · ' + question, async ({ page }) => {
    const api = await setup(page)
    let release
    const gate = new Promise(resolve => { release = resolve })
    await page.route('**/api/link-jobs', async route => {
      await gate
      await route.fallback()
    })
    await home(page).fill(link + ' ' + question)
    await home(page).press('Enter')
    await expect(page.locator('.import-activity__source')).toContainText('解析链接')
    await page.getByRole('button', { name: '首页', exact: true }).click()
    await expect(home(page)).toBeVisible()
    const created = page.waitForResponse(r => r.url().endsWith('/api/link-jobs'))
    release()
    await created
    await expect.poll(() => api.requests.some(r => r.path === '/api/link-jobs/job1/events')).toBeTruthy()
    if (command) {
      await expect.poll(() => api.runsSent()).toMatchObject([{ command, question, question_count: 4 }])
    } else {
      await page.waitForLoadState('networkidle')
      expect(api.runsSent()).toEqual([])
      await expect(card(page)).toHaveCount(0)
    }
    expect(imports(api)).toHaveLength(1)
  })
}

test('a video file uses the same natural first request, including the specified start time', async ({ page }) => {
  const api = await setup(page)
  await home(page).fill('从 00:02 开始分析她的表情')
  await page.locator('.import-slide input[type=file]').setInputFiles('e2e/fixtures/tears-of-steel.mp4')
  await home(page).press('Enter')
  await expect(card(page).locator('video')).toHaveAttribute('src', /\/upload1\/media$/)
  await expect.poll(() => card(page).locator('video').evaluate(v => v.currentTime)).toBeGreaterThanOrEqual(2)
  expect(api.runsSent()).toEqual([])
  expect(imports(api)).toEqual([])
})

test('a screenshot is an image question, not a new request to play the whole video', async ({ page }) => {
  const api = await chat(page)
  const question = '分析这个人的表情'
  await page.locator('.composer__input').fill(question)
  await page.locator('.composer input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  await page.locator('.composer__input').press('Enter')
  await expect.poll(() => api.runsSent()).toMatchObject([{ question, images: [expect.any(String)] }])
  expect(api.runsSent()[0].command).toBeUndefined()
  await expect(card(page)).toHaveCount(0)
})

test('home picture imports clear incompatible tasks and retain normal image questions', async ({ page }) => {
  const api = await setup(page)
  await menuButton(page).click()
  await menu(page).getByRole('option', { name: /表情分析/ }).click()
  await page.locator('.import-slide input[type=file]').setInputFiles('e2e/fixtures/frame.jpg')
  await expect(page.locator('.composer__command')).toHaveCount(0)
  await menuButton(page).click()
  await expect(menu(page).getByRole('option', { name: /表情分析|出题|GIF/ })).toHaveCount(0)
  await home(page).fill('分析这个人的表情')
  await home(page).press('Enter')
  await expect.poll(() => api.runsSent()).toMatchObject([{ question: '分析这个人的表情' }])
  expect(api.runsSent()[0].command).toBeUndefined()
  await expect(card(page)).toHaveCount(0)
})
