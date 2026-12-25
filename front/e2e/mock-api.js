// An in-browser stand-in for the backend: every /api request is answered here, so the tests run offline,
// cost nothing and give the same result every time. Responses follow backend/app.py's shapes.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { VIDEO_IMPORT_OVERVIEW } from '../src/lib/importProgress.js'

const FRAME = readFileSync(fileURLToPath(new URL('./fixtures/frame.jpg', import.meta.url)))
const CLIP = readFileSync(fileURLToPath(new URL('./fixtures/playback.mp4', import.meta.url))) // 40 s, for the player
const API_PATH = new URL(process.env.VITE_API_BASE || '/', 'http://localhost').pathname.replace(/\/$/, '')
const sse = (events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')

// Valid uncompressed ZIPs support offline downloads and DOCX fixtures without another dependency.
export function zipFiles(files) {
  const chunks = [], directory = []
  let offset = 0
  for (const [name, bytes] of files) {
    const filename = Buffer.from(name), body = Buffer.from(bytes)
    let crc = 0xffffffff
    for (const byte of body) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    crc = (crc ^ 0xffffffff) >>> 0
    const local = Buffer.alloc(30), central = Buffer.alloc(46)
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(filename.length, 26)
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8)
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(body.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(offset, 42)
    chunks.push(local, filename, body); directory.push(central, filename)
    offset += local.length + filename.length + body.length
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, central, end])
}

export function video(overrides = {}) {
  return {
    platform: 'bilibili', video_id: 'BV1TEST00001', canonical_url: 'https://www.bilibili.com/video/BV1TEST00001',
    title: '测试视频：柚子与药物', duration: 120, part: 1, parts: [{ index: 1, title: 'P1', duration: 120 }],
    cover: '', author: '测试作者', description: '一段用于端到端测试的视频', playable_duration: null, notes: [],
    stream_count: 1, has_audio: true, ...overrides,
  }
}

const slots = (n, duration, status) => Array.from({ length: n }, (_, i) => ({
  index: i, time: Math.round(((i + 0.5) / n) * duration * 1000) / 1000, status, reason: '',
}))

/** The default answer: intent decision → frames/transcript → a web search with verdicts → text. */
export function researchAnswer() {
  const results = [
    { title: 'Grapefruit Juice and Some Drugs Don\'t Mix', url: 'https://www.fda.gov/grapefruit', host: 'www.fda.gov', verdict: 'reliable', p: { reliable: 0.97, unreliable: 0.02, irrelevant: 0.01 } },
    { title: '震惊！这种水果和 85 种药相克', url: 'https://toutiao.example.com/a', host: 'toutiao.example.com', verdict: 'unreliable', p: { reliable: 0.2, unreliable: 0.7, irrelevant: 0.1 } },
    { title: '经常饭后腹胀是否属于肠胃损伤', url: 'https://farm.example.cn/b', host: 'farm.example.cn', verdict: 'irrelevant', p: { reliable: 0.05, unreliable: 0.1, irrelevant: 0.85 } },
  ]
  return [
    { type: 'progress.update', step: '整理画面', percent: 10, t: 0 },
    { type: 'tool_call.started', call_id: 'frames', tool_name: 'frames.select', t: 0.01 },
    { type: 'tool_call.input', call_id: 'frames', input: { kind: 'params', params: { scope: '整段视频' } }, t: 0.01 },
    { type: 'tool_call.output', call_id: 'frames', stdout: 'F001 00:07', exit_code: 0, t: 0.02 },
    { type: 'tool_call.completed', call_id: 'frames', result_count: 8, t: 0.02 },
    { type: 'tool_call.started', call_id: 'speech', tool_name: 'transcript.read', t: 0.03 },
    { type: 'tool_call.input', call_id: 'speech', input: { kind: 'params', params: { scope: '整段视频' } }, t: 0.03 },
    { type: 'tool_call.output', call_id: 'speech', stdout: '12 句', exit_code: 0, t: 0.04 },
    { type: 'tool_call.completed', call_id: 'speech', result_count: 4, t: 0.04 },
    { type: 'tool_call.started', call_id: 'intent', tool_name: 'decision.research_intent', t: 0.05 },
    { type: 'tool_call.output', call_id: 'intent', stdout: '需要先查资料再回答', exit_code: 0, data: { p: 0.82, needed: true }, t: 0.25 },
    { type: 'tool_call.completed', call_id: 'intent', result_count: 1, t: 0.25 },
    { type: 'tool_call.started', call_id: 'model0', tool_name: 'vision.deepseek-flash', t: 0.3 },
    { type: 'tool_call.output', call_id: 'model0', stdout: '请求工具：web_search', exit_code: 0, t: 3.1 },
    { type: 'tool_call.completed', call_id: 'model0', result_count: 8, t: 3.1 },
    { type: 'progress.update', step: '我来查一下资料。', percent: 40, t: 3.1 },
    { type: 'tool_call.started', call_id: 'tool1', tool_name: 'web.search', t: 3.2 },
    { type: 'tool_call.input', call_id: 'tool1', input: { kind: 'params', params: { query: 'grapefruit drug interaction' } }, t: 3.2 },
    { type: 'tool_call.output', call_id: 'tool1', stdout: '2 条', exit_code: 0, data: { query: 'grapefruit drug interaction', results }, t: 5.4 },
    { type: 'tool_call.completed', call_id: 'tool1', result_count: 2, t: 5.4 },
    { type: 'tool_call.started', call_id: 'model1', tool_name: 'vision.deepseek-flash', t: 5.5 },
    { type: 'assistant.message.delta', delta: '结论：会影响部分药物。\n\n', t: 7.0 },
    { type: 'assistant.message.delta', delta: '- 视频在 [00:30] 提到柚子会抑制 **CYP3A4**\n- FDA 说明见 https://www.fda.gov/grapefruit', t: 7.4 },
    { type: 'tool_call.output', call_id: 'model1', stdout: 'finish_reason=stop', exit_code: 0, t: 7.5 },
    { type: 'tool_call.completed', call_id: 'model1', result_count: 8, t: 7.5 },
    { type: 'run.completed', steps: 6, elapsed_ms: 7600, summary: '分析 8 帧 · 4 行语音 · deepseek-flash · 输入 1000 · 输出 100 tokens', t: 7.6 },
  ]
}

/** An answer that replays 01:00–01:01 slowly (4 frames) and takes a closer look at 00:10–00:20 (2 frames). */
export function replayAnswer() {
  const replay = { start: 60, end: 61, fps: 3, clipped: false, times: [60, 60.33, 60.67, 61],
    frames: ['00', '01', '02', '03'].map((n) => `/api/link-jobs/job1/replay/0006000-0006100-030/${n}.jpg`) }
  const view = { start: 10, end: 20, times: ['00:12', '00:17'], fallback: false, secs: [12.5, 17.5],
    frames: ['00001250', '00001750'].map((n) => `/api/link-jobs/job1/extra/${n}.jpg`) }
  return [
    { type: 'tool_call.started', call_id: 'replay1', tool_name: 'frames.replay', t: 0.1 },
    { type: 'tool_call.input', call_id: 'replay1', input: { kind: 'params', params: { start: '60', end: '61' } }, t: 0.1 },
    { type: 'tool_call.output', call_id: 'replay1', stdout: '复看 01:00–01:01', exit_code: 0, data: replay, t: 0.5 },
    { type: 'tool_call.completed', call_id: 'replay1', result_count: 4, t: 0.5 },
    { type: 'tool_call.started', call_id: 'view1', tool_name: 'frames.view', t: 0.6 },
    { type: 'tool_call.input', call_id: 'view1', input: { kind: 'params', params: { start: '00:10', end: '00:20', count: 2 } }, t: 0.6 },
    { type: 'tool_call.output', call_id: 'view1', stdout: '2 张画面', exit_code: 0, data: view, t: 0.9 },
    { type: 'tool_call.completed', call_id: 'view1', result_count: 2, t: 0.9 },
    { type: 'assistant.message.delta', delta: '他在 [01:00] 起跳。', t: 1.0 },
    { type: 'run.completed', steps: 2, elapsed_ms: 1100, summary: '慢放 4 帧 · 补看 2 帧', t: 1.1 },
  ]
}

/** Open the workspace rail settings dialog directly. */
export async function openSettings(page) {
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  if (!(await dialog.isVisible())) {
    await page.locator('.workspace-rail__settings').click()
  }
}

/** Open a scoped 「更多」 menu (e.g. step card actions), or fall back to opening settings directly. */
export async function openMore(page, label = '更多') {
  if (label === '更多') {
    await openSettings(page)
    return
  }
  const button = page.getByRole('button', { name: label, exact: true }).first()
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click()
}

export async function openBench(page, tab) {
  const handle = page.locator('.bench__handle')
  if ((await handle.getAttribute('aria-expanded')) !== 'true') await handle.click()
  await page.getByRole('tab', { name: tab }).click()
}

/** A written note (backend modules/notes): two sections, one with a figure and a formula, and a mind map. */
export function lectureNote() {
  return {
    title: '柚子与药物笔记', summary: '柚子抑制 CYP3A4，影响部分药物代谢。', video: { title: '测试视频：柚子与药物', duration: 120 },
    sections: [
      { id: 's1', title: '作用机制', start: 0, end: 60, points: ['柚子中的呋喃香豆素抑制 CYP3A4', '药物在体内浓度升高'], formulas: ['C_{max} \\uparrow'],
        examples: [], keywords: ['CYP3A4'], figures: [{ time: 30, caption: '酶的示意图', src: '/api/link-jobs/job1/extra/00003000.jpg' }] },
      { id: 's2', title: '实用建议', start: 60, end: 120, points: ['服药期间避免吃柚子'], formulas: [], examples: ['降压药：间隔不够仍有影响'], keywords: [], figures: [] },
    ],
    mindmap: { label: '柚子与药物', children: [{ label: '作用机制', children: [{ label: 'CYP3A4' }] }, { label: '实用建议' }] },
  }
}

const QWEN_PROVIDER = { value: 'qwen', label: '千问 AI 平台（按量）' }
const QWEN_PROFILE = { url: 'https://maas.qianwenaiapi.com/compatible-mode/v1', model: 'qwen3-vl-plus' }
const HUAWEI_MAAS_PROVIDER = { value: 'huawei-maas', label: '华为云 ModelArts Studio（MaaS）' }
const HUAWEI_MAAS_PROFILE = { url: 'https://api.modelarts-maas.com/openai/v1', model: 'DeepSeek-V3' }
const HUAWEI_MAAS_VISION_PROFILE = { ...HUAWEI_MAAS_PROFILE, model: 'Qwen2.5-VL-72B-Instruct' }
const SETTINGS_GROUPS = [
  { id: 'model', label: '模型与 API', fields: [
    { name: 'LLM_PROVIDER', label: '模型服务', type: 'select', options: [{ value: 'deepseek', label: 'DeepSeek / OpenAI 兼容' }, { value: 'openai', label: 'OpenAI 兼容' }, { value: 'ollama', label: '本地 Ollama' }], default: 'deepseek', hint: 'OpenAI 兼容的云端服务，或本机的 Ollama。' },
    { name: 'LLM_PRESET', label: '文本模型服务预设', type: 'select', default: 'deepseek',
      options: [{ value: 'deepseek', label: 'DeepSeek' }, HUAWEI_MAAS_PROVIDER, QWEN_PROVIDER, { value: 'openai', label: 'OpenAI' }],
      presets: { deepseek: { url: 'https://api.deepseek.com', model: 'deepseek-flash' }, 'huawei-maas': HUAWEI_MAAS_PROFILE, qwen: QWEN_PROFILE, openai: { url: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' } } },
    { name: 'LLM_BASE_URL', label: '服务地址', type: 'url', hint: 'DeepSeek 默认 https://api.deepseek.com；Ollama 默认 http://localhost:11434。' },
    { name: 'LLM_MODEL', label: '模型名', type: 'text', hint: 'DeepSeek 用 deepseek-flash；Ollama 用 qwen3.5:9b（需支持图片）。' },
    { name: 'LLM_API_KEY', label: 'API Key', type: 'secret', aliases: ['DEEPSEEK_API_KEY'], hint: 'Ollama 不需要。留空保留原值，点「清除」删除。' },
    { name: 'VISION_MODE', label: '视觉模式', type: 'select', default: 'same',
      options: [{ value: 'same', label: '与文本模型相同' }, { value: 'separate', label: '独立视觉模型' }, { value: 'off', label: '仅文字' }] },
    { name: 'VISION_PROVIDER', label: '视觉模型协议', type: 'select', default: 'openai',
      options: [{ value: 'openai', label: 'OpenAI 兼容' }, { value: 'ollama', label: '本地 Ollama' }] },
    { name: 'VISION_PRESET', label: '视觉模型服务预设', type: 'select', default: 'custom',
      options: [{ value: 'custom', label: '自定义' }, HUAWEI_MAAS_PROVIDER, QWEN_PROVIDER, { value: 'openai', label: 'OpenAI' }],
      presets: { custom: { url: '', model: '' }, 'huawei-maas': HUAWEI_MAAS_VISION_PROFILE, qwen: QWEN_PROFILE, openai: { url: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' } } },
    { name: 'VISION_BASE_URL', label: '视觉服务地址', type: 'url' },
    { name: 'VISION_MODEL', label: '视觉模型名', type: 'text' },
    { name: 'VISION_API_KEY', label: '视觉 API Key', type: 'secret' },
    { name: 'VISION_REUSE_KEY', label: '复用文本密钥', type: 'select', default: 'off',
      options: [{ value: 'off', label: '关闭' }, { value: 'on', label: '同服务复用' }] },
    { name: 'LLM_CAPABILITIES', label: '文本模型能力测试结果', type: 'text', internal: true },
    { name: 'VISION_CAPABILITIES', label: '视觉模型能力测试结果', type: 'text', internal: true },
    { name: 'TAVILY_API_KEY', label: 'Tavily Key', type: 'secret', hint: '联网搜索备用（tavily.com）。' },
    { name: 'OPENALEX_API_KEY', label: 'OpenAlex Key', type: 'secret', hint: '论文检索，带 key 约 1000 次/天。' },
    { name: 'CN_PROXY', label: '国内代理', type: 'url', hint: '小红书、视频号等需要国内 IP 的平台走这个代理。' },
    { name: 'ASR_BACKEND', label: '语音转写', type: 'select', default: 'auto', options: [
      { value: 'auto', label: '本机自动' },
      { value: 'qwen-local', label: 'Qwen3-ASR（本机）' },
      { value: 'mlx', label: 'MLX Whisper（Mac）' },
      { value: 'faster-whisper', label: 'Faster Whisper（本机 CPU）' },
      { value: 'paraformer', label: 'Paraformer（云端）' },
      { value: 'qwen-cloud', label: '千问 ASR（云端）' },
      { value: 'groq', label: 'Groq（云端）' },
    ] },
    { name: 'ASR_LOCAL_FALLBACK', label: '云端失败时', type: 'select', default: 'auto', options: [
      { value: 'auto', label: '自动选用本机千问或 Whisper' },
      { value: 'qwen-local', label: '仅用本机千问补转' },
      { value: 'whisper', label: '仅用本机 Whisper 补转' },
      { value: 'off', label: '不切换引擎' },
    ] },
    { name: 'QWEN_LOCAL_RUNTIME', label: 'Qwen3-ASR 本机运行时', type: 'select', default: 'auto', options: [
      { value: 'auto', label: '自动' }, { value: 'mlx', label: 'MLX（Apple Silicon）' }, { value: 'torch', label: 'PyTorch（CPU）' },
    ] },
    { name: 'QWEN_LOCAL_MODEL', label: 'Qwen3-ASR 模型路径', type: 'text' },
    { name: 'QWEN_LOCAL_ALIGNER', label: 'Qwen3 ForcedAligner 路径', type: 'text' },
    { name: 'QWEN_ASR_MODEL', label: '千问 ASR 模型', type: 'select', default: 'qwen-audio-3.1-asr-flash', options: [
      { value: 'qwen-audio-3.1-asr-flash', label: 'qwen-audio-3.1-asr-flash' },
      { value: 'qwen-audio-3.0-asr-flash', label: 'qwen-audio-3.0-asr-flash' },
    ] },
    { name: 'QWEN_ASR_API_KEY', label: '千问 ASR API Key', type: 'secret', hint: '留空时可复用同一千问 AI 平台的文本或独立视觉 API Key。' },
    { name: 'DASHSCOPE_API_KEY', label: 'Paraformer API Key', type: 'secret' },
    { name: 'GROQ_ASR_MODEL', label: 'Groq ASR 模型', type: 'select', default: 'whisper-large-v3-turbo', options: [
      { value: 'whisper-large-v3-turbo', label: 'whisper-large-v3-turbo' },
      { value: 'whisper-large-v3', label: 'whisper-large-v3' },
    ] },
    { name: 'GROQ_ASR_API_KEY', label: 'Groq ASR API Key', type: 'secret' },
  ] },
  { id: 'routing', label: '功能分流', fields: [
    { name: 'ROUTE_CHAT', label: '视频问答与核查', type: 'select', default: 'cloud' },
    { name: 'ROUTE_NOTES', label: '笔记与步骤整理', type: 'select', default: 'cloud' },
    { name: 'ROUTE_QUIZ', label: '出题与练习', type: 'select', default: 'cloud' },
    { name: 'ROUTE_VISION', label: '画面视觉理解', type: 'select', default: 'cloud' },
    { name: 'ROUTE_LIGHT', label: '轻量辅助', type: 'select', default: 'cloud' },
    { name: 'LOCAL_OLLAMA_MODEL', label: '本地 Ollama 模型', type: 'text', default: 'qwen3.5:9b' },
    { name: 'ROUTE_FALLBACK_CLOUD', label: '本地不可用时自动回退云端', type: 'select', default: 'on' },
  ] },
  { id: 'runtime', label: '本地运行', fields: [
    { name: 'OLLAMA_NUM_CTX', label: 'Ollama 上下文长度', type: 'number', default: '65536', hint: 'Ollama 的上下文窗口。' },
    { name: 'LLM_FIRST_TOKEN_TIMEOUT', label: '首字超时（秒）', type: 'number', hint: '等第一个字的最长时间。' },
    { name: 'LLM_TEMPERATURE', label: '采样温度', type: 'number', hint: '默认 0.3。' },
    { name: 'AGENT_MODE', label: '视频推理架构', type: 'select', default: 'classic', options: [
      { value: 'classic', label: '渐进观看（默认）' },
      { value: 'sequential', label: '顺序增量观看' },
      { value: 'two_stage', label: '顺序增量观看 + 独立复核' },
      { value: 'swarm', label: '蜂群并行观看' },
    ] },
    { name: 'DECISION', label: '决策模块', type: 'select', options: [{ value: 'on', label: '开启' }, { value: 'off', label: '关闭' }], hint: '过滤搜索结果、拦截注入。' },
    { name: 'BROWSER', label: '浏览器操作', type: 'select', options: [{ value: 'on', label: '需要时启动' }, { value: 'off', label: '关闭' }], hint: '扫码登录和部分平台解析要用无头浏览器。' },
    { name: 'RECIPE_ENABLED', label: '已有节点图与 Blender 联动', type: 'select', default: '0',
      options: [{ value: '0', label: '关闭（默认）' }, { value: '1', label: '开启' }],
      hint: '开启后可在本机使用已有节点图、脚本导出和 Blender Bridge 联动。「抄作业」对话命令已下线。' },
    { name: 'RECIPE_MODEL', label: '节点图修改模型', type: 'text' },
  ] },
]

export class MockApi {
  constructor(page) {
    this.page = page
    this.requests = [] // { method, path, body }
    this.sessions = [] // saved sessions: { summary, detail }
    this.sourceJobs = new Map() // video jobs attached to an existing conversation
    this.runs = [] // queued agent answers (event lists); the default answer when empty
    this.gate = null // when set, the next agent run waits for gate.release()
    this.heldRuns = new Map()
    this.linkError = null // when set, POST /api/link-jobs answers 422 with it
    this.previewTitle = '' // An untitled preview keeps the platform label until import.
    this.theme = 'system' // the choice already made in this browser, for emulateMedia; null: a first visit
    this.publicDemo = false // the web demo: /api/health says public, accounts are closed
    this.member = null // { name, questions, imports } once signed in
    this.oauth = [] // sign-in providers the server offers
    this.routing = null // optional /api/health routing summary for observability tests
    this.frames = 8
    this.cuts = [30, 75] // shot changes the mock reports
    // How cited moments can be looked at again (backend modules/media/playback); tests set 'original' to get a player.
    this.source = { state: 'cache', label: '缓存证据', message: '平台没有提供可播放的原视频，时间点只能查看抽取的画面和文字' }
    this.replayDelay = 0 // ms before /replay answers
    this.studios = [] // clip studio cards saved with their session (POST /studio)
    this.steps = null // the step cards once built (POST /steps); null: not yet
    this.samples = [] // ids of saved sessions offered as samples (public site)
    this.mediaBroken = false // /media answers 502 (an expired platform link)
    this.settingsError = null // when set, the next PUT /api/settings answers 400 with it
    this.recallSettingsError = null // the next Recall settings PUT returns 503 without updating Recall
    this.recallSettings = {
      provider: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash',
      hasApiKey: true, apiKeyPreview: '••••', visionReviewApiModel: '',
      generator: 'api', codeReviewer: 'api', assistProvider: 'api', visionReviewer: 'api',
      completionProvider: 'api', typeReviewProvider: 'api', reasoningEffort: 'none',
      ollamaUrl: 'http://127.0.0.1:11434', ollamaModel: 'qwen3.5:9b',
    }
    this.settingsValues = {
      LLM_PROVIDER: { value: 'deepseek', source: 'env', overridden_by_env: false },
      LLM_BASE_URL: { value: '', source: null, overridden_by_env: false },
      LLM_MODEL: { value: 'deepseek-flash', source: 'env', overridden_by_env: false },
      LLM_API_KEY: { configured: true, source: 'env', overridden_by_env: false },
      TAVILY_API_KEY: { configured: false, source: null, overridden_by_env: false },
      OPENALEX_API_KEY: { configured: false, source: null, overridden_by_env: false },
      CN_PROXY: { value: '', source: null, overridden_by_env: false },
      ASR_BACKEND: { value: '', source: null, overridden_by_env: false },
      ASR_LOCAL_FALLBACK: { value: '', source: null, overridden_by_env: false },
      QWEN_LOCAL_RUNTIME: { value: '', source: null, overridden_by_env: false },
      QWEN_LOCAL_MODEL: { value: '', source: null, overridden_by_env: false },
      QWEN_LOCAL_ALIGNER: { value: '', source: null, overridden_by_env: false },
      QWEN_ASR_MODEL: { value: '', source: null, overridden_by_env: false },
      QWEN_ASR_API_KEY: { configured: false, source: null, overridden_by_env: false },
      DASHSCOPE_API_KEY: { configured: false, source: null, overridden_by_env: false },
      GROQ_ASR_MODEL: { value: '', source: null, overridden_by_env: false },
      GROQ_ASR_API_KEY: { configured: false, source: null, overridden_by_env: false },
      ROUTE_CHAT: { value: 'cloud', source: null, overridden_by_env: false },
      ROUTE_NOTES: { value: 'cloud', source: null, overridden_by_env: false },
      ROUTE_QUIZ: { value: 'cloud', source: null, overridden_by_env: false },
      ROUTE_VISION: { value: 'cloud', source: null, overridden_by_env: false },
      ROUTE_LIGHT: { value: 'cloud', source: null, overridden_by_env: false },
      LOCAL_OLLAMA_MODEL: { value: 'qwen3.5:9b', source: null, overridden_by_env: false },
      ROUTE_FALLBACK_CLOUD: { value: 'on', source: null, overridden_by_env: false },
      OLLAMA_NUM_CTX: { value: '65536', source: null, overridden_by_env: false },
      LLM_FIRST_TOKEN_TIMEOUT: { value: '', source: null, overridden_by_env: false },
      LLM_TEMPERATURE: { value: '', source: null, overridden_by_env: false },
      DECISION: { value: '', source: null, overridden_by_env: false },
      BROWSER: { value: '', source: null, overridden_by_env: false },
    }
    this.suggestions = { status: 'failed', questions: [] } // no tailored questions: the general cards show
    this.notes = { status: 'none', message: '', progress: {}, note: null } // what /notes answers
    this.shotTimes = [] // moments of shot-fill keyframes the job adds after its uniform pass
    this.noteBoard = null // the editor's saved board (PUT /notes/board)
    this.chaptersStatus = 'done' // what /chapters answers; 'running' | 'done' | 'failed' in tests
    this.chaptersMessage = '' // a custom message, e.g. the reason for a failed build
    this.chapters = [ // the chapter list the mock reports (backend modules/chapters)
      { start: 0, end: 20, title: '开场', summary: '引入话题：柚子与药物' },
      { start: 20, end: 45, title: '背景介绍', summary: '柚子的营养成分和常见吃法' },
      { start: 45, end: 70, title: '作用机制', summary: 'CYP3A4 酶被抑制的过程' },
      { start: 70, end: 95, title: '相互影响', summary: '与常见药物的相互作用' },
      { start: 95, end: 120, title: '实用建议', summary: '服药期间该怎么吃柚子' },
    ]
    this.accounts = [
      { id: 'bilibili', label: 'B 站', purpose: '读更多评论', app: 'B 站 App', configured: false, source: null, user: '', expires: null, valid: null },
      { id: 'yuanbao', label: '腾讯元宝', purpose: '解析视频号链接', app: '微信', configured: true, source: 'env', user: '', expires: null, valid: null },
    ]
    this.loginPolls = ['waiting', 'scanned', 'done'] // states the QR login goes through, one per poll
  }

  /** The next agent run waits until the returned function is called. */
  holdNextRun() {
    let release
    const promise = new Promise((resolve) => { release = resolve })
    this.gate = { promise, release }
    return release
  }

  runsSent() {
    return this.requests.filter((r) => r.path === '/api/agent/runs').map((r) => r.body)
  }

  explicitRunsSent() {
    return this.runsSent().filter(({ question }) => question !== VIDEO_IMPORT_OVERVIEW)
  }

  snapshot(jobId, { done = false, v = video() } = {}) {
    return {
      job_id: jobId, video: v, running: !done, seq: 0,
      slots: slots(this.frames, v.duration, done ? 'ok' : 'pending'),
      coverage: { ok: done ? this.frames : 0, missing: 0, total: this.frames, pending: done ? 0 : this.frames, missing_ranges: [], reasons: {} },
      transcript: done ? { status: 'done', message: '已转写 12 句', count: 12 } : { status: 'running', message: '正在读取音轨', count: 0 },
    }
  }

  pictureVideo() {
    return video({ platform: 'local', video_id: 'job1', title: `早餐.png 等 ${this.frames} 张图片`, duration: this.frames, kind: 'images', image_count: this.frames,
      description: '燕麦加牛奶，早上十分钟搞定。', tags: ['早餐'], stats: { likes: 174 } })
  }

  jobEvents(v = this.pictures ? this.pictureVideo() : video()) {
    const events = [{ seq: 0, type: 'started', indexes: [] }]
    for (const s of slots(this.frames, v.duration, 'ok')) events.push({ seq: events.length, type: 'frame', index: s.index, time: s.time })
    if (this.pictures) {
      events.push({ seq: events.length, type: 'transcript', status: 'none', message: '图集没有语音', count: 0 })
      events.push({ seq: events.length, type: 'screentext', status: 'done', message: '识别到 2 段图片文字', count: 2 })
    } else events.push({ seq: events.length, type: 'transcript', status: 'done', message: '已转写 12 句', count: 12 })
    events.push({ seq: events.length, type: 'done', coverage: { ok: this.frames, missing: 0, total: this.frames, pending: 0, missing_ranges: [], reasons: {} } })
    // Shot fill (backend sample_with_shots): extra keyframes announced after the uniform pass, then taken.
    if (this.shotTimes.length) {
      const added = this.shotTimes.map((time, k) => ({ index: this.frames + k, time, status: 'pending', reason: '' }))
      events.push({ seq: events.length, type: 'slots', slots: added })
      for (const s of added) events.push({ seq: events.length, type: 'frame', index: s.index, time: s.time })
      const total = this.frames + added.length
      events.push({ seq: events.length, type: 'done', coverage: { ok: total, missing: 0, total, pending: 0, missing_ranges: [], reasons: {} } })
    }
    return events
  }

  async install() {
    if (this.theme) await this.page.addInitScript((theme) => localStorage.getItem('gongjing.theme') ?? localStorage.setItem('gongjing.theme', theme), this.theme)
    // Context-level, so the PDF export's popup (a new page) is answered too.
    await this.page.context().route((url) => url.pathname.startsWith(`${API_PATH}/api/`), (route) => this.handle(route))
  }

  async handle(route) {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname.slice(API_PATH.length)
    let body = null
    try {
      body = req.postDataJSON()
    } catch {
      body = req.postData()
    }
    this.requests.push({ method: req.method(), path, query: url.searchParams.toString(), body })
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) })
    const stream = (events) => route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(events) })

    if (path === '/api/health') return json({ ok: true, platforms: this.publicDemo ? ['bilibili', 'local'] : ['bilibili', 'wechat_channels', 'local'], ffmpeg: true, model: 'deepseek-flash', public: this.publicDemo,
      recipe_enabled: this.settingsValues.RECIPE_ENABLED?.value === '1',
      ...(this.publicDemo ? { user: this.member, oauth: this.oauth } : { agent_mode: this.settingsValues.AGENT_MODE?.value || 'classic', ...(this.routing ? { routing: this.routing } : {}) }) })
    if (path === '/api/auth/register' || path === '/api/auth/login') {
      this.member = { name: body.name, plan: 'free', label: '免费', questions: { used: 0, limit: 10 }, imports: { used: 0, limit: 3 } }
      return json({ ok: true, user: this.member })
    }
    if (path === '/api/auth/logout') { this.member = null; return json({ ok: true }) }
    if (path === '/api/auth/guest') {
      this.member = { name: '游客1234', plan: 'guest', label: '游客', questions: { used: 0, limit: 10 }, imports: { used: 0, limit: 5 }, uploads: { used: 0, limit: 1 } }
      return json({ ok: true, user: this.member })
    }
    if (path === '/api/sessions' && req.method() === 'GET') return json({ sessions: this.sessions.map((s) => s.summary) })
    if (path === '/api/search' && req.method() === 'GET') {
      const q = (url.searchParams.get('q') || '').trim()
      const limit = Number(url.searchParams.get('limit') || 8)
      if (!q) return json({ query: '', messages: [], notes: [] })
      const tokens = q.toLowerCase().split(/\s+/).filter(Boolean)
      const messages = []
      const notes = []
      for (const s of this.sessions) {
        for (const msg of s.detail.messages || []) {
          const text = String(msg.content || '')
          if (text && tokens.every((t) => text.toLowerCase().includes(t))) {
            const tsMatch = text.match(/\[(\d{1,2}):(\d{2})\]/)
            const time = tsMatch ? Number(tsMatch[1]) * 60 + Number(tsMatch[2]) : null
            messages.push({
              id: msg.id,
              session_id: s.summary.id,
              session_title: s.summary.title,
              role: msg.role || 'assistant',
              snippet: text,
              created: s.summary.updated,
              time,
            })
          }
        }
        if (s.note) {
          const sections = s.note.sections || []
          const hitSec = sections.find((sec) => {
            const hay = `${s.note.title || ''} ${sec.title || ''} ${(sec.points || []).join(' ')}`.toLowerCase()
            return tokens.every((t) => hay.includes(t))
          })
          const wholeHay = `${s.note.title || ''} ${s.note.summary || ''}`.toLowerCase()
          if (hitSec || tokens.every((t) => wholeHay.includes(t))) {
            notes.push({
              session_id: s.summary.id,
              root_session_id: s.summary.id,
              session_title: s.summary.title,
              note_title: s.note.title || s.summary.title,
              section_title: hitSec?.title || '',
              snippet: hitSec ? (hitSec.points || []).join(' · ') || hitSec.title : (s.note.summary || s.note.title || ''),
              time: typeof hitSec?.start === 'number' ? hitSec.start : null,
              updated: s.summary.updated,
            })
          }
        }
      }
      return json({ query: q, messages: messages.slice(0, limit), notes: notes.slice(0, limit) })
    }
    if (path === '/api/samples') return json({ samples: this.samples.map((id) => this.sessions.find((s) => s.summary.id === id).summary) })
    let m = path.match(/^\/api\/sessions\/(\w+)\/export$/)
    if (m) {
      const session = this.sessions.find((session) => session.summary.id === m[1])
      const ids = url.searchParams.has('ids') ? url.searchParams.get('ids').split(',').map(Number) : null
      if (ids && (!ids.length || ids.some((id) => !id))) return json({ detail: '请先选择问答' }, 400)
      const messages = (session?.detail.messages || []).filter((message) => ids === null || ids.includes(message.id))
      // The note export: md answers with a zip download, pdf with the print-styled page.
      const format = url.searchParams.get('format') || 'md'
      if (format === 'pdf') {
        return route.fulfill({
          status: 200, contentType: 'text/html; charset=utf-8',
          body: `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>测试视频：柚子与药物 · 笔记</title></head><body><h1>测试视频：柚子与药物</h1><p>打印页：在浏览器中另存为 PDF</p></body></html>`,
        })
      }
      return route.fulfill({
        status: 200, contentType: 'application/zip',
        headers: { 'Content-Disposition': 'attachment; filename="note.zip"; filename*=UTF-8\'\'%E7%AC%94%E8%AE%B0.zip' },
        body: zipFiles([['笔记.md', `# 视频笔记\n${messages.map((message) => `## ${message.role === 'user' ? '问' : '答'}\n${message.content}\n`).join('\n')}`], ['images/frame_000.jpg', FRAME]]),
      })
    }
    m = path.match(/^\/api\/sessions\/(\w+)$/)
    if (m && req.method() === 'GET') {
      const session = this.sessions.find((s) => s.summary.id === m[1])
      if (!session) return json({ detail: '会话不存在' }, 404)
      const children = [...this.sourceJobs.values()].filter((source) => source.sessionId === m[1])
        .sort((a, b) => a.order - b.order)
      if (!children.length) return json(session.detail)
      const { messages, task, ...root } = session.detail
      return json({ ...session.detail, session_id: m[1], sources: [root, ...children.map((source) => source.snapshot)] })
    }
    if (m && req.method() === 'DELETE') {
      this.sessions = this.sessions.filter((s) => s.summary.id !== m[1])
      return json({ ok: true })
    }
    if (path === '/api/links/resolve' && req.method() === 'POST') {
      // ResolvedVideo.public() only. Previewing a link must not start an import or add a session.
      return json(video({
        canonical_url: body.url, part: body.part ?? 1, title: this.previewTitle,
        ocr_mode: 'server', stats: {}, tags: [], kind: 'video', image_count: 0,
      }))
    }
    if (path === '/api/link-jobs' && req.method() === 'POST') {
      if (this.linkError) return json(this.linkError, 422)
      const { url, session_id: sessionId, source_order: order } = body
      const addLink = (id, title) => {
        const v = video({ title, canonical_url: url, video_id: new URL(url).pathname.replace(/\/$/, '').split('/').pop() })
        const snapshot = this.snapshot(id, { v })
        if (sessionId) this.sourceJobs.set(id, { sessionId, order: order ?? 0, snapshot })
        else this.addSession(id, { title })
        return json({ ...snapshot, session_id: sessionId || id })
      }
      if (this.batch) { // a separate media job for each link, with one history row per conversation
        this.batchUrls = [...(this.batchUrls || []), url]
        const n = this.batchUrls.length
        if (this.batch.fail?.includes(n)) return json({ detail: '链接解析失败' }, 422)
        return addLink(`multi${n}`, `教程${n}`)
      }
      const next = this.nextJob // a second import (a related video for 对照): its own id and title
      if (next) {
        this.nextJob = null
        return addLink(next.id, next.title)
      }
      this.addSession('job1', { title: video().title })
      return json(this.snapshot('job1'))
    }
    if (path === '/api/videos') {
      const raw = req.postDataBuffer()?.toString('utf8') || ''
      const field = (name) => {
        const match = raw.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r\\n]*)`))
        return match ? match[1] : ''
      }
      const filenameMatch = raw.match(/name="file"; filename="([^"]+)"/)
      const filename = filenameMatch ? filenameMatch[1] : 'clip.mp4'
      const title = filename.replace(/\.[^.]+$/, '') || 'clip'
      const sessionId = field('session_id')
      const order = Number(field('source_order') || 0)
      if (sessionId) {
        this.videoUploads = (this.videoUploads || 0) + 1
        const id = `upload${this.videoUploads}`
        const v = video({ platform: 'local', video_id: filename, title })
        const snapshot = this.snapshot(id, { v })
        this.sourceJobs.set(id, { sessionId, order, snapshot })
        return json({ ...snapshot, session_id: sessionId })
      }
      this.addSession('upload1', { title })
      return json(this.snapshot('upload1', { v: video({ platform: 'local', video_id: filename, title }) }))
    }
    if (path === '/api/images' && req.method() === 'POST') {
      // Uploaded pictures (backend modules/frames/images.py): an image job, no speech, text per picture.
      this.pictures = true
      this.uploadedImages = (req.postDataBuffer()?.toString('latin1').match(/filename="/g) || []).length
      this.addSession('job1', { title: this.pictureVideo().title })
      return json({ ...this.snapshot('job1', { v: this.pictureVideo() }), transcript: { status: 'none', message: '图集没有语音', count: 0 } })
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/events$/)
    if (m) {
      const child = this.sourceJobs.get(m[1])
      const v = child?.snapshot.video
      if (child) child.snapshot = this.snapshot(m[1], { done: true, v })
      return stream(this.jobEvents(v).filter((e) => e.seq >= Number(url.searchParams.get('since') || 0)))
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/(frames\/\d+|replay\/[\d-]+\/\d{2}|extra\/\d{8}(?:-(?:hd|md))?|crops\/\d{8}-[0-9a-f]{10})\.jpg$/)
    if (m) return route.fulfill({ status: 200, contentType: 'image/jpeg', body: FRAME })
    m = path.match(/^\/api\/link-jobs\/(\w+)\/notes(\/board|\/export)?$/)
    if (m) {
      if (m[2] === '/board') {
        if (req.method() === 'PUT') { this.noteBoard = body; return json({ saved: 1 }) }
      } else if (m[2] === '/export') {
        return route.fulfill({ status: 200, contentType: 'application/zip', body: 'PK' })
      } else if (req.method() === 'POST') {
        // Writing takes one status check: running now, done on the next GET.
        this.notesAsked = body
        this.notes = { status: 'running', message: '已整理第 1 节', progress: { done: 1, total: 4 }, note: null }
        return json({ ...this.notes, board: null })
      } else if (this.notes.status === 'running') {
        const answer = { ...this.notes, board: null }
        this.notes = { status: 'done', message: '已整理 2 节', progress: {}, note: lectureNote() }
        return json(answer)
      }
      return json({ ...this.notes, board: this.noteBoard })
    }
    if (path === '/api/link-jobs/job1/transcript' && req.method() === 'GET') {
      if (this.pictures) return json({ status: 'none', message: '图集没有语音', count: 0, segments: [] })
      const segments = [
        '今天聊聊柚子与药物。', '先看一个常见的问题。', '画面里有两种水果。', '左边是柚子。',
        '接下来看代谢示意图。', '这里是 CYP3A4。', '箭头表示代谢过程。', '再看这张对照表。',
        '第一列是药物名称。', '第二列是注意事项。', '请仔细阅读药品说明书。', '有疑问可以咨询药师。',
      ].map((text, i) => ({ start: i * 10, end: i * 10 + 8, text }))
      segments[5].original_text = '这里是 CYP 3A4。'
      segments[5].corrections = [{ from: 'CYP 3A4', to: 'CYP3A4', source: 'screentext_done' }]
      return json({ status: 'done', message: `已转写 ${segments.length} 句`, count: segments.length, segments })
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/texts$/)
    if (m) return json({ status: 'done', items: [{ index: 0, lines: ['燕麦 50 克', '牛奶 250 毫升'] }, { index: 1, lines: ['热量 320 千卡'] }].slice(0, this.frames) })
    m = path.match(/^\/api\/link-jobs\/(\w+)\/source$/)
    if (m && req.method() === 'DELETE') {
      this.source = { state: 'cache', label: '缓存证据', message: '上传的原视频已删除，时间点只能查看抽取的画面和文字' }
      return json(this.source)
    }
    if (m) return json(this.source)
    m = path.match(/^\/api\/link-jobs\/(\w+)\/media$/)
    if (m) {
      if (this.mediaBroken) return route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"upstream"}' })
      // Like the backend: byte ranges, so the player can seek.
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers().range || '')
      const first = range ? Number(range[1]) : 0
      const last = range && range[2] ? Math.min(Number(range[2]), CLIP.length - 1) : CLIP.length - 1
      return route.fulfill({
        status: range ? 206 : 200, contentType: 'video/mp4', body: CLIP.subarray(first, last + 1),
        headers: { 'accept-ranges': 'bytes', ...(range ? { 'content-range': `bytes ${first}-${last}/${CLIP.length}` } : {}) },
      })
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/attachments$/)
    if (m && req.method() === 'POST') {
      this.attached = (this.attached || 0) + 1
      const id = `a${String(this.attached).padStart(11, '0')}`
      return json({ id, url: `/api/link-jobs/${m[1]}/attachments/${id}.jpg`, width: 800, height: 450 })
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/attachments\/\w+\.jpg$/)
    if (m) return route.fulfill({ status: 200, contentType: 'image/jpeg', body: FRAME })
    m = path.match(/^\/api\/link-jobs\/(\w+)\/complete$/)
    if (m) return json({ completion: this.completion ?? '' }) // the grey Tab completion (backend modules/composer/complete.py)
    m = path.match(/^\/api\/link-jobs\/(\w+)\/suggestions$/)
    if (m) return json(this.suggestions) // backend modules/composer/suggest.py; tests set questions to see them
    m = path.match(/^\/api\/link-jobs\/(\w+)\/cuts$/)
    if (m) return json({ status: 'done', cuts: this.cuts, message: '' })
    const buildSteps = () => {
      this.steps = [
        { n: 1, time: 12, action: '点「数据」选项卡里的「数据验证」', detail: '', frame: 1,
          mark: { label: '数据验证', on: 'frame', x: 0.5, y: 0.1, w: 0.25, h: 0.1 } }, // backend modules/tutorials/step_marks.py
        { n: 2, time: 40.5, action: '把「允许」改成「序列」', detail: '来源选 A1:D1', frame: 3 },
      ]
    }
    const buildReview = () => {
      this.review = { status: 'done', message: '可能漏了 1 步 · 1 处缺参数', issues: [
        { kind: 'missing', time: 20, step: 1, note: '勾选「忽略空值」' },
        { kind: 'param', time: 41, step: 2, note: '来源要写 =$A$1:$D$1' },
      ] }
    }
    const stepsRecord = () => (this.steps ? { status: 'done', kind: 'operation', steps: this.steps, message: `${this.steps.length} 步` } : { status: 'none', steps: [], message: '' })
    m = path.match(/^\/api\/link-jobs\/(\w+)\/steps\/auto$/)
    if (m) { // backend modules/tutorials/steps_pipeline.py: tests set autoQueue (answers that still wait for the video)
      if (req.method() === 'POST') this.autoAsked = (this.autoAsked || 0) + 1
      let run
      if (!this.autoAsked) {
        run = { stage: 'idle', label: '', waiting: {}, rebuilt: false, message: '' } // nothing runs until the tab is shown
      } else if ((this.autoQueue || 0) > 0) {
        this.autoQueue -= 1
        run = { stage: 'queued', label: '等视频解析完', waiting: { screentext: 'running' }, rebuilt: false, message: '' }
      } else if (!this.steps) {
        buildSteps()
        run = { stage: 'review', label: '检查漏步和缺参数', waiting: {}, rebuilt: false, message: '' }
      } else {
        if (!this.review) buildReview()
        run = { stage: 'done', label: '完成', waiting: {}, rebuilt: false, message: '2 步' }
      }
      return json({ run, steps: stepsRecord(), review: this.review || { status: 'none', issues: [], message: '' } })
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/steps\/review$/)
    if (m) { // backend modules/tutorials/steps_review.py
      if (req.method() === 'POST') {
        this.reviewAsked = (this.reviewAsked || 0) + 1
        buildReview()
      }
      return json(this.review || { status: 'none', issues: [], message: '' })
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/steps$/)
    if (m) {
      if (req.method() === 'POST') buildSteps()
      return json(stepsRecord())
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/related$/)
    if (m) return json({ status: 'done', message: '', items: this.related || [] })
    if (path === '/api/blender/status') return json(this.blender || { available: false, connected: false })
    m = path.match(/^\/api\/link-jobs\/(\w+)\/recipe\/(apply|check)$/)
    if (m && req.method() === 'POST') {
      this.blenderCalls = [...(this.blenderCalls || []), m[2]]
      return json(m[2] === 'apply' ? { ok: true, output: '帧寻：节点已生成' } : this.checkResult)
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/recipe\/(revise|undo)$/)
    if (m && req.method() === 'POST') {
      this.reviseCalls = [...(this.reviseCalls || []), m[2] === 'revise' ? req.postDataJSON() : 'undo']
      if (m[2] === 'undo') return json({ ok: true })
      return json(this.revision)
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/recipe\/script$/)
    if (m) return route.fulfill({ status: 200, contentType: 'text/x-python', body: '# 帧寻 · 抄作业\nimport bpy\n' })
    m = path.match(/^\/api\/link-jobs\/(\w+)\/recipe(\/layout)?$/)
    if (m && m[2] && req.method() === 'PUT') {
      this.recipeLayouts = [...(this.recipeLayouts || []), req.postDataJSON().positions]
      return json({ ok: true })
    }
    if (m) return json(this.recipe || { status: 'none', message: '还没有抄作业' })
    m = path.match(/^\/api\/link-jobs\/(\w+)$/)
    if (m) {
      const job = this.sourceJobs.get(m[1])?.snapshot || this.sessions.find((s) => s.summary.id === m[1])?.detail
      if (job) return json({ ...job, screentext: { status: 'done', message: '', count: 3 } })
    }
    if (path === '/api/compare/check' && req.method() === 'POST') { // backend modules/tutorials/compare_check.py
      const urls = JSON.parse(req.postData() || '{}').urls || []
      this.checked = [...(this.checked || []), urls]
      const render = urls.some((u) => /render|BV1TEST00009/.test(u)) // a rendering tutorial among modelling ones
      const items = urls.map((u, i) => ({ url: u, ok: true, title: render && i === urls.length - 1 ? 'Blender 渲染设置' : `Blender 甜甜圈建模 第${i + 1}集`, about: render && i === urls.length - 1 ? '渲染设置' : '甜甜圈建模' }))
      return json(render
        ? { items, same: false, topic: 'Blender', message: '甲讲的是甜甜圈建模，乙讲的是渲染设置，不是同一个任务，对照意义不大' }
        : { items, same: true, topic: 'Blender 甜甜圈建模', message: '这几个教程都在讲：Blender 甜甜圈建模' })
    }
    if (path === '/api/compare') {
      if (req.method() === 'POST') {
        const ids = req.postDataJSON().ids
        this.compared = {
          status: 'done', ids, message: '2 个操作，1 个每个教程都有', summary: '先看甲打基础，再看乙学跨表。',
          videos: ids.map((id, i) => ({ id, title: i ? '另一个教程' : '这个教程', label: '甲乙丙丁戊'[i], steps: 2, trait: i ? '进阶' : '基础' })),
          rows: [
            { op: '输入函数', note: '甲先点单元格', cells: ids.map((_, i) => ({ n: 1, time: 12 + 18 * i, action: 'a', frame: 1 + i })) },
            { op: '绝对引用', note: '乙没讲', cells: ids.map((_, i) => (i ? null : { n: 2, time: 40.5, action: 'c', frame: 3 })) },
          ],
        }
      }
      return json(this.compared || { status: 'none', rows: [], message: '' })
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/step-comments$/)
    if (m) {
      if (req.method() === 'POST') {
        this.stepComments = {
          status: 'done', read: { comments: 9, danmaku: 110 }, message: '读了 9 条评论、110 条弹幕，2 条说卡住了',
          groups: [
            { step: 2, stuck: 1, fixes: 1, items: [
              { id: '4', source: 'danmaku', time: 41, text: '为什么我的序列选不了', kind: 'stuck', summary: '允许里选不了序列' },
              { id: '1', source: 'comment', author: '甲', likes: 30, text: 'WPS 要先点「有效性」', kind: 'fix', summary: 'WPS 里叫「有效性」' },
            ] },
            { step: 0, stuck: 1, fixes: 0, items: [{ id: '2', source: 'reply', author: '乙', text: '跨工作表怎么做', kind: 'stuck', summary: '跨工作表不会' }] },
          ],
        }
      }
      return json(this.stepComments || { status: 'none', groups: [], message: '' })
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/chapters$/)
    if (m && this.chapterFailureCount > 0) {
      this.chapterFailureCount -= 1
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' })
    }
    if (m) return json({
      status: this.chaptersStatus, chapters: this.chapters, summary: "整段视频介绍柚子与药物相互作用的原理。",
      message: this.chaptersMessage || (this.chaptersStatus === 'done' ? `已生成 ${this.chapters.length} 个章节` : ''),
    })
    m = path.match(/^\/api\/link-jobs\/(\w+)\/studio$/)
    if (m && req.method() === 'POST') {
      const body = req.postDataJSON()
      this.studios.push({ job: m[1], ...body })
      return json({ ok: true })
    }
    m = path.match(/^\/api\/link-jobs\/(\w+)\/replay$/)
    if (m && this.replayDelay) await new Promise((r) => setTimeout(r, this.replayDelay)) // a slow read, to cancel
    if (m && req.method() === 'POST') {
      const { start, end } = body
      const frames = [0, 1, 2, 3].map((i) => `/api/link-jobs/${m[1]}/replay/0000000-0000000-030/0${i}.jpg`)
      const data = { start, end, fps: 3, clipped: false, times: [0, 1, 2, 3].map((i) => Math.round((start + (i * (end - start)) / 3) * 100) / 100), frames }
      return json({ manual: 'replay', events: [
        { type: 'tool_call.started', call_id: 'manual1', tool_name: 'frames.replay', t: 0 },
        { type: 'tool_call.output', call_id: 'manual1', stdout: '复看', exit_code: 0, data, t: 0.4 },
        { type: 'tool_call.completed', call_id: 'manual1', result_count: 4, t: 0.4 },
      ] })
    }
    if (path === '/api/settings/llm/models') {
      return json({ models: ['test-compatible-model'] })
    }
    if (path === '/api/settings/llm/test') {
      const role = url.searchParams.get('role') || 'text'
      const mode = body.values?.VISION_MODE || this.settingsValues.VISION_MODE?.value || 'same'
      const checks = { connection: { ok: true, message: '连接正常' } }
      if (role === 'vision' || mode === 'same') checks.vision = { ok: true, message: '通过' }
      if (role === 'text') checks.tools = { ok: true, message: '通过' }
      return json({ checks, capabilities: Object.keys(checks).filter((name) => name !== 'connection').map((name) => name + '=1').join(',') })
    }
    if (path === '/api/environment/status' && req.method() === 'GET') {
      if (this.publicDemo) return json({ detail: 'forbidden' }, 403)
      return json({
        platform: 'darwin',
        arch: 'arm64',
        uvAvailable: true,
        items: [
          { id: 'ffmpeg', label: 'FFmpeg', purpose: '视频抽帧与切片', installed: true, installable: true, optional: false },
          { id: 'alcedo', label: 'Alcedo 多平台解析器', purpose: '核心兜底', installed: true, installable: true, optional: false },
          { id: 'study', label: '学习工作台组件', purpose: 'PyMuPDF', installed: true, installable: true, optional: false },
          { id: 'playwright', label: 'Chromium', purpose: '查证', installed: true, installable: true, optional: false },
          { id: 'asr_local', label: '本机语音转写与 OCR', purpose: 'Whisper', installed: true, installable: true, optional: false },
        ],
        job: null,
      })
    }
    if (path === '/api/settings' && req.method() === 'GET') {
      return json({ groups: this.publicDemo ? [] : SETTINGS_GROUPS, values: this.publicDemo ? {} : this.settingsValues, public: this.publicDemo, readonly: this.publicDemo })
    }
    if (path === '/api/settings' && req.method() === 'PUT') {
      if (this.publicDemo) return json({ message: '公开演示不能修改服务器配置' }, 403)
      if (this.settingsError) { const e = this.settingsError; this.settingsError = null; return json({ message: e }, 400) }
      const fields = {}
      for (const g of SETTINGS_GROUPS) for (const f of g.fields) fields[f.name] = f
      for (const [k, v] of Object.entries(body.values || {})) {
        const f = fields[k]
        if (!f) return json({ message: `未知的配置项：${k}` }, 400)
        if (f.type === 'secret') { if (v) this.settingsValues[k] = { configured: true, local_configured: true, source: 'local', overridden_by_env: false } }
        else {
          // local_config.validate stores the OpenAI-compatible root even when a completion URL was pasted.
          const value = ['LLM_BASE_URL', 'VISION_BASE_URL'].includes(k)
            ? v.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '') : v
          this.settingsValues[k] = { value, source: 'local', overridden_by_env: false }
        }
      }
      for (const k of (body.clear || [])) {
        const f = fields[k]
        if (!f) return json({ message: `未知的配置项：${k}` }, 400)
        if (f.type === 'secret') this.settingsValues[k] = { configured: false, source: null, overridden_by_env: false }
        else this.settingsValues[k] = { value: '', source: null, overridden_by_env: false }
      }
      return json({ values: this.settingsValues })
    }
    if (path === '/api/accounts') return json({ accounts: this.accounts })
    if (path === '/api/study/recall/api/ai/settings' && req.method() === 'GET') return json(this.recallSettings)
    if (path === '/api/study/recall/api/ai/settings' && req.method() === 'PUT') {
      if (this.recallSettingsError) {
        const detail = this.recallSettingsError
        this.recallSettingsError = null
        return json({ detail }, 503)
      }
      for (const key of Object.keys(this.recallSettings)) {
        if (key !== 'hasApiKey' && key !== 'apiKeyPreview' && body[key] != null) this.recallSettings[key] = body[key]
      }
      if (body.apiKey != null) {
        // Clearing Recall's own key allows it to inherit the primary provider's configured key.
        this.recallSettings.hasApiKey = Boolean(body.apiKey || this.settingsValues.LLM_API_KEY?.configured)
        this.recallSettings.apiKeyPreview = this.recallSettings.hasApiKey ? '••••' : ''
      }
      return json(this.recallSettings)
    }
    if (path === '/api/study/recall/api/ai/ollama') return json({ available: false, url: 'http://127.0.0.1:11434', version: '', models: [] })
    m = path.match(/^\/api\/accounts\/(\w+)\/login$/)
    if (m && req.method() === 'POST') {
      return json({ id: `login-${m[1]}`, platform: m[1], state: 'waiting', message: '', user: '', expires_in: 180,
        link: m[1] === 'bilibili' ? 'https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=k1' : '', qr: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="2" height="2"/></svg>' })
    }
    m = path.match(/^\/api\/accounts\/login\/login-(\w+)$/)
    if (m && req.method() === 'GET') {
      const state = this.loginPolls.length > 1 ? this.loginPolls.shift() : this.loginPolls[0]
      const out = { id: `login-${m[1]}`, platform: m[1], state, message: state === 'scanned' ? '已扫码，请在手机上确认登录' : '', user: '', expires_in: 170 }
      if (state === 'done') {
        const account = { ...this.accounts.find((a) => a.id === m[1]), configured: true, source: 'ui', user: '测试用户', valid: true, expires: 1800000000 }
        this.accounts = this.accounts.map((a) => (a.id === m[1] ? account : a))
        return json({ ...out, user: '测试用户', message: '登录成功', account })
      }
      return json(out)
    }
    if (m && req.method() === 'DELETE') return json({ ok: true })
    m = path.match(/^\/api\/agent\/runs\/([^/]+)\/stop$/)
    if (m && req.method() === 'POST') {
      const held = this.heldRuns.get(m[1])
      if (held) {
        held.stopped = true
        held.release()
      }
      return json({ ok: true, status: held ? 'stopped' : 'finished' })
    }
    if (path === '/api/agent/runs') {
      const messages = this.sessions.find((session) => session.summary.id === (body.session_id || body.video_id))?.detail.messages
      const turn = body.turn_id ? { turn_id: body.turn_id } : {}
      if (messages && (!body.turn_id || !messages.some((message) => message.role === 'user' && message.turn_id === body.turn_id))) {
        messages.push({ id: messages.length + 1, role: 'user', content: body.question, status: 'done', frames: body.scope?.frames || [],
          ...(typeof body.swarm === 'boolean' ? { swarm: body.swarm } : {}),
          ...turn })
      }
      const overview = body.question === VIDEO_IMPORT_OVERVIEW
      const gate = overview ? null : this.gate
      if (!overview) this.gate = null
      if (gate) {
        this.heldRuns.set(body.request_id, gate)
        await gate.promise
        this.heldRuns.delete(body.request_id)
      }
      const response = gate?.stopped ? [{ type: 'run.error', code: 'stopped', message: '已停止' }] : overview ? [
        { type: 'assistant.message.delta', delta: '视频概览已完成。' },
        { type: 'run.completed', elapsed_ms: 200, summary: '自动概览' },
      ] : this.runs.shift() || researchAnswer()
      const events = response.map((e) => ({ run_id: 'r1', ...e }))
      if (messages) {
        const sourceVideo = body.turn_id && (this.sourceJobs.get(body.video_id)?.snapshot.video
          || this.sessions.find((session) => session.summary.id === body.video_id)?.detail.video)
        const source = sourceVideo ? { id: body.video_id, title: sourceVideo.title, duration: sourceVideo.duration, kind: sourceVideo.kind || 'video' } : null
        messages.push({ id: messages.length + 1, role: 'assistant', content: events.filter((e) => e.type === 'assistant.message.delta').map((e) => e.delta).join(''),
          status: gate?.stopped ? 'stopped' : 'done', events, ...(source ? { source, source_order: body.source_order, ...turn } : {}) })
      }
      try {
        return await stream(events)
      } catch {
        return undefined // the page aborted the request (stop) while it was held
      }
    }
    return json({ detail: `mock has no route for ${req.method()} ${path}` }, 404)
  }

  /** A saved session as /api/sessions and /api/sessions/{id} return it. Message ids are assigned
   * like the backend's rows (from 1), so the export can name the turns to include. */
  addSession(id, { title = '历史会话', messages = [], note = null } = {}) {
    const v = video({ title, video_id: `BV1${id}` })
    this.sessions.push({
      summary: {
        id, created: Date.now() / 1000 - 3600, updated: Date.now() / 1000 - 60, title, author: '测试作者', platform: 'bilibili',
        video_id: v.video_id, part: 1, duration: v.duration, frames_ok: this.frames, frames_total: this.frames,
        cover_index: 0, transcript: 'done', questions: messages.filter((x) => x.role === 'user').length,
        last_question: [...messages].reverse().find((x) => x.role === 'user')?.content || '',
      },
      detail: { ...this.snapshot(id, { done: true, v }), task: '', messages: messages.map((m, i) => ({ id: i + 1, ...m })) },
      note,
    })
  }
}
