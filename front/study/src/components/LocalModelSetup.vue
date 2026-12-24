<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Download, Loader2, Play, RefreshCw, X } from 'lucide-vue-next'
import { formatModelSize, getLocalModelStatus, updateLocalModelJob } from '../services/models/localModels'
import type { LocalModelJob, LocalModelStatus, ModelRecommendation, ModelRoleId } from '../services/models/localModels'

const props = defineProps<{
  managed: boolean
  installed: Set<string>
  roleLabels: Record<ModelRoleId, string>
}>()
const emit = defineEmits<{
  catalog: [models: ModelRecommendation[]]
  refreshModels: []
  useLocalAddress: []
}>()

const status = ref<LocalModelStatus | null>(null)
const statusError = ref('')
const actionError = ref('')
const pending = ref(false)
const checking = ref(false)
const customModel = ref('')
const job = computed(() => status.value?.job ?? null)
const runningJob = computed(() => job.value?.status === 'running')
const busy = computed(() => pending.value || runningJob.value)
const downloadableModels = computed(() => status.value?.recommendations.filter((model) => !props.installed.has(model.model)) ?? [])
const recommendations = computed(() => downloadableModels.value.filter((model) => model.recommendedFor.length))
const otherModels = computed(() => downloadableModels.value.filter((model) => !model.recommendedFor.length))
const machineText = computed(() => {
  const machine = status.value?.machine
  if (!machine) return ''
  const knownPlatforms = { macos: 'macOS', windows: 'Windows', linux: 'Linux', other: '' }
  return [
    [knownPlatforms[machine.platform], machine.arch].filter(Boolean).join(' '),
    machine.memoryBytes ? `${Math.round(machine.memoryBytes / 1024 ** 3)} GiB 内存` : '',
    machine.freeDiskBytes ? `${formatModelSize(machine.freeDiskBytes)} 可用空间` : '',
  ].filter(Boolean).join(' · ')
})

let detector: AbortController | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let mounted = true

function setStatus(next: LocalModelStatus) {
  const previous = status.value
  status.value = next
  if (!previous) emit('catalog', next.recommendations)
  if ((!previous && next.job?.status === 'complete') ||
      (previous && (next.running !== previous.running ||
        (previous.job?.status === 'running' && next.job?.status === 'complete')))) {
    emit('refreshModels')
  }
}

async function refresh() {
  if (checking.value || pending.value) return
  clearTimeout(timer)
  const controller = new AbortController()
  detector = controller
  checking.value = true
  try {
    const next = await getLocalModelStatus(controller.signal)
    if (!controller.signal.aborted) {
      setStatus(next)
      statusError.value = ''
    }
  } catch (cause) {
    if (!controller.signal.aborted) statusError.value = cause instanceof Error ? cause.message : '检测失败'
  } finally {
    checking.value = false
    if (mounted && !pending.value && runningJob.value) timer = setTimeout(refresh, 1500)
  }
}

function refreshAll() {
  emit('refreshModels')
  void refresh()
}

async function run(action: 'setup' | 'pull' | 'cancel', model?: string) {
  if (pending.value || (action !== 'cancel' && runningJob.value)) return
  clearTimeout(timer)
  detector?.abort()
  pending.value = true
  actionError.value = ''
  try {
    const next = await updateLocalModelJob(action, model)
    if (!mounted) return
    if (status.value) setStatus({ ...status.value, job: next })
    if (action === 'pull' && next.status !== 'failed') customModel.value = ''
  } catch (cause) {
    if (mounted) actionError.value = cause instanceof Error ? cause.message : '请求失败'
  } finally {
    pending.value = false
    if (mounted) void refresh()
  }
}

function canRetry(value: LocalModelJob): boolean {
  return props.managed && (value.status === 'failed' || value.status === 'cancelled')
    && (value.kind === 'setup' ? Boolean(status.value?.setupSupported) : Boolean(status.value?.running && value.model))
}

function retry(value: LocalModelJob) {
  void run(value.kind, value.model)
}

onMounted(refresh)
onBeforeUnmount(() => {
  mounted = false
  detector?.abort()
  clearTimeout(timer)
})
</script>

<template>
  <section class="ollama-card" :class="{ ok: status?.running && managed }" aria-label="本机模型环境">
    <div class="local-head">
      <div>
        <strong>本机模型环境</strong>
        <p v-if="machineText" class="muted small">{{ machineText }}</p>
      </div>
      <button type="button" class="btn-ghost btn-sm" :disabled="checking || pending" @click="refreshAll">
        <Loader2 v-if="checking" :size="14" class="spin" aria-hidden="true" />
        <RefreshCw v-else :size="14" aria-hidden="true" />
        重新检测
      </button>
    </div>
    <p v-if="statusError" class="error-line" role="alert">{{ statusError }}</p>
    <p v-else-if="!status" class="muted small" role="status">正在检测本机环境…</p>
    <template v-else>
      <div v-if="!managed" class="local-head">
        <p class="muted small">一键安装与下载使用本机的 Ollama。当前地址指向其他服务。</p>
        <button type="button" class="btn-outline btn-sm" @click="emit('useLocalAddress')">使用本机地址</button>
      </div>
      <div v-else class="local-head">
        <p class="service-status" :class="status.running ? 'is-ok' : 'is-model-missing'">
          <i aria-hidden="true" />{{ status.running ? 'Ollama 运行中' : status.installed ? '已安装，尚未启动' : '尚未安装 Ollama' }}
        </p>
        <button v-if="!status.running && status.setupSupported" type="button" class="btn-dark btn-sm" :disabled="busy" @click="run('setup')">
          <Play v-if="status.installed" :size="14" aria-hidden="true" />
          <Download v-else :size="14" aria-hidden="true" />
          {{ status.installed ? '启动 Ollama' : '安装并启动 Ollama' }}
        </button>
      </div>
      <div v-if="managed && !status.running" class="local-head">
        <p v-if="status.setupHint" class="muted small">{{ status.setupHint }}</p>
        <a v-if="!status.setupSupported" href="https://ollama.com/download" target="_blank" rel="noopener noreferrer" class="small">前往 Ollama 官网下载</a>
      </div>
    </template>
    <div v-if="job" class="job-progress">
      <div class="local-head">
        <p :class="job.status === 'failed' ? 'error-line' : 'small'" :aria-live="job.status === 'running' ? 'off' : 'polite'">
          <strong v-if="job.model"><code>{{ job.model }}</code> · </strong>{{ job.message }}
        </p>
        <button v-if="job.kind === 'pull' && job.status === 'running'" type="button" class="btn-ghost btn-sm" :disabled="pending" @click="run('cancel')">
          <X :size="14" aria-hidden="true" /> 取消下载
        </button>
        <button v-else-if="canRetry(job)" type="button" class="btn-outline btn-sm" :disabled="busy" @click="retry(job)">重试</button>
      </div>
      <div v-if="job.status === 'running'" class="job-progress__bar">
        <progress :value="job.progress ?? undefined" max="100" :aria-label="job.kind === 'setup' ? '安装进度' : '下载进度'" />
        <span v-if="job.progress !== null" class="small">{{ Math.floor(job.progress) }}%</span>
      </div>
    </div>
    <p v-if="actionError" class="error-line" role="alert">{{ actionError }}</p>
  </section>

  <slot name="installed" />

  <section v-if="status && managed" class="local-catalog" aria-label="下载模型">
    <div v-if="recommendations.length" class="local-head">
      <h4>本机推荐模型</h4>
      <span v-if="!status.running" class="muted small">启动 Ollama 后可下载</span>
    </div>
    <ul v-if="recommendations.length" class="local-model-list">
      <li v-for="model in recommendations" :key="model.model" class="local-model-item">
        <div>
          <strong>{{ model.label }}</strong>
          <p class="muted small"><code>{{ model.model }}</code> · 约 {{ formatModelSize(model.sizeBytes) }}</p>
          <p class="muted small">{{ model.recommendedFor.map((role) => roleLabels[role]).join('、') }}</p>
        </div>
        <button type="button" class="btn-outline btn-sm" :aria-label="`下载 ${model.model}`" :disabled="!status.running || busy" @click="run('pull', model.model)">
          <Download :size="14" aria-hidden="true" /> 下载
        </button>
      </li>
    </ul>
    <details class="extra-models">
      <summary>下载其他模型</summary>
      <ul v-if="otherModels.length" class="local-model-list">
        <li v-for="model in otherModels" :key="model.model" class="local-model-item">
          <div>
            <strong>{{ model.label }}</strong>
            <p class="muted small"><code>{{ model.model }}</code> · 约 {{ formatModelSize(model.sizeBytes) }}</p>
            <p class="muted small">{{ model.roles.map((role) => roleLabels[role]).join('、') }}</p>
            <p v-if="model.fits === false" class="muted small">建议至少 {{ Math.round(model.minMemoryBytes / 1024 ** 3) }} GiB 内存，并预留下载空间。</p>
          </div>
          <button type="button" class="btn-outline btn-sm" :aria-label="`下载 ${model.model}`" :disabled="!status.running || busy" @click="run('pull', model.model)">
            <Download :size="14" aria-hidden="true" /> 下载
          </button>
        </li>
      </ul>
      <form class="settings-field custom-model" @submit.prevent="run('pull', customModel)">
        <label class="settings-label" for="local-custom-model">Ollama 模型名</label>
        <div class="input-row">
          <input id="local-custom-model" v-model.trim="customModel" spellcheck="false" maxlength="120" placeholder="例如 qwen3.5:9b" :disabled="!status.running || busy" required />
          <button type="submit" class="btn-outline btn-sm" :disabled="!status.running || busy || !customModel">下载模型</button>
        </div>
      </form>
    </details>
  </section>
</template>

<style scoped>
.local-head, .local-model-item, .job-progress__bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 2px 24px; min-width: 0; }
.local-head > div, .local-head > p { min-width: 0; }
.local-head strong, .local-head h4 { font-size: 15px; font-weight: 600; }
.local-catalog, .job-progress { display: grid; gap: 6px; min-width: 0; }
.local-model-list { margin: 0; padding: 0; border-top: 1px solid var(--line); list-style: none; }
.local-model-item { padding: 12px 0; border-bottom: 1px solid var(--line); }
.local-model-item > div { flex: 1 1 200px; overflow-wrap: anywhere; }
.local-model-item strong { font-size: 15px; font-weight: 600; }
.job-progress { padding: 12px 0; border-top: 1px solid var(--line); }
.job-progress__bar progress { flex: 1; min-width: 90px; }
.extra-models summary { padding: 12px 0; font-size: 14px; font-weight: 600; }
.custom-model { margin-top: 16px; }
</style>
