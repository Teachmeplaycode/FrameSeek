import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { MockApi, openSettings } from './mock-api.js'
import { openStudySection } from './study-nav.js'

const RAIL_SETTINGS_TRIGGER = '.workspace-rail__settings'
const RECALL_SETTINGS = '/api/study/recall/api/ai/settings'
const HUAWEI_PROVIDER = '华为云 ModelArts Studio（MaaS）'
const HUAWEI_SPLIT = 'DeepSeek-V3 文本 + Qwen2.5-VL 视觉（复用密钥）'

async function start(page) {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  await mock.install()
  await page.goto('/')
  return mock
}

test('设置是原生模态框，三个分类和浏览器历史都可用', async ({ page }) => {
  await start(page)
  await openSettings(page)
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(settings).toBeVisible()
  expect(await settings.evaluate(node => node.matches(':modal'))).toBe(true)
  await expect(page).toHaveURL(/#\/settings\/model$/)
  const workspaceInput = page.locator('#import-question')
  await expect(workspaceInput).toBeVisible()
  await workspaceInput.evaluate(input => input.focus())
  await expect(settings.getByRole('button', { name: '关闭设置' })).toBeFocused()
  for (const label of ['云端 API', '本地 Ollama 与环境', '用途分配', '平台账号', '本地运行']) {
    await expect(page.locator('.settings-tab', { hasText: label })).toBeVisible()
  }
  await page.getByRole('tab', { name: '本地运行' }).click()
  await expect(page).toHaveURL(/#\/settings\/runtime$/)
  await page.reload()
  await expect(page.getByRole('tab', { name: '本地运行' })).toHaveAttribute('aria-selected', 'true')
  await page.goBack()
  await expect(settings).toHaveCount(0)
  await expect(page.locator('.import-slide')).toBeVisible()
  await page.goForward()
  await expect(settings).toBeVisible()
  await expect(page.getByRole('tab', { name: '本地运行' })).toHaveAttribute('aria-selected', 'true')
})

test('点击设置弹窗外侧会关闭并恢复入口焦点', async ({ page }) => {
  await start(page)
  await openSettings(page)
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(settings).toBeVisible()
  await page.mouse.click(4, 4)
  await expect(settings).toHaveCount(0)
  await expect(page.locator(RAIL_SETTINGS_TRIGGER)).toBeFocused()
})
test('本地运行默认使用渐进观看，用户可切换视频推理架构', async ({ page }) => {
  const mock = await start(page)
  await page.goto('/#/settings/runtime')
  const mode = page.getByLabel('视频推理架构')
  await expect(mode).toHaveValue('classic')
  await mode.selectOption({ label: '蜂群并行观看' })
  await expect(mode).toHaveValue('swarm')
  await mode.selectOption({ label: '顺序增量观看 + 独立复核' })
  await mode.selectOption({ label: '顺序增量观看' })
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.locator('.settings-saved')).toBeVisible()
  const put = mock.requests.find((request) => request.method === 'PUT' && request.path === '/api/settings')
  expect(put.body.values).toEqual({ AGENT_MODE: 'sequential' })
  await page.reload()
  await expect(mode).toHaveValue('sequential')
  if (process.env.VIDEO_READING_QA_DIR) await page.screenshot({ path: `${process.env.VIDEO_READING_QA_DIR}/active-mode-settings.png` })
})

test('模型 tab 显示字段并保存', async ({ page }) => {
  const mock = await start(page)
  await openSettings(page)
  await expect(page.getByRole('textbox', { name: '默认模型', exact: true })).toBeVisible()
  await page.locator('#set-LLM_MODEL').fill('deepseek-chat')
  await page.locator('.settings-actions .btn--dark').click()
  await expect(page.locator('.settings-saved')).toBeVisible()
  const put = mock.requests.find((r) => r.method === 'PUT' && r.path === '/api/settings')
  expect(put).toBeTruthy()
  expect(put.body.values.LLM_MODEL).toBe('deepseek-chat')
})

test('模型与 API 可切换语音转写服务商并分别保存密钥', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const mock = await start(page)
  mock.settingsValues.DASHSCOPE_API_KEY = { configured: true, source: 'env' }
  await openSettings(page)
  const form = page.getByRole('dialog', { name: '设置', exact: true })
  await form.locator('.settings-tab', { hasText: '云端 API' }).click()
  await form.locator('details.settings-drawer > summary', { hasText: '语音转写' }).click()
  const asr = form.getByRole('region', { name: '语音转写' })
  const engine = asr.getByLabel('服务商')
  const fallback = asr.getByLabel('云端失败时')
  const model = asr.locator('#set-QWEN_ASR_MODEL')
  const qwenKey = asr.getByLabel('千问 ASR API Key')
  const groqModel = asr.locator('#set-GROQ_ASR_MODEL')
  const groqKey = asr.getByLabel('Groq ASR API Key')
  const paraformerKey = asr.getByLabel('Paraformer API Key')
  const save = async () => {
    await form.getByRole('button', { name: '保存', exact: true }).click()
    await expect(form.locator('.settings-saved')).toBeVisible()
    return mock.requests.filter((request) => request.method === 'PUT' && request.path === '/api/settings').at(-1).body
  }

  await expect(engine).toHaveValue('auto')
  await expect(fallback).toHaveValue('auto')
  await expect(model).toHaveCount(0)
  await expect(qwenKey).toHaveCount(0)
  await expect(groqKey).toHaveCount(0)
  await expect(paraformerKey).toHaveCount(0)
  await engine.selectOption('qwen-local')
  await expect(fallback).toHaveCount(0)
  await expect(qwenKey).toHaveCount(0)
  await asr.getByLabel('Qwen3-ASR 本机运行时').selectOption('torch')
  await asr.getByLabel('Qwen3-ASR 模型路径').fill('/opt/models/Qwen3-ASR-0.6B')
  await asr.getByLabel('Qwen3 ForcedAligner 路径').fill('/opt/models/Qwen3-ForcedAligner-0.6B')
  expect(await save()).toEqual({
    values: {
      ASR_BACKEND: 'qwen-local',
      QWEN_LOCAL_RUNTIME: 'torch',
      QWEN_LOCAL_MODEL: '/opt/models/Qwen3-ASR-0.6B',
      QWEN_LOCAL_ALIGNER: '/opt/models/Qwen3-ForcedAligner-0.6B',
    },
    clear: [],
  })
  await engine.selectOption({ label: '千问 ASR（云端）' })
  await expect(asr.getByLabel('Qwen3-ASR 模型路径')).toHaveCount(0)
  await expect(model).toHaveValue('qwen-audio-3.1-asr-flash')
  await expect(qwenKey).toHaveAttribute('type', 'password')
  await expect(qwenKey).toHaveAccessibleDescription(/复用同一千问/)
  await expect(paraformerKey).toHaveCount(0)
  await model.selectOption('qwen-audio-3.0-asr-flash')
  expect(await save()).toEqual({ values: { ASR_BACKEND: 'qwen-cloud', QWEN_ASR_MODEL: 'qwen-audio-3.0-asr-flash' }, clear: [] })

  await fallback.selectOption('off')
  expect(await save()).toEqual({ values: { ASR_LOCAL_FALLBACK: 'off' }, clear: [] })
  await qwenKey.fill('test-qwen-asr-key')
  expect(await save()).toEqual({ values: { QWEN_ASR_API_KEY: 'test-qwen-asr-key' }, clear: [] })
  await expect(qwenKey).toHaveValue('')
  await expect(qwenKey).toHaveAttribute('placeholder', /已配置/)

  await qwenKey.fill('test-hidden-draft')
  await engine.selectOption('groq')
  await expect(qwenKey).toHaveCount(0)
  await expect(groqModel).toHaveValue('whisper-large-v3-turbo')
  await expect(groqKey).toHaveAttribute('type', 'password')
  await groqModel.selectOption('whisper-large-v3')
  await groqKey.fill('test-groq-asr-key')
  expect(await save()).toEqual({
    values: { ASR_BACKEND: 'groq', GROQ_ASR_MODEL: 'whisper-large-v3', GROQ_ASR_API_KEY: 'test-groq-asr-key' },
    clear: [],
  })
  await expect(groqKey).toHaveValue('')
  await expect(groqKey).toHaveAttribute('placeholder', /已配置/)
  await page.screenshot({ path: join(process.env.SETTINGS_QA_DIR || join(tmpdir(), 'zhenxun-settings-qa'), 'settings-asr-390-light.png') })

  await engine.selectOption('paraformer')
  await expect(qwenKey).toHaveCount(0)
  await expect(groqKey).toHaveCount(0)
  await expect(paraformerKey).toHaveAttribute('placeholder', /已配置/)
  expect(await save()).toEqual({ values: { ASR_BACKEND: 'paraformer' }, clear: [] })
  await page.reload()
  await form.locator('.settings-tab', { hasText: '云端 API' }).click()
  await form.locator('details.settings-drawer > summary', { hasText: '语音转写' }).click()
  await expect(engine).toHaveValue('paraformer')
  await expect(fallback).toHaveValue('off')
  await engine.selectOption('qwen-cloud')
  await expect(model).toHaveValue('qwen-audio-3.0-asr-flash')
  await expect(qwenKey).toHaveValue('')
  await expect(qwenKey).toHaveAttribute('placeholder', /已配置/)
  await engine.selectOption('groq')
  await expect(groqModel).toHaveValue('whisper-large-v3')
  await expect(groqKey).toHaveAttribute('placeholder', /已配置/)
  expect(await form.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
})

test('账号 tab 显示平台账号', async ({ page }) => {
  await start(page)
  await openSettings(page)
  await page.locator('.settings-tab', { hasText: '平台账号' }).click()
  await expect(page.locator('.account-card__name', { hasText: 'B 站' })).toBeVisible()
})

test('密钥已配置显示状态，输入新值保存', async ({ page }) => {
  const mock = await start(page)
  await openSettings(page)
  await expect(page.locator('#set-LLM_API_KEY')).toHaveAttribute('placeholder', /已配置/)
  await page.locator('#set-LLM_API_KEY').fill('sk-new')
  await page.locator('.settings-actions .btn--dark').click()
  await expect(page.locator('.settings-saved')).toBeVisible()
  const put = mock.requests.find((r) => r.method === 'PUT' && r.path === '/api/settings')
  expect(put.body.values.LLM_API_KEY).toBe('sk-new')
})

test('保存失败显示错误反馈', async ({ page }) => {
  const mock = await start(page)
  mock.settingsError = '模型名不能为空'
  await openSettings(page)
  await page.locator('#set-LLM_MODEL').fill('x')
  await page.locator('.settings-actions .btn--dark').click()
  await expect(page.locator('.settings-body .field-error')).toBeVisible()
})

test('Escape 关闭面板', async ({ page }) => {
  await start(page)
  await openSettings(page)
  await expect(page.locator('.settings-page')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.settings-page')).not.toBeVisible()
})


test('关闭后丢弃未保存密钥和 Cookie，焦点回到入口', async ({ page }) => {
  await start(page)
  await openSettings(page)
  await page.locator('#set-LLM_API_KEY').fill('unsubmitted-test-secret')
  await page.keyboard.press('Escape')
  await expect(page.locator(RAIL_SETTINGS_TRIGGER)).toBeFocused()
  await openSettings(page)
  await expect(page.locator('#set-LLM_API_KEY')).toHaveValue('')
  await page.getByRole('tab', { name: '平台账号' }).click()
  await page.getByRole('button', { name: '手动粘贴 Cookie' }).first().click()
  await page.locator('.paste-cookie textarea').fill('SESSDATA=unsubmitted-test-cookie')
  await page.keyboard.press('Escape')
  await openSettings(page)
  await page.getByRole('tab', { name: '平台账号' }).click()
  await expect(page.locator('.paste-cookie')).toHaveCount(0)
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('unsubmitted-test')
  expect(page.url()).not.toContain('unsubmitted-test')
})

test('清除本地密钥和保存后重新打开', async ({ page }) => {
  const mock = await start(page)
  await openSettings(page)
  await page.locator('#set-LLM_API_KEY').fill('test-local-key')
  await page.locator('.settings-actions .btn--dark').click()
  await expect(page.locator('.settings-saved')).toBeVisible()
  await page.getByRole('button', { name: '清除本地值' }).first().click()
  await page.locator('.settings-actions .btn--dark').click()
  await expect(page.locator('#set-LLM_API_KEY')).toHaveAttribute('placeholder', '未配置')
  expect(mock.requests.filter((r) => r.method === 'PUT' && r.path === '/api/settings').at(-1).body.clear).toContain('LLM_API_KEY')
  await page.keyboard.press('Escape')
  await openSettings(page)
  await expect(page.locator('#set-LLM_API_KEY')).toHaveAttribute('placeholder', '未配置')
})

test('关闭设置取消二维码会话，包括迟到的创建响应', async ({ page }) => {
  const mock = await start(page)
  let release
  const held = new Promise((resolve) => { release = resolve })
  await page.route('**/api/accounts/bilibili/login', async (route) => {
    await held
    await route.fulfill({ json: { id: 'late-login', state: 'waiting', qr: 'data:image/png;base64,', expires_in: 120 } })
  })
  await openSettings(page)
  await page.getByRole('tab', { name: '平台账号' }).click()
  const sent = page.waitForRequest((req) => req.url().endsWith('/api/accounts/bilibili/login'))
  await page.locator('.account-card').first().getByRole('button', { name: '扫码登录', exact: true }).click()
  await sent
  await page.keyboard.press('Escape')
  release()
  await expect.poll(() => mock.requests.some((r) => r.method === 'DELETE' && r.path === '/api/accounts/login/late-login')).toBe(true)
})

test('公开站点不显示服务端配置，键盘可以切换分类', async ({ page }) => {
  const mock = await start(page)
  mock.publicDemo = true
  await openSettings(page)
  await expect(page.locator('.settings-readonly')).toContainText('模型由站点管理')
  await expect(page.locator('#set-LLM_API_KEY')).toHaveCount(0)
  await page.getByRole('tab', { name: '云端 API' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: '本地 Ollama 与环境' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Home')
  await expect(page.getByRole('tab', { name: '云端 API' })).toBeFocused()
  await expect(page).toHaveURL(/#\/settings\/model$/)
})

for (const [width, theme] of [[1440, 'light'], [360, 'light'], [360, 'dark']]) {
  test(`设置 ${width}px ${theme} 无横向溢出和页面错误`, async ({ page }) => {
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (msg) => { if (msg.type() === 'error' || msg.text().startsWith('GSAP target')) errors.push(msg.text()) })
    await page.setViewportSize({ width, height: 960 })
    await page.addInitScript((value) => localStorage.setItem('gongjing.theme', value), theme)
    await start(page)
    await expect(page).toHaveTitle(/帧寻|Gong|井/i)
    await openSettings(page)
    if (width <= 760) {
      await expect(page.locator('.settings-tab', { hasText: '云端 API' })).toBeVisible()
      expect(await page.locator('.settings-page').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      await page.locator('.settings-tab', { hasText: '云端 API' }).click()
    }
    await expect(page.locator('#set-LLM_MODEL')).toBeVisible()
    await expect(page.locator('vite-error-overlay')).toHaveCount(0)
    expect(await page.locator('.settings-page').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    // Headless suite deliberately disables WebGL; the existing homepage uses its static fallback.
    expect(errors.filter((message) => !message.startsWith('THREE.WebGLRenderer:'))).toEqual([])
    await page.screenshot({ path: join(process.env.SETTINGS_QA_DIR || join(tmpdir(), 'zhenxun-settings-qa'), `settings-${width}-${theme}.png`) })
  })
}

test.describe('设置面板正常动画', () => {
  test.use({ reducedMotion: 'no-preference' })
  test('打开后焦点进入面板并在关闭时归还入口', async ({ page }) => {
    await start(page)
    await openSettings(page)
    const close = page.getByRole('dialog', { name: '设置', exact: true }).getByRole('button', { name: '关闭设置', exact: true })
    await expect(close).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(page.getByRole('dialog', { name: '设置', exact: true }).getByRole('button', { name: '使用文档', exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.locator(RAIL_SETTINGS_TRIGGER)).toBeFocused()
  })
})

test('从预设配置文本和视觉模型，测试后一起保存', async ({ page }) => {
  const mock = await start(page)
  await openSettings(page)
  const panel = page.getByRole('dialog', { name: '设置', exact: true })
  const text = panel.getByRole('region', { name: '文本模型' })
  const textProvider = text.locator('#set-LLM_PRESET')
  await expect(textProvider.getByRole('button', { name: 'DeepSeek', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(text.locator('#set-LLM_MODEL')).toHaveValue('deepseek-flash')
  await expect(textProvider.getByRole('button', { name: '本地 Ollama', exact: true })).toBeVisible()
  await textProvider.getByRole('button', { name: 'OpenAI', exact: true }).click()
  await expect(panel.locator('#set-LLM_BASE_URL')).toHaveValue('https://api.openai.com/v1')
  await expect(text.locator('#set-LLM_MODEL')).toHaveValue('gpt-4.1-mini')
  await panel.locator('#set-LLM_API_KEY').fill('test-text')
  await panel.locator('details.settings-drawer > summary', { hasText: '独立视觉模型' }).click()
  const vision = panel.getByRole('region', { name: '视觉模型' })
  await expect(vision.locator('#set-VISION_MODE')).toHaveValue('same')
  await expect(vision.locator('#set-VISION_PRESET')).toHaveCount(0)
  await vision.locator('#set-VISION_MODE').selectOption('separate')
  await vision.getByRole('button', { name: '千问 AI 平台（按量）', exact: true }).click()
  await expect(vision.locator('#set-VISION_BASE_URL')).toHaveValue('https://maas.qianwenaiapi.com/compatible-mode/v1')
  await expect(vision.locator('#set-VISION_MODEL')).toHaveValue('qwen3-vl-plus')
  await page.screenshot({ path: join(process.env.SETTINGS_QA_DIR || join(tmpdir(), 'zhenxun-settings-qa'), 'settings-vision-1440-light.png') })
  await panel.locator('#set-VISION_MODEL').fill('test-visual')
  await panel.locator('#set-VISION_API_KEY').fill('test-vision')
  await text.getByRole('button', { name: '读取模型列表' }).click()
  await expect(text.locator('datalist option')).toHaveAttribute('value', 'test-compatible-model')
  const modelChoice = text.getByRole('group', { name: '可选模型' }).getByRole('button', { name: 'test-compatible-model' })
  await modelChoice.click()
  await expect(modelChoice).toHaveAttribute('aria-pressed', 'true')
  await expect(text.locator('#set-LLM_MODEL')).toHaveValue('test-compatible-model')
  await expect(text.locator('datalist option')).toHaveAttribute('value', 'test-compatible-model')
  await expect(text.getByLabel('文本模型测试结果')).toHaveCount(0)
  await text.getByRole('button', { name: '测试连接' }).click()
  await expect(text.getByLabel('文本模型测试结果')).toContainText('连接正常')
  await expect(text.getByLabel('文本模型测试结果')).toContainText('工具调用 · 通过')
  await expect(text.getByLabel('文本模型测试结果')).not.toContainText('看图')
  await vision.getByRole('button', { name: '测试连接' }).click()
  await expect(vision.getByLabel('视觉模型测试结果')).toContainText('看图 · 通过')
  const [textProbe, visualProbe] = mock.requests.filter((entry) => entry.path === '/api/settings/llm/test')
  expect(textProbe.body.values).toMatchObject({ LLM_API_KEY: 'test-text', VISION_MODE: 'separate' })
  expect(textProbe.body.values).not.toHaveProperty('VISION_API_KEY')
  expect(visualProbe.body.values).toMatchObject({ VISION_API_KEY: 'test-vision' })
  expect(visualProbe.body.values).not.toHaveProperty('LLM_API_KEY')
  await panel.getByRole('button', { name: '保存', exact: true }).click()
  await expect(panel.locator('.settings-saved')).toBeVisible()
  const save = mock.requests.find((r) => r.method === 'PUT' && r.path === '/api/settings')
  expect(save.body.values).toMatchObject({
    LLM_PROVIDER: 'openai', LLM_PRESET: 'openai', LLM_MODEL: 'test-compatible-model', LLM_API_KEY: 'test-text',
    LLM_CAPABILITIES: 'tools=1', VISION_MODE: 'separate', VISION_PRESET: 'qwen', VISION_MODEL: 'test-visual',
    VISION_API_KEY: 'test-vision', VISION_CAPABILITIES: 'vision=1',
  })
  await expect(vision.locator('#set-VISION_API_KEY')).toHaveAttribute('placeholder', /已配置/)
  await vision.locator('#set-VISION_API_KEY').fill('test-inactive-vision-draft')
  await vision.locator('#set-VISION_MODE').selectOption('same')
  await expect(vision.locator('#set-VISION_API_KEY')).toHaveCount(0)
  await panel.getByRole('button', { name: '保存', exact: true }).click()
  await expect(panel.locator('.settings-saved')).toBeVisible()
  expect(mock.requests.filter((r) => r.method === 'PUT' && r.path === '/api/settings').at(-1).body.values).toEqual({ VISION_MODE: 'same' })
})

test('切换服务地址清除未保存密钥和上一配置的能力结果', async ({ page }) => {
  const mock = await start(page)
  await openSettings(page)
  const text = page.getByRole('region', { name: '文本模型' })
  const key = text.locator('#set-LLM_API_KEY')
  await key.fill('test-old-draft-key')
  await text.getByRole('button', { name: '测试连接' }).click()
  await expect(text.getByLabel('文本模型测试结果')).toContainText('看图 · 通过')

  await text.locator('#set-LLM_BASE_URL').fill('https://new-service.example/v1')
  await expect(key).toHaveValue('')
  await expect(key).toHaveAttribute('placeholder', '未配置')
  await expect(text.getByText('服务地址已更换，请使用这个服务的密钥。')).toBeVisible()
  await expect(text.getByLabel('文本模型测试结果')).toHaveCount(0)
  await text.getByRole('button', { name: '测试连接' }).click()
  await expect(text.getByLabel('文本模型测试结果')).toBeVisible()
  const probe = mock.requests.filter((entry) => entry.path === '/api/settings/llm/test').at(-1)
  expect(probe.body.values).toEqual({ LLM_BASE_URL: 'https://new-service.example/v1' })

  await key.fill('test-new-draft-key')
  await text.getByRole('button', { name: 'OpenAI', exact: true }).click()
  await expect(key).toHaveValue('')
  await expect(text.locator('#set-LLM_BASE_URL')).toHaveValue('https://api.openai.com/v1')
})

test('本机 Ollama 可以清除之前保存的云端密钥', async ({ page }) => {
  const mock = await start(page)
  mock.settingsValues.LLM_API_KEY = { configured: true, local_configured: true, source: 'local' }
  await openSettings(page)
  const text = page.getByRole('region', { name: '文本模型' })
  await text.getByRole('button', { name: '本地 Ollama', exact: true }).click()
  await expect(text.locator('#set-LLM_BASE_URL')).toHaveValue('http://localhost:11434')
  await expect(text.locator('#set-LLM_API_KEY')).toBeDisabled()
  await expect(text.locator('#set-LLM_API_KEY')).toHaveAttribute('placeholder', '本机 Ollama 无需 API Key')
  await text.getByRole('button', { name: '清除本地值' }).click()
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.locator('.settings-saved')).toBeVisible()
  const save = mock.requests.find((entry) => entry.path === '/api/settings' && entry.method === 'PUT')
  expect(save.body.values).toEqual({ LLM_PROVIDER: 'ollama', LLM_BASE_URL: 'http://localhost:11434', LLM_MODEL: 'qwen3.5:9b' })
  expect(save.body.clear).toEqual(['LLM_API_KEY'])
})

test('用途分配中的去一键安装本地模型按钮切换到本地 Ollama 与环境页签', async ({ page }) => {
  await start(page)
  await openSettings(page)
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  await dialog.getByRole('tab', { name: '用途分配' }).click()
  await expect(page).toHaveURL(/#\/settings\/routing$/)
  const routing = dialog.getByRole('region', { name: '视频与全局功能分配' })
  await routing.getByRole('button', { name: /去一键安装\/下载本地模型/ }).click()
  await expect(dialog.getByRole('tab', { name: '本地 Ollama 与环境' })).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveURL(/#\/settings\/env$/)
})

test('学习工作台右上角设置入口统一打开主设置弹窗', async ({ page }) => {
  await start(page)
  await openStudySection(page, 'knowledge')
  const embed = page.frameLocator('iframe[title="学习工作台"]')
  await embed.getByRole('button', { name: '设置', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('tab', { name: '云端 API' })).toHaveAttribute('aria-selected', 'true')
  await expect(embed.getByRole('dialog')).toHaveCount(0)
})

test('千问 AI 平台支持一键切换 DeepSeek 文本与 Qwen3-VL 视觉并复用单密钥', async ({ page }) => {
  const mock = await start(page)
  await openSettings(page)
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const text = dialog.getByRole('region', { name: '文本模型' })
  await text.getByRole('button', { name: '千问 AI 平台（按量）', exact: true }).click()
  const suite = dialog.getByRole('region', { name: '千问一站式组合' })
  await expect(suite).toBeVisible()
  await suite.getByRole('button', { name: 'DeepSeek 文本 + Qwen3-VL 视觉', exact: true }).click()
  await expect(text.locator('#set-LLM_MODEL')).toHaveValue('deepseek-v3')
  const vision = dialog.getByRole('region', { name: '视觉模型' })
  await expect(vision.locator('#set-VISION_MODE')).toHaveValue('separate')
  await expect(vision.locator('#set-VISION_MODEL')).toHaveValue('qwen3-vl-plus')
  await expect(vision.locator('#set-VISION_REUSE_KEY')).toHaveValue('on')
  await dialog.locator('#set-LLM_API_KEY').fill('test-qwen-single-key')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog.locator('.settings-saved')).toBeVisible()
  const save = mock.requests.find((entry) => entry.method === 'PUT' && entry.path === '/api/settings')
  expect(save.body.values).toMatchObject({
    LLM_PROVIDER: 'openai',
    LLM_PRESET: 'qwen',
    LLM_MODEL: 'deepseek-v3',
    LLM_API_KEY: 'test-qwen-single-key',
    VISION_MODE: 'separate',
    VISION_PRESET: 'qwen',
    VISION_MODEL: 'qwen3-vl-plus',
    VISION_REUSE_KEY: 'on',
  })
})

test('华为云 ModelArts Studio（MaaS）预设支持快捷配置、测试连接并持久化保存', async ({ page }) => {
  const mock = await start(page)
  await openSettings(page)
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const text = dialog.getByRole('region', { name: '文本模型' })
  await text.getByRole('button', { name: HUAWEI_PROVIDER, exact: true }).click()
  await expect(text.locator('#set-LLM_BASE_URL')).toHaveValue('https://api.modelarts-maas.com/openai/v1')
  await expect(text.locator('#set-LLM_MODEL')).toHaveValue('DeepSeek-V3')
  const suite = dialog.getByRole('region', { name: '华为云 MaaS 快捷配置' })
  await expect(suite).toBeVisible()
  await suite.getByRole('button', { name: HUAWEI_SPLIT, exact: true }).click()
  const vision = dialog.getByRole('region', { name: '视觉模型' })
  await expect(vision.locator('#set-VISION_MODE')).toHaveValue('separate')
  await expect(vision.locator('#set-VISION_MODEL')).toHaveValue('Qwen2.5-VL-72B-Instruct')
  await expect(vision.locator('#set-VISION_REUSE_KEY')).toHaveValue('on')
  await dialog.locator('#set-LLM_API_KEY').fill('test-maas-key')
  await text.getByRole('button', { name: '测试连接' }).click()
  await expect(text.getByLabel('文本模型测试结果')).toContainText('连接正常')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog.locator('.settings-saved')).toBeVisible()
  const save = mock.requests.find((entry) => entry.method === 'PUT' && entry.path === '/api/settings')
  expect(save.body.values).toMatchObject({
    LLM_PROVIDER: 'openai',
    LLM_PRESET: 'huawei-maas',
    LLM_BASE_URL: 'https://api.modelarts-maas.com/openai/v1',
    LLM_MODEL: 'DeepSeek-V3',
    LLM_API_KEY: 'test-maas-key',
    VISION_MODE: 'separate',
    VISION_PRESET: 'huawei-maas',
    VISION_MODEL: 'Qwen2.5-VL-72B-Instruct',
    VISION_REUSE_KEY: 'on',
  })
})

test('华为云 MaaS 的纯文本组合关闭视觉，切换双模型保留区域地址并同步学习工作台', async ({ page }) => {
  const mock = await start(page)
  await openSettings(page)
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const text = dialog.getByRole('region', { name: '文本模型' })
  const mode = dialog.locator('#set-VISION_MODE')
  const suite = dialog.getByRole('region', { name: '华为云 MaaS 快捷配置' })
  const textOnly = suite.getByRole('button', { name: /^DeepSeek-V3 文本（/ })
  await expect(mode).toHaveValue('same')
  await text.getByRole('button', { name: HUAWEI_PROVIDER, exact: true }).click()
  await expect(mode).toHaveValue('off')
  await expect(textOnly).toHaveAttribute('aria-pressed', 'true')
  if (process.env.SETTINGS_QA_DIR) {
    await dialog.screenshot({
      path: join(process.env.SETTINGS_QA_DIR, 'settings-huawei-preset.png'),
      mask: [dialog.locator('input, select')], maskColor: '#d8dee5',
    })
  }

  await dialog.locator('details.settings-drawer > summary', { hasText: '独立视觉模型' }).click()
  await mode.selectOption('separate')
  const vision = dialog.getByRole('region', { name: '视觉模型' })
  await vision.getByRole('button', { name: HUAWEI_PROVIDER, exact: true }).click()
  await expect(vision.locator('#set-VISION_MODEL')).toHaveValue('Qwen2.5-VL-72B-Instruct')
  const root = 'https://region.example.test/openai/v1'
  const textUrl = text.locator('#set-LLM_BASE_URL')
  const visionUrl = vision.locator('#set-VISION_BASE_URL')
  await textUrl.fill(root)
  await textOnly.click()
  await expect(mode).toHaveValue('off')
  await expect(textUrl).toHaveValue(root)
  await suite.getByRole('button', { name: HUAWEI_SPLIT, exact: true }).click()
  await expect(mode).toHaveValue('separate')
  await expect(textUrl).toHaveValue(root)
  await expect(visionUrl).toHaveValue(root)
  await expect(vision.locator('#set-VISION_REUSE_KEY')).toHaveValue('on')

  // Recall appends /chat/completions itself. It needs the root returned by the main settings PUT.
  await textUrl.fill(`${root}/chat/completions`)
  await text.locator('#set-LLM_API_KEY').fill('test-regional-maas-key')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog.locator('.settings-saved')).toBeVisible()
  await expect(textUrl).toHaveValue(root)
  await expect(visionUrl).toHaveValue(root)
  const recall = mock.requests.find((r) => r.method === 'PUT' && r.path === RECALL_SETTINGS)
  expect(recall.body).toMatchObject({
    provider: 'openai', baseUrl: root, model: 'DeepSeek-V3', apiKey: '',
    visionReviewApiModel: 'Qwen2.5-VL-72B-Instruct',
  })
  expect(JSON.stringify(recall.body)).not.toContain('test-regional-maas-key')
  await page.reload()
  await expect(textUrl).toHaveValue(root)
  await expect(visionUrl).toHaveValue(root)
  await expect(vision.locator('#set-VISION_MODEL')).toHaveValue('Qwen2.5-VL-72B-Instruct')
})

test('华为云 MaaS 同步学习工作台返回 503 时提示失败，主设置仍然可用', async ({ page }) => {
  const mock = await start(page)
  mock.recallSettingsError = '模拟服务暂不可用'
  await openSettings(page)
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const text = dialog.getByRole('region', { name: '文本模型' })
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await text.getByRole('button', { name: HUAWEI_PROVIDER, exact: true }).click()
  await text.locator('#set-LLM_API_KEY').fill('test-maas-sync-failure')
  await save.click()
  await expect(dialog.getByRole('alert')).toContainText('学习工作台同步失败')
  await expect(dialog).not.toContainText('已同步更新')
  expect(mock.requests.filter((r) => r.method === 'PUT' && r.path === RECALL_SETTINGS)).toHaveLength(1)
  expect(mock.recallSettings.model).toBe('deepseek-flash')
  await expect(save).toBeEnabled()
  await save.click()
  await expect(dialog.locator('.settings-saved')).toBeVisible()
  expect(mock.recallSettings.model).toBe('DeepSeek-V3')
  expect(mock.requests.filter((r) => r.method === 'PUT' && r.path === RECALL_SETTINGS)).toHaveLength(2)
  await page.reload()
  await expect(text.locator('#set-LLM_MODEL')).toHaveValue('DeepSeek-V3')
  await expect(text.locator('#set-LLM_API_KEY')).toHaveAttribute('placeholder', /已配置/)
  await expect(dialog.locator('#set-VISION_MODE')).toHaveValue('off')
  await text.locator('#set-LLM_MODEL').fill('test-recovered-model')
  await save.click()
  await expect(dialog.locator('.settings-saved')).toBeVisible()
  expect(mock.recallSettings.model).toBe('test-recovered-model')
})
