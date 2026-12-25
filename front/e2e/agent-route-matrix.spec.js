// The case catalog owns the wording. Exercise each entry through actual UI controls,
// with an offline API stub. These tests measure dispatch and side effects, not answer quality.
import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'

const rows = readFileSync(new URL('../../docs/testing/agent-tools/cases.md', import.meta.url), 'utf8')
  .split('\n').filter(line => /^\| ROUTE-(0[1-9]|1\d|2[0-2]) \|/.test(line))
  .map(line => {
    const [, id, , , , question, result] = line.split('|').map(field => field.trim())
    const [label] = result.split(' · ')
    return { id, question, expected: label === '普通问答' ? null : label }
  })
if (rows.length !== 22) throw new Error('The fixed agent route set must contain eleven pairs')

for (const { id, question, expected } of rows) {
  for (const home of [true, false]) {
    test(id + (home ? ' · 首页首问 · ' : ' · 已有对话 · ') + question, async ({ page }) => {
      const api = new MockApi(page)
      api.source = { state: 'original', label: '原片' }
      api.runs.push([
        { type: 'assistant.message.delta', delta: '测试接口已收到本轮请求。' },
        { type: 'run.completed', steps: 0, elapsed_ms: 10 },
      ])
      api.addSession('original', { title: '已有视频' })
      await api.install()
      await page.goto('/')
      if (!home) {
        await page.locator('.btn--history:visible').first().click()
        await page.locator('.history .session-item__open', { hasText: '已有视频' }).click()
      }
      const field = page.locator(home ? '#import-question' : '.composer__input')
      await field.fill((home ? 'https://www.bilibili.com/video/BV1TEST00001\n' : '') + question)
      await field.press('Enter')
      const observed = expected === '表情分析'
      const clip = expected === 'GIF'
      const player = page.locator('.chat__thread .source-player[data-expression] video')
      const editor = page.locator('.clip-studio')
      if (observed) {
        await expect(player).toBeVisible()
      } else if (clip) {
        await expect(editor).toBeVisible()
        await expect.poll(() => api.studios).toMatchObject([{ start: 6, end: 9, format: 'gif' }])
      } else {
        await expect(page.locator('.msg--assistant')).toContainText('测试接口已收到本轮请求')
        const [body] = api.runsSent()
        expect(body.question).toBe(question)
        expect(body.command ?? null).toBe(expected)
        expect(body.video_id).toBe(home ? 'job1' : 'original')
        if (expected === '出题') expect(body.question_count).toBe(3)
      }
      await expect(page.locator('.msg--user .bubble__text')).toHaveText([question])
      expect(api.runsSent()).toHaveLength(observed || clip ? 0 : 1)
      expect(api.studios).toHaveLength(clip ? 1 : 0)
      await expect(player).toHaveCount(observed ? 1 : 0)
      await expect(editor).toHaveCount(clip ? 1 : 0)
      expect(api.requests.filter(r => r.path === '/api/link-jobs' && r.method === 'POST')).toHaveLength(home ? 1 : 0)
      expect(api.requests.filter(r => r.path.endsWith('/clip'))).toEqual([])
    })
  }
}
