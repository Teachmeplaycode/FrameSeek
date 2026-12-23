// Step cards (backend modules/tutorials/steps.py): built on request in the workbench, each with its frame and
// time; 「卡在这步」 starts a question about that step.
import { test, expect } from '@playwright/test'
import { MockApi, openBench, openMore } from './mock-api.js'

const LINK = 'https://www.bilibili.com/video/BV1TEST00001'

test('steps: built when the tab opens, a card per step, 卡在这步 fills the question', async ({ page }) => {
  await new MockApi(page).install()
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await openBench(page, '步骤')
  const tab = page.locator('.steps-tab')
  // opening the tab is enough: no button (backend modules/tutorials/steps_pipeline.py)
  await expect(tab.locator('.step-card')).toHaveCount(2)
  await expect(tab.locator('.step-card').first()).toContainText('数据验证')
  await expect(tab.locator('.step-card__time').nth(1)).toHaveText('00:40')
  // the chosen step stands on the screen above the list, its control boxed on the keyframe
  // (step.mark from backend modules/tutorials/step_marks.py)
  const screen = tab.locator('.step-screen')
  await expect(screen.locator('.step-card__mark-label')).toHaveText('图上框出：数据验证')
  await expect(screen.locator('.step-card__shot img')).toHaveAttribute('src', /\/frames\/1\.jpg$/)
  const shot = await screen.locator('.step-card__shot').boundingBox()
  const box = await screen.locator('.step-card__mark').boundingBox()
  expect(Math.abs(box.x + 2 - (shot.x + shot.width * 0.5))).toBeLessThan(2) // the 16:9 picture fills the frame
  expect(Math.abs(box.y + 2 - (shot.y + shot.height * 0.1))).toBeLessThan(2)
  expect(Math.abs(box.width - 4 - shot.width * 0.25)).toBeLessThan(2)
  // choosing the second step puts it on the screen; nothing was found to box there
  await tab.locator('.step-card__pick').nth(1).click()
  await expect(tab.locator('.step-card').nth(1)).toHaveAttribute('data-current')
  await expect(screen.locator('.step-screen__no')).toHaveText('02')
  await expect(screen.locator('.step-card__mark, .step-card__mark-label')).toHaveCount(0)
  // the comment section, matched to the steps
  await openMore(page, '步骤的更多操作')
  await page.getByRole('menuitem', { name: /读评论区/ }).click()
  await expect(tab.locator('.steps-tab__voices')).toContainText('2 条说卡住了')
  const badge = tab.locator('.step-card').nth(1).locator('.step-card__voices')
  await expect(badge).toHaveText('1 人卡在这 · 1 个办法')
  await badge.click()
  await expect(tab.locator('.step-card .step-voices li')).toHaveCount(2)
  await expect(tab.locator('.step-card .step-voices li').nth(1)).toContainText('WPS 里叫「有效性」')
  await expect(tab.locator('.steps-tab__general summary')).toHaveText('和整个教程有关的 1 条')
  await tab.locator('.step-card').nth(1).getByRole('button', { name: '卡在这步' }).click()
  await expect(page.locator('.composer__input')).toHaveValue(/第 2 步「把「允许」改成「序列」」卡住了/)
})

test('steps: 导入笔记 starts a note with the step cards as material', async ({ page }) => {
  const api = new MockApi(page)
  await api.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await openBench(page, '步骤')
  const tab = page.locator('.steps-tab')
  await expect(tab.locator('.step-card')).toHaveCount(2)
  await openMore(page, '步骤的更多操作')
  await page.getByRole('menuitem', { name: '导入笔记' }).click()
  const notes = page.locator('.notes-tab')
  await expect(notes).toBeVisible()
  await expect(notes.locator('.notes-tab__title')).toHaveText(/./, { timeout: 10_000 })
  expect(api.notesAsked).toMatchObject({ source: 'video', use_steps: true })
  await expect(notes.locator('.notes-source__steps')).toContainText('2 张步骤卡')
})

test('steps: while the video is still being read they wait, then come by themselves', async ({ page }) => {
  const api = new MockApi(page)
  api.autoQueue = 2 // two answers still waiting for the screen text
  await api.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await openBench(page, '步骤')
  const tab = page.locator('.steps-tab')
  const progress = tab.locator('.steps-progress')
  await expect(progress).toContainText('画面文字还在进行，读完后自动开始')
  await expect(progress.locator('li[data-state="now"]')).toHaveText('等视频解析完')
  await expect(tab.locator('.step-card')).toHaveCount(2, { timeout: 15_000 }) // no click, no reload
  await expect(tab.locator('.steps-review')).toContainText('可能漏了 1 步 · 1 处缺参数')
  expect(api.autoAsked).toBe(1)
})

test('steps: nothing is built until the steps tab is shown (it costs a question)', async ({ page }) => {
  const api = new MockApi(page)
  await api.install()
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await openBench(page, '章节')
  await page.waitForTimeout(1500)
  expect(api.autoAsked).toBeUndefined()
  await page.getByRole('tab', { name: '步骤' }).click()
  await expect(page.locator('.steps-tab .step-card')).toHaveCount(2)
  expect(api.autoAsked).toBe(1)
})

test('steps: labels a result built from keyframes without speech or screen text', async ({ page }) => {
  const api = new MockApi(page)
  await api.install()
  await page.route('**/api/link-jobs/job1/steps/auto', (route) => route.fulfill({ json: {
    run: { stage: 'done' },
    steps: { status: 'done', kind: 'operation', material: { frames: 48, transcript: 0, screentext: 0 },
      steps: [{ n: 1, action: '从正交视图检查外壳形状', time: 30, frame: 1 }] },
  } }))
  await page.goto('/')
  await page.locator('.import-control__link').fill(LINK)
  await page.locator('.import-control__submit').click()
  await expect(page.locator('.import-activity__source[data-status="done"]')).toBeVisible()
  await openBench(page, '步骤')
  const tab = page.locator('.steps-tab')
  await expect(tab.locator('.step-card')).toContainText('从正交视图检查外壳形状')
  await expect(tab.getByText('根据关键帧整理，仅列画面可确认的内容。')).toBeVisible()
})
