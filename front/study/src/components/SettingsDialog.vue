<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Check, Cloud, Code2, Cpu, ExternalLink, KeyRound, ListChecks, Loader2, MonitorCog, NotebookPen, RefreshCw, X } from 'lucide-vue-next'
import { useReviewStore } from '../stores/review'
import { aiRequest } from '../services/importers/aiImporter'
import type { AiSettings, ApiTestResult, JudgeEnvironment, OllamaStatus } from '../types'
import { buildJudgeEnvironment, fetchJudgeEnvironment } from '../services/judge/codeReview'
import type { QuizNavStyle } from '../services/db/uiPrefs'
import type { SettingsTab } from '../stores/reviewState'
import { formatModelSize, isManagedOllamaUrl, LOCAL_OLLAMA_URL, ollamaModelPage, OLLAMA_LIBRARY_URL } from '../services/models/localModels'
import type { ModelRecommendation, ModelRoleId } from '../services/models/localModels'
import type { QuizPreferences, QuizSettings } from '../frameSeekBridge'
import StudyFilter from './StudyFilter.vue'
import LocalModelSetup from './LocalModelSetup.vue'
import StudyQuizSettings from './StudyQuizSettings.vue'

const props = defineProps<{ quizSettings?: QuizSettings | null }>()
const emit = defineEmits<{
  'apply-quiz': [preferences: QuizPreferences]
  'cancel-quiz': []
  'settings-saved': []
}>()
const store = useReviewStore()
const embedded = window.parent !== window

type Preset = { id: string; label: string; provider: AiSettings['provider']; baseUrl: string; model?: string }
const presets: Preset[] = [
  { id: 'qwen', label: '千问 AI 平台', provider: 'openai', baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1', model: 'qwen3-vl-plus' },
  { id: 'qwen-token-plan', label: '千问 Token Plan', provider: 'openai', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', model: 'qwen3.8-max' },
  { id: 'deepseek', label: 'DeepSeek', provider: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
  { id: 'openai', label: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1' },
  { id: 'siliconflow', label: '硅基流动', provider: 'openai', baseUrl: 'https://api.siliconflow.cn/v1' },
  { id: 'moonshot', label: 'Moonshot', provider: 'openai', baseUrl: 'https://api.moonshot.cn/v1' },
  { id: 'zhipu', label: '智谱', provider: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  { id: 'dashscope', label: '阿里百炼', provider: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
]

type SettingsNavItem = { id: SettingsTab; label: string; icon: typeof Cloud }
const modelTabs: SettingsNavItem[] = [
  { id: 'api', label: '云端 API', icon: Cloud },
  { id: 'ollama', label: '本地 Ollama', icon: Cpu },
  { id: 'usage', label: '用途分配', icon: ListChecks },
]
const standardTabs: SettingsNavItem[] = [
  ...modelTabs,
  { id: 'judge', label: '代码运行', icon: Code2 },
  { id: 'interface', label: '界面', icon: MonitorCog },
]
const tabs = computed<SettingsNavItem[]>(() => props.quizSettings ? [
  { id: 'study', label: '出题', icon: NotebookPen },
  ...modelTabs,
] : standardTabs)
const quizTab = computed(() => Boolean(props.quizSettings && store.settingsTab === 'study'))

const navOptions: { id: QuizNavStyle; label: string; text: string; preview: string }[] = [
  { id: 'auto', label: '自动', text: '40 题以内显示数字，题多时用刻度条', preview: 'auto' },
  { id: 'numbers', label: '数字', text: '一排题号，点数字直接跳转', preview: 'numbers' },
  { id: 'strip', label: '刻度条', text: '每题一格，几百题也不换行', preview: 'strip' },
]

type ModelRole = {
  source: ModelRoleId
  localModel: 'ollamaModel' | 'codeReviewModel' | 'assistModel' | 'completionModel' | 'typeReviewModel' | 'visionReviewModel'
  apiModel?: 'reviewApiModel' | 'assistApiModel' | 'completionApiModel' | 'typeReviewApiModel' | 'visionReviewApiModel'
  label: string
  description: string
}

const modelRoles: ModelRole[] = [
  { source: 'generator', localModel: 'ollamaModel', label: '资料整理与出题', description: '提炼知识点、整理题库和生成练习' },
  { source: 'codeReviewer', localModel: 'codeReviewModel', apiModel: 'reviewApiModel', label: 'AI 判题', description: '评判文本题及编程题，默认也评判键入的计算和证明过程' },
  { source: 'visionReviewer', localModel: 'visionReviewModel', apiModel: 'visionReviewApiModel', label: '视觉判题', description: '评判题图、手写照片与画板作答。指定此模型后，键入的计算和证明也使用它' },
  { source: 'assistProvider', localModel: 'assistModel', apiModel: 'assistApiModel', label: '作答提示与背诵比对', description: '提示作答思路、续写和检查背诵遗漏' },
  { source: 'completionProvider', localModel: 'completionModel', apiModel: 'completionApiModel', label: '编程补全', description: '在代码编辑器中提供补全建议' },
  { source: 'typeReviewProvider', localModel: 'typeReviewModel', apiModel: 'typeReviewApiModel', label: '题型复核', description: '导入题库时标记需要确认的题型' },
]
const roleLabels = Object.fromEntries(modelRoles.map((role) => [role.source, role.label])) as Record<ModelRoleId, string>

const env = ref<JudgeEnvironment | null>(null)
const envLoading = ref(false)
const envError = ref('')
let envTimer: ReturnType<typeof setTimeout> | undefined

async function loadEnvironment() {
  envLoading.value = true
  envError.value = ''
  clearTimeout(envTimer)
  try {
    env.value = await fetchJudgeEnvironment()
    // Follow a running image build until it finishes.
    if (env.value.build.state === 'building' && store.settingsTab === 'judge') envTimer = setTimeout(loadEnvironment, 2000)
  } catch (cause) {
    envError.value = cause instanceof Error ? cause.message : '检测失败'
  } finally {
    envLoading.value = false
  }
}

async function startBuild() {
  try {
    await buildJudgeEnvironment()
  } catch (cause) {
    envError.value = cause instanceof Error ? cause.message : '无法开始构建'
  }
  await loadEnvironment()
}

const dialog = ref<HTMLElement | null>(null)
const saved = ref<AiSettings | null>(null)
const draft = ref<AiSettings | null>(null)
const apiKey = ref('')
const saving = ref(false)
const message = ref('')
const error = ref('')
const apiTest = ref<ApiTestResult | null>(null)
const apiTesting = ref(false)
const ollamaCheck = ref<{ url: string; status: OllamaStatus } | null>(null)
const ollamaChecking = ref(false)
const modelCatalog = ref<ModelRecommendation[]>([])
let ollamaRequestVersion = 0

const activePreset = computed(() => presets.find((preset) => preset.baseUrl === draft.value?.baseUrl)?.id ?? 'custom')
const dirty = computed(() => Boolean(apiKey.value.trim()) || JSON.stringify(draft.value) !== JSON.stringify(saved.value))
const ollama = computed(() => ollamaCheck.value?.url === draft.value?.ollamaUrl ? ollamaCheck.value?.status ?? null : null)
const installed = computed(() => new Set((ollama.value?.models ?? []).map((model) => model.name)))
const installedModels = computed(() => (ollama.value?.models ?? []).map((model) => ({
  ...model,
  uses: usedBy(model.name),
  source: embedded ? ollamaModelPage(model.name, modelCatalog.value) : null,
})))
const shouldCheckOllama = computed(() => {
  const settings = draft.value
  if (!settings) return false
  if (store.settingsTab === 'ollama') return true
  return store.settingsTab === 'usage' && modelRoles.some((role) =>
    settings[role.source] === 'ollama' && (role.source !== 'typeReviewProvider' || settings.localTypeReview),
  )
})
const apiModels = computed(() => apiTest.value?.models ?? [])
const modelCards = computed(() => (apiTest.value?.details ?? []).filter((model) => model.name || model.contextWindow || model.inputModalities.length))
const modelFilter = ref('')
const filteredModels = computed(() => {
  const query = modelFilter.value.trim().toLowerCase()
  return apiModels.value.filter((name) => !query || name.toLowerCase().includes(query)).slice(0, 80)
})
const selectedCard = computed(() => modelCards.value.find((model) => model.id === draft.value?.model))
const efforts: { id: AiSettings['reasoningEffort']; label: string }[] = [
  { id: 'none', label: '关闭' },
  { id: 'low', label: '低' },
  { id: 'high', label: '高' },
  { id: 'max', label: '最高' },
]

function formatTokens(value: number | null) {
  if (!value) return ''
  if (value >= 1_000_000) return `${Math.round(value / 1_048_576)}M`
  return `${Math.round(value / 1024)}K`
}

function usedBy(name: string) {
  const settings = draft.value
  if (!settings) return []
  return modelRoles.filter((role) =>
    settings[role.source] === 'ollama'
    && settings[role.localModel] === name
    && (role.source !== 'typeReviewProvider' || settings.localTypeReview),
  ).map((role) => role.label)
}

function rolesFor(model: string) {
  const entry = modelCatalog.value.find((item) => item.model === model)
  return entry ? modelRoles.filter((role) => entry.roles.includes(role.source)) : modelRoles
}

function assignModel(model: string, source: ModelRoleId | '') {
  const role = rolesFor(model).find((item) => item.source === source)
  if (!draft.value || !role || !installed.value.has(model)) return
  draft.value[role.source] = 'ollama'
  draft.value[role.localModel] = model
  if (role.source === 'typeReviewProvider') draft.value.localTypeReview = true
}

function useLocalAddress() {
  if (!draft.value) return
  draft.value.ollamaUrl = LOCAL_OLLAMA_URL
  void checkOllama()
}

function apiModelPlaceholder(role: ModelRole) {
  if (role.source === 'visionReviewer') {
    return draft.value?.provider === 'deepseek' ? '默认 · deepseek-flash' : '填写支持图像输入的模型 ID'
  }
  return `默认 · ${draft.value?.model || '未设置'}`
}

async function load() {
  error.value = ''
  try {
    const settings = await aiRequest<AiSettings>('/settings')
    saved.value = settings
    draft.value = { ...settings }
    store.aiSettings = settings
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '读取设置失败'
  }
}

function choosePreset(preset: Preset) {
  if (!draft.value) return
  draft.value.provider = preset.provider
  draft.value.baseUrl = preset.baseUrl
  draft.value.model = preset.model ?? (presets.some((item) => item.model === draft.value!.model) ? '' : draft.value.model)
  apiTest.value = null
}

function chooseCustom() {
  if (!draft.value) return
  draft.value.provider = 'openai'
  if (presets.some((preset) => preset.baseUrl === draft.value!.baseUrl)) draft.value.baseUrl = ''
  apiTest.value = null
}

async function testApi() {
  if (!draft.value) return
  apiTesting.value = true
  apiTest.value = null
  try {
    apiTest.value = await aiRequest<ApiTestResult>('/settings/test-api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: draft.value.baseUrl, model: draft.value.model, apiKey: apiKey.value.trim() || undefined }),
    })
  } catch (cause) {
    apiTest.value = { ok: false, error: cause instanceof Error ? cause.message : '测试失败' }
  } finally {
    apiTesting.value = false
  }
}

async function checkOllama() {
  const url = draft.value?.ollamaUrl
  if (!url) return
  const version = ++ollamaRequestVersion
  ollamaChecking.value = true
  try {
    const status = await aiRequest<OllamaStatus>(`/ollama?url=${encodeURIComponent(url)}`)
    if (version === ollamaRequestVersion) ollamaCheck.value = { url, status }
  } catch (cause) {
    if (version === ollamaRequestVersion) ollamaCheck.value = { url, status: { available: false, url, models: [], error: cause instanceof Error ? cause.message : '检测失败' } }
  } finally {
    if (version === ollamaRequestVersion) ollamaChecking.value = false
  }
}

async function save(extra: Record<string, unknown> = {}) {
  if (!draft.value) return
  saving.value = true
  error.value = ''
  message.value = ''
  try {
    const { hasApiKey: _has, apiKeyPreview: _preview, ...fields } = draft.value
    const body = { ...fields, ...(apiKey.value.trim() ? { apiKey: apiKey.value.trim() } : {}), ...extra }
    const settings = await aiRequest<AiSettings>('/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    saved.value = settings
    draft.value = { ...settings }
    store.aiSettings = settings
    apiKey.value = ''
    message.value = '已保存'
    void store.refreshAssistStatus()
    if (props.quizSettings) emit('settings-saved')
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '保存失败'
  } finally {
    saving.value = false
  }
}

function close() {
  if (props.quizSettings) emit('cancel-quiz')
  else store.settingsOpen = false
}

function onKey(event: KeyboardEvent) {
  if (event.key === 'Escape') close()
}

watch(() => store.settingsTab, (tab) => {
  message.value = ''
  if (tab === 'api' && !apiTest.value && saved.value?.hasApiKey) void testApi()
  if (tab === 'judge') void loadEnvironment()
})

watch(shouldCheckOllama, (required) => {
  if (required && !ollama.value) void checkOllama()
})

onMounted(async () => {
  window.addEventListener('keydown', onKey)
  await load()
  if (store.settingsTab === 'judge') void loadEnvironment()
  // Listing models is free, so show them as soon as a key is saved.
  if (store.settingsTab === 'api' && saved.value?.hasApiKey) void testApi()
  await nextTick()
  dialog.value?.querySelector<HTMLElement>('input, button')?.focus()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  clearTimeout(envTimer)
})
</script>

<template>
  <Teleport to="body">
    <div class="settings-backdrop" @click.self="close">
      <section ref="dialog" class="settings" role="dialog" aria-modal="true"
        :aria-label="quizSettings ? '出题设置' : undefined" :aria-labelledby="quizSettings ? undefined : 'settings-title'">
        <nav class="settings-nav" aria-label="设置分类">
          <h2 id="settings-title">设置</h2>
          <button
            v-for="tab in tabs"
            :key="tab.id"
            type="button"
            :aria-current="store.settingsTab === tab.id ? 'page' : undefined"
            @click="store.settingsTab = tab.id"
          >
            <component :is="tab.icon" :size="16" aria-hidden="true" />
            {{ tab.label }}
            <i
              v-if="tab.id === 'api' || tab.id === 'ollama'"
              class="nav-dot"
              :class="tab.id === 'api' ? (saved?.hasApiKey ? 'ok' : '') : ollama ? (ollama.available ? 'ok' : 'bad') : ''"
              aria-hidden="true"
            />
          </button>
          <p class="settings-nav__note">Key 只保存在本机后端，页面只拿到打码后的预览。</p>
        </nav>

        <div class="settings-body">
          <button type="button" class="icon-btn icon-btn--flat settings-close" aria-label="关闭设置" @click="close"><X :size="18" /></button>
          <StudyQuizSettings v-if="quizSettings" v-show="quizTab" :settings="quizSettings"
            @apply="emit('apply-quiz', $event)" @cancel="close" />
          <p v-if="!draft" v-show="!quizTab" class="muted">{{ error || '正在读取设置…' }}</p>

          <template v-else-if="store.settingsTab === 'api'">
            <header class="settings-head">
              <h3>云端 API</h3>
              <p class="muted">保存一个 API Key 后，整理出题、AI 判题、作答提示、编程补全和题型复核可以共用这里的默认模型。</p>
            </header>
            <div class="settings-field">
              <span class="settings-label">服务</span>
              <div class="chips">
                <button v-for="preset in presets" :key="preset.id" type="button" class="chip" :aria-pressed="activePreset === preset.id" @click="choosePreset(preset)">{{ preset.label }}</button>
                <button type="button" class="chip" :aria-pressed="activePreset === 'custom'" @click="chooseCustom">自定义</button>
              </div>
            </div>
            <label class="settings-field">
              <span class="settings-label">API 地址</span>
              <input v-model.trim="draft.baseUrl" type="url" placeholder="https://example.com/v1" spellcheck="false" />
              <small class="muted">填到 /v1 这一级，后面会自动拼接 /chat/completions。</small>
            </label>
            <label class="settings-field">
              <span class="settings-label">API Key</span>
              <span class="input-row">
                <KeyRound :size="16" aria-hidden="true" />
                <input v-model="apiKey" type="password" autocomplete="off" :placeholder="saved?.hasApiKey ? `已保存 ${saved.apiKeyPreview}，留空则不修改` : '粘贴你的 API Key'" />
              </span>
              <button v-if="saved?.hasApiKey" type="button" class="btn-ghost btn-sm danger settings-inline" @click="save({ apiKey: '' })">清除已保存的 Key</button>
            </label>
            <div class="settings-field">
              <div class="settings-label-row">
                <span class="settings-label">默认模型</span>
                <button type="button" class="btn-ghost btn-sm" :disabled="apiTesting || !draft.baseUrl" @click="testApi">
                  <Loader2 v-if="apiTesting" :size="14" class="spin" /><RefreshCw v-else :size="14" /> {{ apiTest ? '刷新列表' : '测试连接并获取模型' }}
                </button>
              </div>

              <div v-if="modelCards.length" class="model-cards" role="radiogroup" aria-label="选择模型">
                <button
                  v-for="model in modelCards"
                  :key="model.id"
                  type="button"
                  role="radio"
                  class="model-card"
                  :aria-checked="draft.model === model.id"
                  @click="draft.model = model.id"
                >
                  <span class="model-card__head">
                    <strong>{{ model.name || model.id }}</strong>
                    <Check v-if="draft.model === model.id" :size="16" aria-hidden="true" />
                  </span>
                  <code>{{ model.id }}</code>
                  <span class="model-card__tags">
                    <span v-if="model.contextWindow" class="chip chip--static">{{ formatTokens(model.contextWindow) }} 上下文</span>
                    <span v-if="model.maxOutput" class="chip chip--static">最长输出 {{ formatTokens(model.maxOutput) }}</span>
                    <span class="chip chip--static" :class="{ 'chip--good': model.inputModalities.includes('image') }">{{ model.inputModalities.includes('image') ? '可读图片' : '仅文本' }}</span>
                    <span v-if="model.effortLevels.length" class="chip chip--static">推理 {{ model.effortLevels.join(' / ') }}</span>
                  </span>
                </button>
              </div>

              <div v-else-if="apiModels.length" class="model-list">
                <input v-model="modelFilter" type="search" :placeholder="`在 ${apiModels.length} 个模型中搜索`" aria-label="搜索模型" />
                <div class="model-list__items" role="radiogroup" aria-label="选择模型">
                  <button v-for="name in filteredModels" :key="name" type="button" role="radio" :aria-checked="draft.model === name" @click="draft.model = name">
                    <code>{{ name }}</code><Check v-if="draft.model === name" :size="14" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <input v-model.trim="draft.model" list="api-models" placeholder="也可以直接填写模型名" spellcheck="false" aria-label="模型名" />
              <p v-if="apiTest" class="service-status" :class="apiTest.ok ? (apiTest.modelFound === false ? 'is-model-missing' : 'is-ok') : 'is-ollama-down'" role="status">
                <i aria-hidden="true" />
                <template v-if="apiTest.ok">
                  连接成功 · {{ apiTest.latencyMs }}ms · {{ apiTest.models?.length ?? 0 }} 个可用模型
                  <template v-if="apiTest.modelFound === false">，但列表里没有「{{ draft.model }}」</template>
                </template>
                <template v-else>{{ apiTest.error }}</template>
              </p>
              <p v-else-if="apiTesting" class="muted small">正在获取模型列表…</p>
              <p v-else-if="!saved?.hasApiKey" class="muted small">填好 Key 后点「测试连接并获取模型」，这里会列出可用模型。</p>
              <p v-if="selectedCard && !selectedCard.inputModalities.includes('image')" class="settings-callout">{{ selectedCard.name || selectedCard.id }} 不能读图片：上传截图或图片题时会失败，PDF 和 PPT 仍可通过文档解析读取。</p>
            </div>

            <template v-if="draft.provider === 'deepseek'">
              <div class="settings-field">
                <span class="settings-label">推理强度</span>
                <div class="segmented" role="radiogroup" aria-label="推理强度">
                  <button v-for="effort in efforts" :key="effort.id" type="button" role="radio" :aria-checked="draft.reasoningEffort === effort.id" :class="{ active: draft.reasoningEffort === effort.id }" @click="draft.reasoningEffort = effort.id">{{ effort.label }}</button>
                </div>
                <small class="muted">开启后模型先思考再整理，知识点和题目更严谨，但导入更慢、输出 token 更多。日常建议关闭或选「低」。</small>
              </div>
            </template>

            <label class="settings-field switch-row">
              <span>
                <span class="settings-label">联网查证知识点与答疑</span>
                <span class="muted small">答疑默认仅使用本题资料。选择自动联网或主动查证时，仅搜索公开学科概念，检索服务可能收费。知识图谱查证需配置 DeepSeek。</span>
              </span>
              <input v-model="draft.webSearch" type="checkbox" class="switch-input" />
            </label>
            <p v-if="draft.provider !== 'deepseek'" class="settings-callout">OpenAI 兼容服务没有文档解析接口：PDF 会先在本机提取文字层再发送；扫描版 PDF、PPT 和 DOC 需要 DeepSeek，或先导出为 PDF / DOCX。</p>
          </template>

          <template v-else-if="store.settingsTab === 'ollama'">
            <header class="settings-head">
              <h3>本地 Ollama</h3>
              <p v-if="embedded" class="muted">安装或连接 Ollama，查看模型的下载来源。</p>
              <p v-else class="muted">在这里安装环境、下载模型，并把已下载的模型分配给需要的功能。</p>
              <a v-if="embedded" :href="OLLAMA_LIBRARY_URL" target="_blank" rel="noopener noreferrer"
                class="btn-outline btn-sm ollama-source-link ollama-library-link">
                浏览 Ollama 模型库 <ExternalLink :size="14" aria-hidden="true" />
              </a>
            </header>

            <LocalModelSetup
              :managed="isManagedOllamaUrl(draft.ollamaUrl)"
              :installed="installed"
              :role-labels="roleLabels"
              @catalog="modelCatalog = $event"
              @refresh-models="checkOllama"
              @use-local-address="useLocalAddress"
            >
              <template #installed>
                <section v-if="ollama?.available && installedModels.length" class="installed-models" aria-labelledby="installed-model-title">
                  <h4 id="installed-model-title">已下载的模型</h4>
                  <ul>
                    <li v-for="model in installedModels" :key="model.name" class="installed-model">
                      <div>
                        <strong><code>{{ model.name }}</code></strong>
                        <p class="muted small">{{ [model.parameterSize, formatModelSize(model.size)].filter(Boolean).join(' · ') }}</p>
                        <div v-if="model.uses.length" class="chips">
                          <span v-for="use in model.uses" :key="use" class="chip chip--static">{{ use }}</span>
                        </div>
                      </div>
                      <a v-if="embedded" :href="model.source || OLLAMA_LIBRARY_URL" target="_blank" rel="noopener noreferrer"
                        :aria-label="model.source ? `查看 ${model.name} 的 Ollama 模型页` : `前往 Ollama 模型库查找 ${model.name} 的来源`"
                        class="btn-outline btn-sm ollama-source-link">
                        {{ model.source ? '下载来源' : '查找来源' }} <ExternalLink :size="14" aria-hidden="true" />
                      </a>
                      <StudyFilter v-else compact :label="`给 ${model.name} 分配用途`" placeholder="分配用途" model-value=""
                        :options="rolesFor(model.name).map(role => ({ value: role.source, label: role.label }))"
                        @update:model-value="source => assignModel(model.name, source)" />
                    </li>
                  </ul>
                </section>
                <p v-else-if="ollama?.error && !isManagedOllamaUrl(draft.ollamaUrl)" class="error-line" role="alert">{{ ollama.error }}</p>
              </template>
            </LocalModelSetup>

            <details class="settings-address" :open="!isManagedOllamaUrl(draft.ollamaUrl) || undefined">
              <summary>Ollama 服务地址</summary>
              <span class="input-row">
                <input v-model.trim="draft.ollamaUrl" type="url" aria-label="Ollama 地址" :placeholder="LOCAL_OLLAMA_URL" spellcheck="false" @keydown.enter.prevent="checkOllama" />
                <button type="button" class="btn-outline btn-sm" :disabled="ollamaChecking" @click="checkOllama">
                  <Loader2 v-if="ollamaChecking" :size="14" class="spin" /><RefreshCw v-else :size="14" /> 检测
                </button>
              </span>
              <small class="muted">也可以填写已有 Ollama 服务的局域网地址。</small>
              <p v-if="ollama?.available" class="service-status is-ok">
                <i aria-hidden="true" />已连接 · Ollama {{ ollama.version }} · {{ ollama.models.length }} 个模型
                <template v-if="ollama.latencyMs !== undefined"> · {{ ollama.latencyMs }} ms</template>
              </p>
            </details>

          </template>

          <template v-else-if="store.settingsTab === 'judge'">
            <header class="settings-head">
              <h3>代码运行与评判</h3>
              <p class="muted">编程题会按题目情况自动选择判题方式。</p>
            </header>
            <div class="judge-modes">
              <div class="judge-mode">
                <strong>有标准输入输出用例</strong>
                <p class="muted small">编辑器判题：在沙箱里运行代码，逐个比对输出，按通过比例计分。</p>
              </div>
              <div class="judge-mode">
                <strong>没有用例（如机器学习、绘图题）</strong>
                <p class="muted small">AI 评判：先在沙箱里真实运行，再让模型对照题目逐条检查要求、指出出错的行。</p>
              </div>
            </div>

            <section class="env-card" :class="{ ok: env?.docker.available && env.docker.imageReady }">
              <div class="usage__head">
                <strong>运行环境</strong>
                <button type="button" class="btn-ghost btn-sm" :disabled="envLoading" @click="loadEnvironment"><RefreshCw :size="14" /> 重新检测</button>
              </div>
              <p v-if="!env" class="muted small">{{ envError || '正在检测…' }}</p>
              <template v-else>
                <p class="service-status" :class="env.docker.available ? 'is-ok' : 'is-ollama-down'"><i aria-hidden="true" />{{ env.docker.available ? `Docker ${env.docker.version} 正在运行` : env.docker.error }}</p>
                <p v-if="env.docker.available" class="service-status" :class="env.docker.imageReady ? 'is-ok' : 'is-model-missing'">
                  <i aria-hidden="true" />{{ env.docker.imageReady ? `判题镜像 ${env.docker.image} 已就绪 · ${(env.docker.imageCreated ?? '').replace('T', ' ')}` : `还没有判题镜像 ${env.docker.image}` }}
                </p>
                <div class="chips env-packages">
                  <span v-for="item in env.packages" :key="item" class="chip chip--static">{{ item }}</span>
                </div>
                <p class="muted small">代码在一次性容器里运行：断网、只读文件系统、512MB 内存、1 个 CPU、18 秒超时，不会影响你的电脑。</p>
                <div v-if="env.docker.available" class="env-build">
                  <button type="button" class="btn-outline btn-sm" :disabled="env.build.state === 'building'" @click="startBuild">
                    <Loader2 v-if="env.build.state === 'building'" :size="14" class="spin" />
                    {{ env.build.state === 'building' ? '正在构建…' : env.docker.imageReady ? '重新构建镜像' : '构建判题镜像' }}
                  </button>
                  <span v-if="env.build.state === 'done'" class="service-status is-ok"><i aria-hidden="true" />构建完成</span>
                  <span v-else-if="env.build.state === 'failed'" class="service-status is-ollama-down"><i aria-hidden="true" />构建失败，看下方日志</span>
                  <span v-else-if="!env.docker.imageReady" class="muted small">首次构建需要下载约 1GB，几分钟。</span>
                </div>
                <pre v-if="env.build.log.length && env.build.state !== 'idle'" class="env-log">{{ env.build.log.join('\n') }}</pre>
                <p v-if="!env.docker.available" class="muted small">从 docker.com 安装 Docker Desktop 并打开，回到这里点「重新检测」，再构建判题镜像。没有 Docker 时 AI 评判仍可用，但只能看代码，不能运行。</p>
              </template>
            </section>

            <section class="usage">
              <label class="usage__head switch-row">
                <span>
                  <strong>手写题模式</strong>
                  <span class="muted small">考试手写的代码不写 import / #include。运行时自动补上代码里用到的常用库（只补用到的，行号不变），AI 评判也不会因为没写导入扣分。</span>
                </span>
                <input v-model="draft.autoImports" type="checkbox" class="switch-input" />
              </label>
            </section>

            <section class="usage">
              <div class="usage__head">
                <div>
                  <strong>AI 判题模型</strong>
                  <p class="muted small">{{ draft.codeReviewer === 'ollama' ? 'Ollama · ' + draft.codeReviewModel : '云端 API · ' + (draft.reviewApiModel || draft.model || '模型未设置') }}</p>
                </div>
                <button type="button" class="btn-ghost btn-sm" @click="store.settingsTab = 'usage'">调整用途分配</button>
              </div>
            </section>
          </template>

          <template v-else-if="store.settingsTab === 'interface'">
            <header class="settings-head">
              <h3>界面</h3>
              <p class="muted">这些设置只保存在当前浏览器，立即生效。</p>
            </header>
            <div class="settings-field">
              <span class="settings-label">作答时的题号导航</span>
              <div class="nav-options" role="radiogroup" aria-label="题号导航">
                <button v-for="option in navOptions" :key="option.id" type="button" role="radio" class="nav-option" :aria-checked="store.uiPrefs.quizNav === option.id" @click="store.setUiPrefs({ quizNav: option.id })">
                  <span class="nav-preview" :class="`nav-preview--${option.preview}`" aria-hidden="true">
                    <template v-if="option.preview === 'numbers'"><i v-for="n in 6" :key="n" :class="{ on: n === 3, done: n < 3 }">{{ n }}</i></template>
                    <template v-else-if="option.preview === 'strip'"><i v-for="n in 18" :key="n" :class="{ on: n === 7, done: n < 7 }" /></template>
                    <template v-else><i v-for="n in 4" :key="n" :class="{ on: n === 2, done: n < 2 }">{{ n }}</i><b>…</b><i v-for="n in 8" :key="`s${n}`" class="tick" /></template>
                  </span>
                  <strong>{{ option.label }}</strong>
                  <span class="muted small">{{ option.text }}</span>
                </button>
              </div>
            </div>
            <label class="settings-field switch-row">
              <span>
                <span class="settings-label">答一题判一题（即时判题）</span>
                <span class="muted small">开启后每做一题即可立刻查看对错与解析；关闭则全部做完交卷，作答期间后台自动预判。</span>
              </span>
              <input
                type="checkbox"
                class="switch-input"
                :checked="store.uiPrefs.gradingMode === 'instant'"
                @change="store.setUiPrefs({ gradingMode: ($event.target as HTMLInputElement).checked ? 'instant' : 'submit' })"
              />
            </label>
            <label class="settings-field switch-row">
              <span>
                <span class="settings-label">选完自动下一题</span>
                <span class="muted small">单选题和判断题点选后自动跳到下一题；多选题、最后一题或逐题判模式不会跳。</span>
              </span>
              <input type="checkbox" class="switch-input" :checked="store.uiPrefs.autoAdvance" @change="store.setUiPrefs({ autoAdvance: ($event.target as HTMLInputElement).checked })" />
            </label>
          </template>

          <template v-else-if="store.settingsTab === 'usage'">
            <header class="settings-head">
              <h3>用途分配</h3>
              <p class="muted">各项功能可共用默认模型，也可以单独指定 API 模型或使用已有的 Ollama 模型。</p>
            </header>

            <div class="settings-callout usage-summary">
              <div>
                <strong>{{ draft.provider === 'deepseek' ? 'DeepSeek' : '云端 API' }} · {{ draft.model || '模型未设置' }}</strong>
                <p>{{ saved?.hasApiKey ? '已保存 API Key。文本用途选用的本地模型不可用时，自动切回云端。' : '保存 API Key 后可启用云端模型。已有本地模型也可以单独使用。' }}</p>
              </div>
              <button type="button" class="btn-outline btn-sm" @click="store.settingsTab = 'api'">{{ saved?.hasApiKey ? '查看云端配置' : '配置 API Key' }}</button>
            </div>

            <section v-for="role in modelRoles" :key="role.source" class="usage usage-config" :aria-label="role.label">
              <div class="usage__head">
                <div><strong>{{ role.label }}</strong><p class="muted small">{{ role.description }}</p></div>
                <label v-if="role.source === 'assistProvider'" class="switch-row">
                  <input type="checkbox" class="switch-input" aria-label="启用作答辅助" :checked="store.assist.enabled" @change="store.setAssist({ enabled: ($event.target as HTMLInputElement).checked })" />
                </label>
                <label v-else-if="role.source === 'typeReviewProvider'" class="switch-row">
                  <input v-model="draft.localTypeReview" type="checkbox" class="switch-input" aria-label="启用题型复核" />
                </label>
              </div>
              <template v-if="role.source !== 'typeReviewProvider' || draft.localTypeReview">
                <div class="segmented usage-source" role="group" :aria-label="role.label + '的模型来源'">
                  <button type="button" :class="{ active: draft[role.source] !== 'ollama' }" :aria-pressed="draft[role.source] !== 'ollama'" @click="draft[role.source] = 'api'">云端 API</button>
                  <button type="button" :class="{ active: draft[role.source] === 'ollama' }" :aria-pressed="draft[role.source] === 'ollama'" @click="draft[role.source] = 'ollama'">本地 Ollama</button>
                </div>
                <template v-if="draft[role.source] === 'ollama'">
                  <label class="model-field usage-model">
                    <input v-model.trim="draft[role.localModel]" list="ollama-models" spellcheck="false" :aria-label="role.label + '的本地模型'" />
                    <span v-if="ollama" class="model-state" :class="installed.has(draft[role.localModel]) ? 'ok' : 'missing'">
                      {{ !ollama.available ? '未连接' : installed.has(draft[role.localModel]) ? '已安装' : '未安装' }}
                    </span>
                    <span v-else-if="ollamaChecking" class="model-state muted">检测中</span>
                  </label>
                  <p v-if="role.source !== 'visionReviewer' && saved?.hasApiKey && ollama && (!ollama.available || !installed.has(draft[role.localModel]))" class="muted small">
                    云端备用模型 <code>{{ (role.apiModel && draft[role.apiModel]) || draft.model }}</code>
                  </p>
                  <p v-if="role.source === 'generator'" class="muted small">本地模型可整理 DOCX、Markdown、TXT 和有文字层的 PDF。</p>
                  <p v-if="role.source === 'completionProvider'" class="muted small">本地补全需使用支持 FIM 的代码模型。</p>
                  <p v-if="role.source === 'visionReviewer'" class="muted small">请选择支持图像输入的模型。作答图片只发给配置的 Ollama 服务。</p>
                </template>
                <label v-else-if="role.apiModel" class="model-field usage-model">
                  <span class="muted small">{{ role.source === 'visionReviewer' ? '视觉判题模型' : 'API 模型（可选）' }}</span>
                  <input v-model.trim="draft[role.apiModel]" list="api-models" spellcheck="false" maxlength="120" :aria-label="role.label + '的 API 模型'" :placeholder="apiModelPlaceholder(role)" />
                </label>
                <p v-else class="muted small">使用默认模型 <code>{{ draft.model || '未设置' }}</code>。</p>
              </template>
              <label v-if="role.source === 'assistProvider' && store.assist.enabled" class="check">
                <input type="checkbox" :checked="store.assist.autoComplete" @change="store.setAssist({ autoComplete: ($event.target as HTMLInputElement).checked })" /> 写简答或作文时停顿片刻自动续写
              </label>
            </section>
          </template>

          <datalist id="api-models"><option v-for="name in apiModels" :key="name" :value="name" /></datalist>
          <datalist id="ollama-models"><option v-for="model in ollama?.models ?? []" :key="model.name" :value="model.name" /></datalist>

          <footer v-if="draft && !quizTab && store.settingsTab !== 'interface'" class="settings-foot">
            <p v-if="error" class="error-line" role="alert">{{ error }}</p>
            <p v-else-if="message && !dirty" class="service-status is-ok" role="status"><i aria-hidden="true" />{{ message }}</p>
            <p v-else-if="dirty" class="muted small">有未保存的修改</p>
            <button type="button" class="btn-ghost" @click="close">关闭</button>
            <button type="button" class="btn-dark" :disabled="saving || !dirty" @click="save()">{{ saving ? '保存中…' : '保存' }}</button>
          </footer>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.usage-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  overflow-wrap: anywhere;
}

.usage-summary p {
  margin: 2px 0 0;
}

.usage-config {
  padding-block: 12px;
}

.usage-source {
  align-self: center;
  justify-self: start;
}

.usage-model {
  flex-wrap: wrap;
}

.usage-model input {
  width: min(100%, 320px);
  min-width: 0;
}

.settings-address > summary {
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
}

.settings-address .input-row {
  margin-top: 8px;
}

.installed-models,
.installed-models ul {
  display: grid;
  gap: 8px;
}

.installed-models h4,
.installed-models p,
.installed-models ul {
  margin: 0;
}

.installed-models ul {
  list-style: none;
  padding: 0;
}

.installed-model {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}

.installed-model > div {
  min-width: 0;
  overflow-wrap: anywhere;
}

.installed-model .chips {
  margin-top: 6px;
}

.ollama-source-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  text-decoration: none;
  white-space: nowrap;
}

.ollama-library-link { margin-top: 10px; }

.ollama-source-link:is(:hover, :focus-visible) {
  color: #fff;
  background: #191919;
  border-color: #191919;
}

.ollama-source-link:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }

@media (min-width: 721px) {
  .usage-config {
    grid-template-columns: minmax(0, 1fr) max-content;
    column-gap: 16px;
  }

  .usage-config > :not(.usage__head, .usage-source),
  .usage-config:has(.switch-row) > .usage__head,
  .usage-config:has(.switch-row) > .usage-source {
    grid-column: 1 / -1;
  }
}

@media (max-width: 720px) {
  .settings-nav button {
    flex: none;
    white-space: nowrap;
  }
}
</style>
