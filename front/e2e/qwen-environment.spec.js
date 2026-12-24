import { expect, test } from '@playwright/test'
import { MockApi, openSettings } from './mock-api.js'

async function prepare(page, state) {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  await mock.install()
  await page.route('**/api/study/recall/api/local-models/status', (route) => route.fulfill({ json: {
    installed: true, running: true, recommendations: [],
  } }))
  await page.route('**/api/study/recall/api/judge/environment', (route) => route.fulfill({ json: { docker: {} } }))
  const requested = []
  let job = null
  await page.route('**/api/environment/status', (route) => route.fulfill({ json: {
    platform: 'darwin', arch: 'arm64', uvAvailable: true, job,
    items: [
      { id: 'alcedo', label: 'Alcedo', purpose: '视频解析', installed: true, managed: true,
        updateAvailable: true, installable: true, version: '0.2.0', latestVersion: '0.5.0' },
      { id: 'qwen_asr', label: 'Qwen3-ASR 本机千问', runtime: 'mlx', optional: true,
        purpose: 'MLX · 桌面托管环境 · Python 3.12。可选用已安装的本机 Whisper。', ...state },
    ],
  } }))
  await page.route('**/api/environment/install', async (route) => {
    requested.push(route.request().postDataJSON())
    const failed = requested.length === 1
    job = { target: requested.at(-1).target, status: failed ? 'failed' : 'complete', message: failed ? '修复失败' : '修复完成' }
    if (!failed) Object.assign(state, { missingDependencies: [], installed: true, installable: false, status: 'ready' })
    await route.fulfill({ status: 202, json: { job: { ...job, status: 'running' } } })
  })
  await page.goto('/')
  await openSettings(page)
  return requested
}

test('cached local Qwen weights show missing inference library, skip and retry preserve settings', async ({ page, browserName }) => {
  const requested = await prepare(page, {
    status: 'dependencies', installable: true, installed: false, missingDependencies: ['mlx_audio'],
    modelReady: true, alignerReady: true,
  })
  await page.locator('details.settings-drawer > summary', { hasText: '语音转写' }).click()
  await page.getByRole('button', { name: '检查本机千问与模型文件' }).click()
  const report = page.getByRole('group', { name: '本机千问检测' })
  await expect(report).toBeFocused()
  await expect(report).toContainText('缺少 mlx_audio')
  await expect(report).toContainText('识别模型已缓存')
  await expect(report).toContainText('对齐模型已缓存')
  await expect(page.getByRole('button', { name: '升级 Alcedo' })).toBeVisible()
  const repair = page.getByRole('button', { name: '修复依赖', exact: true })
  await repair.click()
  await expect(report).toContainText('预留 3 GB')
  const install = page.getByRole('button', { name: '确认安装依赖' })
  await install.scrollIntoViewIfNeeded()
  if (process.env.Q309_SHOTS) await page.screenshot({ path: `${process.env.Q309_SHOTS}/${browserName}-confirm.png` })
  await page.getByRole('button', { name: '暂时跳过' }).click()
  expect(requested).toHaveLength(0)
  await repair.click()
  await install.click()
  await expect(page.getByText('修复失败')).toBeVisible()
  await page.getByRole('button', { name: '重试修复依赖' }).click()
  await install.click()
  await expect(report).toContainText('推理依赖已安装')
  await expect(repair).toHaveCount(0)
  expect(requested).toEqual([{ target: 'qwen_asr' }, { target: 'qwen_asr' }])
})

test('narrow screens show the missing aligner separately and do not reinstall healthy dependencies', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const requested = await prepare(page, {
    status: 'aligner', installable: false, installed: false, missingDependencies: [],
    modelReady: true, alignerReady: false, modelDownloads: ['mlx-community/Qwen3-ForcedAligner-0.6B-8bit'],
  })
  await page.locator('.settings-tab', { hasText: '本地 Ollama 与环境' }).click()
  const report = page.getByRole('group', { name: '本机千问检测' })
  await expect(report).toContainText('识别模型已缓存')
  await expect(report).toContainText('对齐模型缺失')
  await page.getByRole('button', { name: '下载缺失模型' }).click()
  await expect(report).toContainText('mlx-community/Qwen3-ForcedAligner')
  await expect(report).toContainText('预留 1 GB')
  await expect(page.getByRole('button', { name: '修复依赖' })).toHaveCount(0)
  await report.scrollIntoViewIfNeeded()
  expect(await report.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
  if (process.env.Q309_SHOTS) await page.screenshot({ path: `${process.env.Q309_SHOTS}/${browserName}-mobile.png` })
  expect(requested).toHaveLength(0)
  await page.getByRole('button', { name: '确认下载模型' }).click()
  await expect(page.getByRole('button', { name: '重试下载缺失模型' })).toBeVisible()
  expect(requested).toEqual([{ target: 'qwen_models', models: ['mlx-community/Qwen3-ForcedAligner-0.6B-8bit'] }])
})
