import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

// Suggested questions as pills above the input (backend modules/composer/suggest.py writes them for the video),
// pictures attached to a question, and the grey Tab completion while typing.
const LINK = 'https://www.bilibili.com/video/BV1TEST00001'

async function chat(page, setup) {
  const mock = new MockApi(page)
  setup?.(mock)
  await mock.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await expect(page.locator('.composer__input')).toBeVisible()
  return mock
}

const TAILORED = { status: 'done', questions: [
  { question: '数据透视表是在哪一步改成表格形式的？', kind: 'tutorial', label: '教程操作', hint: '找到关键操作' },
  { question: '去掉分类汇总后为什么还要去掉总计？', kind: 'tutorial', label: '教程操作', hint: '弄清这样做的原因' },
  { question: '视频里一共用了哪几个设置？', kind: 'content', label: '视频内容', hint: '列出全部步骤' },
] }

test('suggestions: desktop starters are tailored and disappear when the conversation begins', async ({ page }) => {
  const mock = await chat(page, (m) => { m.suggestions = TAILORED })
  await expect(page.locator('.chat-task')).toHaveCount(0) // no big cards any more
  const pills = page.locator('.composer__pill:not(.composer__pill--stuck)')
  await expect(pills).toHaveCount(3)
  await page.locator('.composer__input').fill('x')
  await expect(pills).toHaveCount(0)
  await page.locator('.composer__input').fill('')
  await expect(pills.first()).toHaveText('数据透视表是在哪一步改成表格形式的？')
  await pills.first().click()
  await expect.poll(() => mock.explicitRunsSent()[0]?.question).toBe('数据透视表是在哪一步改成表格形式的？')
  await expect(page.locator('.msg--assistant .streaming-text').last()).toBeVisible()
  await expect(pills).toHaveCount(0)
  await expect(page.locator('.composer__pill--stuck')).toHaveCount(0)
})

test('suggestions: without written ones the general questions show as pills', async ({ page }) => {
  await chat(page)
  await expect(page.locator('.composer__pill:not(.composer__pill--stuck)')).toHaveCount(3)
  await expect(page.locator('.composer__pill').first()).toHaveText(/卡住了？发截图/) // a tutorial's own question leads
})

test('a picture rides with the question; alone it asks where one is stuck', async ({ page }) => {
  const mock = await chat(page)
  const picker = page.waitForEvent('filechooser')
  await page.locator('.composer__pill--stuck').click() // the lead pill opens the picture picker
  await (await picker).setFiles({ name: 'shot.png', mimeType: 'image/png', buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') })
  await expect(page.locator('.image-chip')).toHaveAttribute('data-state', 'ready')
  await expect(page.locator('.composer__pill--stuck')).toHaveCount(0)
  await page.locator('.composer button[aria-label="发送"]').click()
  await expect.poll(() => mock.explicitRunsSent()[0]?.images).toEqual(['a00000000001'])
  expect(mock.explicitRunsSent()[0].question).toContain('卡在这一步')
  await expect(page.locator('.msg--user .attach-thumb--mine')).toHaveCount(1)
  const image = page.locator('.msg--user .attach-thumb--mine img')
  await expect.poll(() => image.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true)
  await expect(page.locator('.image-chip')).toHaveCount(0)
})

test('saved screenshots still load when the conversation is reopened', async ({ page }) => {
  await chat(page, (mock) => mock.addSession('shot1', {
    title: '带截图的会话',
    messages: [
      { role: 'user', content: '这一步怎么做？', frames: [], images: [{ id: 'a00000000001', url: '/api/link-jobs/shot1/attachments/a00000000001.jpg' }] },
      { role: 'assistant', content: '打开设置。', status: 'done', events: [] },
    ],
  }))
  await page.locator('.desktop-sidebar .session-item', { hasText: '带截图的会话' }).locator('.session-item__open').click()
  const image = page.locator('.msg--user .attach-thumb--mine img')
  await expect(image).toHaveCount(1)
  await expect.poll(() => image.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true)
})

test('desktop: grey completion after the caret, Tab takes it', async ({ page }) => {
  await chat(page, (m) => { m.suggestions = TAILORED; m.completion = '是怎么加的？' })
  const input = page.locator('.composer__input')
  await input.fill('数据透视')
  await expect(page.locator('.composer__ghost-rest')).toHaveText('表是在哪一步改成表格形式的？') // a known question: no request
  await input.press('Tab')
  await expect(input).toHaveValue('数据透视表是在哪一步改成表格形式的？')
  await input.fill('字幕')
  await expect(page.locator('.composer__ghost-rest')).toHaveText('是怎么加的？') // asked the model
  await input.press('Escape')
  await expect(page.locator('.composer__ghost')).toHaveCount(0)
})
