import { test, expect } from '@playwright/test'
import { MockApi, openBench } from './mock-api.js'

const title = '原声与人名校正'
const raw = { start: 6, end: 9, text: '这位将领就是月一。' }
const fixed = { ...raw, original_text: raw.text, text: '这位将领就是乐毅。',
  corrections: [{ source: 'entity', from: '月一', to: '乐毅', offset: 6, id: 'name' }] }
const tutorial = { start: 11, end: 13, text: 'Premiere Pro', original_text: 'premiere pro',
  corrections: [{ source: 'imported', from: 'premiere pro', to: 'Premiere Pro' }] }
const name = { id: 'name', start: raw.start, end: raw.end, from: '月一', to: '乐毅', preview: fixed.text,
  evidence: [{ source: 'screen', start: 6, end: 9, text: fixed.text }, { source: 'glossary' },
    { source: 'repeat', start: 23 }], status: 'pending' }

async function sample(page, width, readOnly = false) {
  await page.setViewportSize({ width, height: 844 })
  await page.addInitScript(desktop => {
    localStorage.setItem('zhenxun.guide.v1', '1')
    if (desktop) window.frameSeekDesktop = { platform: 'darwin' }
  }, width > 800)
  const mock = new MockApi(page)
  mock.source = { state: 'original', label: '本地原文件' }
  mock.addSession('job1', { title })
  const summary = { status: 'done', count: 2, diagnostics: { run_id: 'asr1', job_id: 'job1', engines: { mlx: 13 } } }
  mock.sessions[0].detail.transcript = summary
  await mock.install()
  const transcript = { ...summary, segments: [raw, tutorial], read_only: readOnly }
  const requests = []
  let reads = 0
  await page.route('**/api/link-jobs/job1/transcript', route => {
    reads++
    return route.fulfill({ json: transcript })
  })
  await page.route('**/api/link-jobs/job1/transcript/entities', route => {
    const body = route.request().postDataJSON()
    requests.push(body)
    if (body.revision !== (transcript.entity_review?.revision || 0)) {
      return route.fulfill({ status: 409, json: { detail: '转写已更新，请重新读取后核对' } })
    }
    const status = { scan: 'pending', accept: 'accepted', undo: 'undone', reject: 'rejected' }[body.action]
    const revision = body.revision + 1
    const review = { revision, job_id: 'job1', terms: body.terms || transcript.entity_review.terms,
      items: [{ ...name, status, revision }] }
    transcript.entity_review = review
    const segments = ['accept', 'undo'].includes(body.action) ? [body.action === 'accept' ? fixed : raw] : []
    if (segments.length) transcript.segments[0] = segments[0]
    return route.fulfill({ json: { jobId: 'job1', runId: 'asr1', entity_review: review, segments } })
  })
  const panel = page.getByRole('tabpanel', { name: '转写' })
  const reopen = async () => {
    await page.goto('/')
    await page.locator('.btn--history').click()
    await page.locator('.history .session-item__open', { hasText: title }).click()
    await openBench(page, '转写')
    await expect(panel.locator('.tx__line')).toHaveCount(2)
    if (!readOnly) await panel.locator('.entity-review summary').click()
  }
  await reopen()
  return { panel, review: panel.locator('.entity-review'), requests, reopen, transcript, reads: () => reads, mock }
}

for (const [mode, width] of [['桌面', 1440], ['手机视口', 390]]) {
  test(mode + ' · 词表、候选来源、原片回放、确认后重开、撤销与拒绝', async ({ page, browserName }) => {
    const { panel, review, requests, reopen, mock } = await sample(page, width)
    const terms = review.getByRole('textbox', { name: '本片词表' })
    const scan = review.getByRole('button', { name: '保存词表并检查' })
    const lines = panel.locator('.tx__line')
    await terms.fill('a')
    await scan.click()
    await expect(review.getByRole('alert')).toContainText('2–12 个汉字')
    expect(requests).toHaveLength(0)
    await terms.fill('乐毅、 胡服骑射，乐毅')
    await scan.click()
    await expect(review.locator('summary')).toContainText('1 条待确认')
    expect(requests[0]).toEqual({ revision: 0, action: 'scan', terms: ['乐毅', '胡服骑射'] })
    await expect(lines.first().locator('.tx__text')).toHaveText(raw.text)
    await expect(review).toContainText('月一 → 乐毅')
    await expect(review).toContainText('其他转写片段')
    await expect(review.locator('.entity-review__basis')).toContainText('画面文字')
    await review.getByRole('button', { name: '00:06', exact: true }).first().click()
    const player = page.getByRole('complementary', { name: /从 00:06 播放/ })
    await expect(player).toBeVisible()
    if (width < 800) await expect(review).toBeHidden()
    await player.getByRole('button', { name: '关闭原片' }).click()
    await expect(player).toBeHidden()
    await expect(review.locator('ol')).toBeVisible()
    await review.getByRole('button', { name: '确认修订' }).click()
    await expect(lines.first().locator('.tx__text')).toHaveText(fixed.text)
    await expect(lines.first().locator('.tx__original')).toContainText(raw.text)
    await expect(lines.last().locator('.tx__original')).toContainText(tutorial.original_text)
    await expect(review.getByText('已确认 · v2')).toBeVisible()
    expect(await panel.evaluate(p => p.scrollWidth <= p.clientWidth + 1)).toBe(true)
    if (process.env.ENTITY_SHOTS) await page.screenshot({ path: process.env.ENTITY_SHOTS + '/' + browserName + '-' + mode + '.png' })
    await reopen()
    await expect(terms).toHaveValue('乐毅、胡服骑射')
    await review.getByRole('button', { name: '撤销修订' }).click()
    await expect(lines.first().locator('.tx__text')).toHaveText(raw.text)
    await expect(review).toContainText('已撤销 · v3')
    await scan.click()
    await review.getByRole('button', { name: '拒绝' }).click()
    await expect(review).toContainText('已拒绝 · v5')
    expect(requests.map(({ action, revision }) => [action, revision])).toEqual([
      ['scan', 0], ['accept', 1], ['undo', 2], ['scan', 3], ['reject', 4],
    ])
    expect(mock.runsSent()).toHaveLength(0)
  })
}

test('stale decision reloads the latest revision without resubmitting or losing the draft', async ({ page }) => {
  const { review, transcript, requests, reads } = await sample(page, 1280)
  const previous = reads()
  transcript.entity_review = { revision: 4, job_id: 'job1', terms: ['历史'], items: [{ ...name, revision: 4 }] }
  await review.getByRole('textbox').fill('乐毅')
  await review.getByRole('button', { name: '保存词表并检查' }).click()
  await expect(review.getByRole('alert')).toContainText('转写已更新')
  await expect(review).toContainText('待确认 · v4')
  await expect(review.getByRole('textbox')).toHaveValue('乐毅')
  expect(reads()).toBeGreaterThan(previous)
  expect(requests).toHaveLength(1)
})

test('a read-only sample keeps existing tutorial corrections without exposing a glossary editor', async ({ page }) => {
  const { review, panel } = await sample(page, 390, true)
  await expect(review).toHaveCount(0)
  await expect(panel.locator('.tx__original')).toContainText(tutorial.original_text)
})

test('damaged metadata and a partial scan must not look like a complete review', async ({ page }) => {
  const { transcript, review, reopen, requests } = await sample(page, 390)
  transcript.entity_review = { revision: 1, job_id: 'job1', terms: [], items: [], damaged: true }
  await reopen()
  await expect(review.getByRole('alert')).toContainText('部分校正记录无法读取')
  transcript.entity_review = { revision: 2, job_id: 'job1', terms: [], items: [{ ...name, revision: 2 }], truncated: true }
  await reopen()
  await expect(review).toContainText('还有候选未列出')
  expect(requests).toHaveLength(0)
})
