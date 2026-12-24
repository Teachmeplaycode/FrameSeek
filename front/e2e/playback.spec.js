import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

// Looking back at a cited moment (backend modules/media/playback): the original when it can be played,
// the cached frames when it can't, and no link at all when there is nothing to show.
const LINK = 'https://www.bilibili.com/video/BV1TEST00001'

async function chat(page, setup) {
  const mock = new MockApi(page)
  setup?.(mock)
  await mock.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await page.locator('.composer__input').fill('讲了什么')
  await page.locator('.composer__input').press('Enter')
  return mock
}
const chip = (page) => page.locator('.msg--assistant').last().locator('.streaming-text .ts-chip')

test('playback: a cited time plays the original from just before that moment', async ({ page }) => {
  await chat(page, (m) => { m.source = { state: 'original', label: 'bilibili 原视频', message: '点击时间点会在原片里播放' } })
  await expect(chip(page)).toHaveAttribute('title', '在原片里播放这一刻')
  await expect(page.locator('.evidence-badge')).toHaveCount(0)
  await chip(page).click()
  const player = page.getByRole('complementary', { name: /从 00:30 播放/ })
  await expect(player).toBeVisible()
  await expect(player.locator('.source-player__badge')).toHaveText('回看原片')
  await expect.poll(() => player.locator('video').evaluate((v) => v.currentTime), { timeout: 10_000 }).toBeGreaterThan(28)
  await expect(page.locator('.tl-sheet.is-seeking')).toHaveCount(0) // the original, not the cached frames
  await player.getByRole('button', { name: '关闭原片' }).click()
  await expect(player).toBeHidden()
})

test('playback: a buffered seek can finish without another canplay or playing event', async ({ page }) => {
  await chat(page, mock => { mock.source = { state: 'original', label: '本地原文件' } })
  await chip(page).click()
  const video = page.locator('.source-player video')
  await expect.poll(() => video.evaluate(v => !v.seeking && v.readyState >= 2 && v.currentTime > 28)).toBe(true)
  const loading = page.locator('.source-player__loading')
  await video.evaluate(v => {
    v.pause()
    // Replay WebKit's event sequence for a seek inside a buffered range (#354).
    v.dispatchEvent(new Event('seeking'))
  })
  await expect(loading).toBeVisible()
  // An earlier seek's events must not unlock capture during another seek.
  await video.evaluate(v => {
    Object.defineProperty(v, 'seeking', { configurable: true, value: true })
    v.dispatchEvent(new Event('seeked'))
    v.dispatchEvent(new Event('canplay'))
    delete v.seeking
  })
  await expect(loading).toBeVisible()
  await video.evaluate(v => {
    Object.defineProperty(v, 'readyState', { configurable: true, value: 1 })
    v.dispatchEvent(new Event('seeked'))
    delete v.readyState
  })
  await expect(loading).toBeVisible()
  await video.evaluate(v => v.dispatchEvent(new Event('seeked')))
  await expect(loading).toBeHidden({ timeout: 2000 })
})

test('playback: playing and paused seeks to buffered frames release the loading overlay', async ({ page }) => {
  await chat(page, mock => { mock.source = { state: 'original', label: '本地原文件' } })
  await chip(page).click()
  const video = page.locator('.source-player video')
  const loading = page.locator('.source-player__loading')
  await expect.poll(() => video.evaluate(v => !v.seeking && v.readyState >= 2 && v.currentTime > 28)).toBe(true)
  await expect(loading).toBeHidden()
  await video.evaluate(async v => {
    v.muted = true
    await v.play()
    v.currentTime = 6.7
  })
  await expect.poll(() => video.evaluate(v => !v.seeking && !v.paused && v.currentTime >= 6.6 && v.currentTime < 20)).toBe(true)
  await expect(loading).toBeHidden()
  // Let the player advance past the seek landing and observe pause before the next gesture.
  await expect.poll(() => video.evaluate(v => v.currentTime)).toBeGreaterThan(7)
  await video.evaluate(v => new Promise(resolve => {
    v.addEventListener('pause', () => resolve(), { once: true })
    v.pause()
  }))
  await video.evaluate(v => { v.currentTime = 8.8 })
  await expect.poll(() => video.evaluate(v => !v.seeking && v.paused && v.readyState >= 2 && Math.abs(v.currentTime - 8.8) < 0.1)).toBe(true)
  await expect(loading).toBeHidden()
})

test('playback: an original that fails to play offers the cached frames instead', async ({ page }) => {
  await chat(page, (m) => { m.source = { state: 'original', label: '视频号 原视频' }; m.mediaBroken = true })
  await chip(page).click()
  await page.getByRole('button', { name: '改看 00:30 的缓存画面' }).click()
  if (page.viewportSize().width < 768) {
    const pictures = page.getByRole('tabpanel', { name: '画面' })
    await expect(pictures.getByRole('button', { name: /F002 00:22/ })).toBeVisible()
    await expect(pictures.getByRole('button', { name: /F003 00:37/ })).toBeVisible()
  } else {
    await expect(page.locator('.timeline')).toHaveAttribute('data-open')
    await expect(page.locator('.tl-sheet.is-seeking')).toHaveCount(1)
  }
  await expect(page.locator('.source-player')).toHaveCount(0)
})

test('playback: cached evidence is labelled as such; with nothing to show, times are not links', async ({ page }) => {
  const mock = await chat(page)
  await expect(page.locator('.evidence-badge')).toHaveText('仅缓存证据')
  await expect(chip(page)).toHaveAttribute('title', '查看这一刻的缓存画面（原视频不可用）')
  await chip(page).click()
  await expect(page.locator('.timeline')).toHaveAttribute('data-open')
  await expect(page.locator('.source-player')).toHaveCount(0)

  mock.source = { state: 'none', label: '无可回看证据', message: '原视频和抽取的画面都不可用' }
  await page.reload()
  await page.locator('.history-btn, .btn--history').first().click()
  await page.locator('.session-item__open').first().click()
  await expect(page.locator('.evidence-badge')).toHaveText('无可回看证据')
  await expect(page.locator('.msg--assistant .streaming-text .ts-chip')).toHaveCount(0)
  await expect(page.locator('.msg--assistant .streaming-text').last()).toContainText('00:30')
})

test('playback: a kept upload can have its original deleted, after confirming', async ({ page }) => {
  const mock = new MockApi(page)
  mock.source = { state: 'original', label: '本地原文件' }
  await mock.install()
  await page.goto('/')
  await page.locator('input[type=file]').first().setInputFiles({ name: 'clip.mp4', mimeType: 'video/mp4', buffer: Buffer.from('x') })
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await expect(page.locator('.evidence-badge[data-state="original"]')).toHaveText('删除原视频')
  await page.getByRole('button', { name: '删除原视频' }).click()
  await page.getByRole('button', { name: '确认删除' }).click()
  await expect(page.locator('.evidence-badge')).toHaveText('仅缓存证据')
  expect(mock.requests.some((r) => r.method === 'DELETE' && r.path.endsWith('/source'))).toBe(true)
})

test('playback: preview the cited time, append it to a draft and reopen the original from the saved note', async ({ page }) => {
  await page.addInitScript(() => {
    const file = { rootId: 'r', documentId: 'd', revision: 'v1', path: '观察.md', text: '# 观察' }
    window.frameSeekDesktop = { library: {
      listRoots: async () => [{ id: 'r', name: '资料' }],
      list: async () => [{ kind: 'file', name: file.path, path: file.path, editable: true }],
      read: async () => ({ ...file }),
      readById: async () => ({ ...file }),
      save: async (_, path, text) => {
        window.savedText = text
        return Object.assign(file, { text, revision: 'v2' })
      },
    } }
  })
  await chat(page, mock => { mock.source = { state: 'original', label: '原片' } })
  await chip(page).click()
  const button = name => page.getByRole('button', { name, exact: true })
  await button('将 00:30 记入笔记').click()
  await expect(page.getByRole('region', { name: '视频引用预览' })).toContainText('00:30')
  await button('观察.md').click()
  await button('追加到草稿').click()
  await expect(page.getByLabel('笔记源码')).toHaveValue(/^# 观察\n\n> 视频 · .*\n> \[回看 00:30\]\(frameseek:\/\/video\/[\w-]+\?ms=30000\)\n$/)
  expect(await page.evaluate(() => window.savedText)).toBeUndefined()
  await button('保存文件').click()
  await expect.poll(() => page.evaluate(() => window.savedText)).toContain('?ms=30000')
  await button('阅读').click()
  await button('回看 00:30').click()
  const dialog = page.getByRole('dialog', { name: '回看视频片段' })
  await expect(dialog.getByRole('complementary', { name: /从 00:30 播放/ })).toBeVisible()
  await expect(dialog.getByRole('button', { name: /记入笔记/ })).toHaveCount(0)
})
