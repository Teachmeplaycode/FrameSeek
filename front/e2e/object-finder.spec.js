import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

async function open(page, { cloud = false, empty = false } = {}) {
  const mock = new MockApi(page)
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  await mock.install()
  if (cloud) {
    await page.route('**/api/health', route => route.fulfill({ json: {
      ok: true, public: true, platforms: ['bilibili', 'local'], study_scope: 'unit',
      user: { name: '测试', plan: 'free', label: '免费', imports: { used: 0, limit: 3 }, questions: { used: 0, limit: 10 } },
    } }))
    await page.route('**/api/storage/status', route => route.fulfill({ json: { mode: 'obs', provider: 'huawei_obs', catalog: 'postgres' } }))
  }
  const calls = []
  await page.route('**/api/link-jobs/*/object-search', route => {
    const query = route.request().postDataJSON()
    calls.push({ query, scope: route.request().headers()['x-study-scope'] })
    return route.fulfill({ json: {
      matches: empty ? [] : [{ index: 5, time: 82.5, box: [.2, .3, .4, .6] }],
      stats: { indexed: 8, scanned: 7, refined: 3, excluded_seconds: 2.4, source: 'built', cloud: query.cloud ? 'saved' : 'off', bytes: 12200, elapsed_ms: 54 },
    } })
  })
  await page.goto('/')
  await page.locator('.import-control__link').fill('https://www.bilibili.com/video/BV1TEST00001')
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  return calls
}

test('desktop: draw backwards, review adjacent frames and jump to a cached result', async ({ page }) => {
  const calls = await open(page)
  await page.getByRole('button', { name: '框选寻物' }).click()
  const dialog = page.getByRole('dialog', { name: '框选寻物' })
  await expect(dialog.getByRole('checkbox')).toHaveCount(0)
  const target = dialog.locator('.object-frame[role="button"]')
  await expect(target).toBeVisible()
  const rect = await target.boundingBox()
  await page.mouse.move(rect.x + .65 * rect.width, rect.y + .55 * rect.height)
  await page.mouse.down()
  await page.mouse.move(rect.x + .33 * rect.width, rect.y + .21 * rect.height)
  await page.mouse.up()
  await dialog.getByRole('button', { name: '往后找' }).click()
  await dialog.getByRole('button', { name: '查找相似画面' }).click()
  await expect(dialog).toContainText('找到 1 个候选')
  expect(calls).toHaveLength(1)
  expect(calls[0].query).toMatchObject({ frame: 0, period: 'later', cloud: false })
  calls[0].query.box.forEach((value, i) => expect(value).toBeCloseTo([.33, .21, .65, .55][i], 2))
  await dialog.getByRole('button', { name: '上一采样帧' }).click()
  await expect(dialog).toContainText('相邻采样画面')
  await expect(dialog.locator('.object-frame .object-outline')).toHaveCount(0)
  await dialog.getByRole('button', { name: /最相似/ }).click()
  await dialog.getByRole('button', { name: '定位到时间轴' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.timeline-tray__handle')).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('slider', { name: '定位到视频时间' })).toHaveValue('82.5')
})

test('desktop: keyboard selection and empty result keep the user in control', async ({ page }) => {
  await open(page, { empty: true })
  await page.getByRole('button', { name: '框选寻物' }).click()
  const target = page.locator('.object-frame[role="button"]')
  await target.press('Enter')
  await target.press('ArrowLeft')
  await page.getByRole('button', { name: '查找相似画面' }).click()
  await expect(page.locator('.object-finder')).toContainText('未找到足够相似的画面')
  await page.getByRole('button', { name: '下一采样帧' }).click()
  await expect(page.getByRole('button', { name: '查找相似画面' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(page.locator('.object-finder')).toHaveCount(0)
})

test.describe('mobile', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true })
  test('phone: pick a keyframe, tap two corners and opt into private storage', async ({ page }) => {
    const calls = await open(page, { cloud: true })
    await page.locator('.composer').getByRole('button', { name: /选帧/ }).tap()
    await page.getByRole('tab', { name: '框选寻物' }).tap()
    await page.locator('.picker__tile').nth(2).tap()
    const dialog = page.getByRole('dialog', { name: '框选寻物' })
    const cloud = dialog.getByRole('checkbox')
    await expect(cloud).not.toBeChecked()
    await expect(cloud).toBeVisible()
    const target = dialog.locator('.object-frame[role="button"]')
    await expect(target).toBeVisible()
    const rect = await target.boundingBox()
    await page.touchscreen.tap(rect.x + rect.width * .2, rect.y + rect.height * .2)
    await expect(dialog).toContainText('再点一下对角')
    await page.touchscreen.tap(rect.x + rect.width * .7, rect.y + rect.height * .65)
    await cloud.check()
    await expect(dialog).toContainText('删除视频后仍保留')
    await dialog.getByRole('button', { name: '查找相似画面' }).tap()
    await expect(dialog).toContainText('RDS 已登记索引')
    expect(calls[0]).toMatchObject({ scope: 'unit', query: { cloud: true, frame: 2, period: 'all' } })
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await dialog.getByRole('button', { name: '附加到提问' }).tap()
    await expect(page.locator('.composer')).toContainText('F006')
  })
})
