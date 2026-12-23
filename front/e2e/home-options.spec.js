import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

const LINK = 'https://www.bilibili.com/video/BV1TEST00001'
const SHORT = 'https://b23.tv/demo01'

function paste(locator, text) {
  return locator.evaluate((element, value) => {
    const data = new DataTransfer()
    data.setData('text/plain', value)
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, text)
}

test('home: pasted links are removable platform labels until the draft is sent', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  const input = page.getByRole('textbox', { name: '视频链接或问题' })
  await input.fill('第三步点哪个按钮？')
  await paste(input, `【教程】${LINK}`)
  await paste(input, SHORT)
  await paste(input, LINK)
  const attachments = page.getByRole('list', { name: '已添加内容' })
  await expect(attachments.getByRole('listitem')).toHaveCount(2)
  await expect(attachments).toContainText('B 站链接')
  await expect(input).toHaveValue('第三步点哪个按钮？')
  expect(mock.requests.filter(r => r.method === 'POST' && r.path === '/api/link-jobs')).toHaveLength(0)
  await attachments.getByRole('button', { name: '移除B 站链接 2' }).click()
  await expect(input).toBeFocused()
  await expect(attachments.getByRole('listitem')).toHaveCount(1)
  await input.press('Enter')
  await expect(page.locator('.chat-shell')).toBeVisible()
  expect(mock.requests.filter(r => r.method === 'POST' && r.path === '/api/link-jobs')).toHaveLength(1)
})

test('home: the empty line shows what can be asked, rests while it has the focus, and → takes the request', async ({ page }) => {
  await new MockApi(page).install()
  await page.goto('/')
  const input = page.getByRole('textbox', { name: '视频链接或问题' })
  const reel = page.locator('.import-slide .term__reel')
  await expect(reel).toHaveText('粘贴视频链接，或写下问题')
  await expect(reel).toHaveText('寻物白色玻璃杯藏在哪几秒？', { timeout: 10_000 })
  await input.focus()
  await page.waitForTimeout(3000) // longer than a request stands
  await expect(reel).toHaveText('寻物白色玻璃杯藏在哪几秒？')
  await input.press('ArrowRight')
  await expect(input).toHaveValue('白色玻璃杯藏在哪几秒？')
  await expect(reel).toHaveCount(0)
  await input.fill('')
  await expect(reel).toHaveCount(1)
})

test('home: newlines and IME confirmation do not send the draft', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  const input = page.getByRole('textbox', { name: '视频链接或问题' })
  await paste(input, LINK)
  await input.fill('手机上的问题')
  await input.evaluate(el => el.setSelectionRange(el.value.length, el.value.length))
  await input.press('Shift+Enter')
  await input.press('a')
  await expect(input).toHaveValue('手机上的问题\na')
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  expect(mock.requests.filter(r => r.method === 'POST' && r.path === '/api/link-jobs')).toHaveLength(0)
  await expect(page.locator('.import-slide')).toBeVisible()
})

test('home: typed links and ordinary questions share the input', async ({ page }) => {
  await new MockApi(page).install()
  await page.goto('/')
  const input = page.getByRole('textbox', { name: '视频链接或问题' })
  await input.fill('我的问题还没写完')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await input.fill(LINK)
  await expect(page.getByRole('list', { name: '已添加内容' })).toContainText('B 站链接')
  await page.getByRole('button', { name: '移除B 站链接' }).click()
  await expect(input).toBeEmpty()
})

test('home: sampling opens in a modal without resizing the composer', async ({ page }) => {
  await new MockApi(page).install()
  await page.goto('/')
  const box = page.locator('.home-composer__box')
  const control = box.getByRole('button', { name: /解析设置/ })
  const before = await box.boundingBox()
  await control.click()
  const dialog = page.getByRole('dialog', { name: '视频解析设置' })
  await expect(dialog).toBeVisible()
  expect(await dialog.evaluate(element => element.matches(':modal'))).toBe(true)
  expect(await box.boundingBox()).toEqual(before)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(control).toBeFocused()
})

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

test('home: link and question screenshot can be submitted together in either order', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  const input = page.getByRole('textbox', { name: '视频链接或问题' })
  const attachments = page.getByRole('list', { name: '已添加内容' })

  // Upload a screenshot first, then paste a video link: screenshot stays attached as 提问截图 1.
  await page.locator('.home-composer__box input[type=file]').setInputFiles({
    name: 'stuck.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  })
  await expect(attachments).toContainText('1 张图片')
  await paste(input, LINK)
  await expect(attachments).toContainText('B 站链接')
  await expect(attachments).toContainText('提问截图 1')

  // Adding a second screenshot appends instead of clearing the link.
  await page.locator('.home-composer__box input[type=file]').setInputFiles({
    name: 'detail.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  })
  await expect(attachments).toContainText('提问截图 2')
  await attachments.getByRole('button', { name: '移除提问截图 2' }).click()
  await expect(attachments).not.toContainText('提问截图 2')

  await input.fill('帮我看看这张图在视频哪一步')
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.chat-shell')).toBeVisible()
  await expect.poll(() => mock.runsSent()).toMatchObject([{
    video_id: 'job1',
    question: '帮我看看这张图在视频哪一步',
    images: ['a00000000001'],
  }])
})

test('home: link with screenshot and no text uses the default stuck prompt', async ({ page }) => {
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  const input = page.getByRole('textbox', { name: '视频链接或问题' })
  await paste(input, LINK)
  await page.locator('.home-composer__box input[type=file]').setInputFiles({
    name: 'stuck.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  })
  await expect(page.getByRole('list', { name: '已添加内容' })).toContainText('提问截图 1')
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.chat-shell')).toBeVisible()
  await expect.poll(() => mock.runsSent()).toMatchObject([{
    video_id: 'job1',
    question: '我跟着做卡在这一步了，帮我看看我现在在视频的哪一步、哪里不一样、下一步该怎么做？',
    images: ['a00000000001'],
  }])
})

test('home: retry keeps the initial question screenshot on the first successful source', async ({ page }) => {
  const mock = new MockApi(page)
  mock.batch = { fail: [1] }
  await mock.install()
  await page.goto('/')
  const input = page.getByRole('textbox', { name: '视频链接或问题' })
  await paste(input, LINK)
  await page.locator('.home-composer__box input[type=file]').setInputFiles({
    name: 'retry.png', mimeType: 'image/png', buffer: TINY_PNG,
  })
  await input.fill('帮我看看这张图')
  await page.locator('.import-control__submit').click()
  await page.getByRole('button', { name: '重试链接' }).click()
  await expect.poll(() => mock.runsSent()).toMatchObject([{
    video_id: 'multi2', question: '帮我看看这张图', images: ['a00000000001'],
  }])
})
