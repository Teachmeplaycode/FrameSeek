<script setup lang="ts">
import { accountBanksEnabled, publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import { isDynamicModuleLoadError } from '../services/moduleLoadError'
import { requestStudyImport, requestStudyLogin } from '../services/hostMessages'
import { needsAccount, takeFiles, waitingFiles } from '../services/importers/intake'
import { stepShare, stepText } from '../services/importers/importStep'
import { computed, onMounted, watch } from 'vue'
import { ArrowRight, BrainCircuit, Check, Loader2, Minus, Plus, Swords, X } from 'lucide-vue-next'
import FileDrop from '../components/FileDrop.vue'
import AiImportSettings from '../components/AiImportSettings.vue'
import ImportNotices from '../components/ImportNotices.vue'
import MasteryRing from '../components/MasteryRing.vue'
import QuestionTypePicker from '../components/QuestionTypePicker.vue'
import { useNarrow } from '../services/narrow'
import { useReviewStore } from '../stores/review'
import { MATH_QUESTION_TYPES, READING_WRITING_QUESTION_TYPES, type ImportMode, type QuestionType, type StudySet } from '../types'
import { questionTypePickerOptions } from '../services/questions/typePickerOptions'

const props = defineProps<{ embedded?: boolean }>()

const store = useReviewStore()
const narrow = useNarrow()

const typeOptions = questionTypePickerOptions(['choice', 'true_false', 'blank', 'short', 'code', ...MATH_QUESTION_TYPES, ...READING_WRITING_QUESTION_TYPES])

const materialMode = computed(() => store.importMode === 'material')
const canSearchPractice = computed(() => store.aiSettings?.provider === 'deepseek' && store.aiSettings.hasApiKey)
const includesReading = computed(() => store.materialOptions.types.includes('reading'))
watch(canSearchPractice, (available) => {
  if (!available) store.materialOptions.search = false
}, { immediate: true })

const job = computed(() => store.aiJob)
const batch = computed(() => store.importBatch)
const batchCompleted = computed(() => batch.value.filter((item) => item.status === 'complete').length)
const batchFailed = computed(() => batch.value.filter((item) => item.status === 'failed').length)
const batchCancelled = computed(() => batch.value.filter((item) => item.status === 'cancelled').length)
const needsReloadForImport = computed(() => batch.value.some((item) => item.status === 'failed'
  && (Boolean(item.error?.includes('刷新页面')) || isDynamicModuleLoadError(item.error))))
const batchHandled = computed(() => batchCompleted.value + batchFailed.value + batchCancelled.value)
const batchHeading = computed(() => {
  if (store.importing) return batch.value.length > 1 ? `正在导入 ${Math.min(batchHandled.value + 1, batch.value.length)} / ${batch.value.length}` : '正在导入'
  if (batch.value.length === 1) return batchFailed.value ? '这个文件没有导入成功' : batchCancelled.value ? '已取消导入' : '已保存到题库'
  return [`${batchCompleted.value} 个已保存`, batchFailed.value && `${batchFailed.value} 个失败`, batchCancelled.value && `${batchCancelled.value} 个取消`].filter(Boolean).join('，')
})

function reloadWorkspace() {
  window.location.reload()
}
// Every import is a row with its own progress. Only the desktop's AI job has a picture of its own.
const showBatch = computed(() => batch.value.length > 1 || (store.importing && batch.value.length > 0 && !job.value)
  || batchFailed.value > 0 || batchCancelled.value > 0 || batch.value.some((item) => item.importWarnings?.length)
  // A single file opens its bank. Where that did not happen, the page says that it is there.
  || (!store.importing && batch.value.some((item) => item.status === 'complete' && !item.opened)))
const saved = computed(() => batch.value.length === 1 ? store.recentSets.find((set) => set.id === batch.value[0].studySetId) : undefined)
const batchStatus = {
  queued: '等待导入', processing: '正在读取文件', complete: '已保存', failed: '没有成功', cancelled: '已取消',
}

const stages = computed(() => {
  const labels = materialMode.value || job.value?.mode === 'knowledge'
    ? ['提炼知识点', '构建关系', '按知识点出题']
    : ['识别文件', '整理题目', 'AI 复核']
  const stage = job.value?.stage ?? ''
  let current = 0
  if (/关系|归纳完成/.test(stage)) current = 1
  if (/出题|找题|复核|整理第/.test(stage)) current = 2
  if (materialMode.value && /整理第/.test(stage)) current = 0
  if (!materialMode.value && /整理/.test(stage)) current = 1
  if (!materialMode.value && /复核/.test(stage)) current = 2
  return labels.map((label, index) => ({ label, state: index < current ? 'done' : index === current ? 'active' : 'todo' }))
})

const recent = computed(() => store.recentSets.slice(0, 5))

// Chosen by a visitor, but they need an account. After the sign-in the import goes on by itself.
const waiting = waitingFiles
const forVisitors = computed(() => materialMode.value ? [] : waiting.value.filter((file) => !needsAccount(file)))
function signInForFiles() {
  requestStudyImport(waiting.value, store.importMode, store.recentSets.length > 0)
}
function importForVisitors() {
  const files = forVisitors.value
  waiting.value = []
  takeFiles(store, files)
}

function setMode(mode: ImportMode) {
  if (publicStudyMode() && mode === 'material' && !publicStudySignedIn()) return requestStudyImport([], mode, store.recentSets.length > 0)
  store.importMode = mode
  if (!publicStudyMode() && mode === 'material') store.aiImportEnabled = true
}

function stepPerPoint(delta: number) {
  store.materialOptions.perPoint = Math.min(4, Math.max(1, store.materialOptions.perPoint + delta))
}

function updateMaterialTypes(types: QuestionType[]) {
  const reading = types.includes('reading')
  if (reading !== includesReading.value) store.materialOptions.search = reading && canSearchPractice.value
  store.materialOptions.types = types
}

function summaryLine(set: StudySet) {
  const summary = store.setSummaries[set.id]
  const parts = []
  if (set.knowledge?.length) parts.push(`${set.knowledge.length} 个知识点`)
  if (set.inspectedDocument && set.aiOrganization?.status !== 'complete') {
    return set.aiOrganization?.status === 'failed' ? '文档检查未完成' : '正在检查文档'
  }
  parts.push(`${set.questions.length} 题`)
  if (summary?.due) parts.push(`${summary.due} 个待复习`)
  if (summary?.mistakes) parts.push(`${summary.mistakes} 道错题`)
  return parts.join(' · ')
}

function ringValue(set: StudySet) {
  const summary = store.setSummaries[set.id]
  if (!set.knowledge?.length || !summary?.explored) return null
  return summary.sync
}

function updatedText(set: StudySet) {
  const days = Math.floor((Date.now() - set.updatedAt) / 86_400_000)
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  return `${days} 天前`
}

async function open(set: StudySet, target: 'auto' | 'recite' | 'practice') {
  await store.loadStudySet(set)
  if (target === 'recite') store.openStation('recite')
  if (target === 'practice') store.openPractice()
}

onMounted(() => {
  if (!props.embedded) void store.loadSetSummaries()
})
</script>

<template>
  <section class="home" :class="{ 'home--embedded': embedded }">
    <div class="home-main">
      <header class="home-intro">
        <h1 v-if="embedded">导入资料出题</h1>
        <template v-else>
          <h1>把学习资料，<br />变成记得住的知识。</h1>
          <p v-if="accountBanksEnabled()">手机登录同一账号，在「我的题库」打开已同步的题库。答卷只保存在本机。</p>
          <p v-else-if="publicStudyMode()">题库和答卷按身份保存在此浏览器。访客请先导出题库包，再登录或清理浏览器数据。</p>
          <p v-else>上传讲义或笔记，Agent 会整理知识点、出题并安排背诵。每次作答和背诵都会更新你的掌握度。</p>
        </template>
      </header>

      <section class="composer card" aria-label="上传资料">
        <div class="composer-head">
          <div class="segmented" role="radiogroup" aria-label="资料类型">
            <button type="button" role="radio" :aria-checked="materialMode" :class="{ active: materialMode }" :disabled="store.importing" @click="setMode('material')">学习资料</button>
            <button type="button" role="radio" :aria-checked="!materialMode" :class="{ active: !materialMode }" :disabled="store.importing" @click="setMode('questions')">现成题库</button>
          </div>
          <AiImportSettings v-if="!publicStudyMode()" />
          <button v-else-if="!publicStudySignedIn() && !narrow" type="button" class="mini-command" @click="requestStudyLogin">登录使用 AI</button>
        </div>

        <section v-if="waiting.length" class="import-waiting" aria-label="等待登录的文件">
          <h2>登录后继续导入</h2>
          <p class="muted">PDF 和图片要上传到站点解析，需要先登录。文件已经选好，登录后会自动继续，不用重新选择。</p>
          <ul><li v-for="(file, index) in waiting" :key="index">{{ file.name }}</li></ul>
          <div class="import-batch__actions">
            <button type="button" class="btn-dark" @click="signInForFiles">登录并继续</button>
            <button v-if="forVisitors.length" type="button" class="btn-outline" @click="importForVisitors">先导入不用登录的 {{ forVisitors.length }} 个文件</button>
            <button type="button" class="btn-ghost" @click="waiting = []">重新选择</button>
          </div>
        </section>

        <section v-if="showBatch" class="import-batch" aria-label="批量导入">
          <div class="import-batch__heading">
            <h2 role="status" aria-live="polite">{{ batchHeading }}</h2>
            <button v-if="store.importing" type="button" class="btn-ghost" :disabled="store.importCancelRequested" @click="store.cancelFileImports()"><X :size="15" /> {{ store.importCancelRequested ? '正在取消…' : '取消导入' }}</button>
          </div>
          <ul class="import-batch__list">
            <li v-for="item in batch" :key="item.id">
              <span class="import-batch__name" :title="item.name">{{ item.name }}</span>
              <span class="import-batch__status" :class="`import-batch__status--${item.status}`">{{ item.step ? stepText(item.step) : batchStatus[item.status] }}</span>
              <progress v-if="item.status === 'processing'" :value="stepShare(item.step) ?? undefined" max="1" :aria-label="`${item.name}的导入进度`" />
              <p v-if="item.error" class="import-batch__error">{{ item.error }}</p>
              <ImportNotices class="import-batch__notice" :warnings="item.importWarnings" />
            </li>
          </ul>
          <div v-if="!store.importing && (batchFailed || batchCompleted)" class="import-batch__actions">
            <button v-if="needsReloadForImport" type="button" class="btn-dark" @click="reloadWorkspace">刷新工作台</button>
            <button v-if="batchFailed" type="button" class="btn-outline" @click="store.retryFailedImports()">重试失败文件</button>
            <button v-if="saved" type="button" class="btn-dark" :disabled="store.submitting" @click="store.openImported(saved)">查看题目 <ArrowRight :size="15" /></button>
            <button v-else-if="batchCompleted" type="button" class="btn-dark" @click="store.openLibrary()">查看题库 <ArrowRight :size="15" /></button>
          </div>
        </section>

        <div v-if="job && store.importing" class="job plate ink" role="status" aria-live="polite">
          <ol class="job-stages">
            <li v-for="stage in stages" :key="stage.label" :class="stage.state">
              <span class="job-mark">
                <Check v-if="stage.state === 'done'" :size="13" />
                <Loader2 v-else-if="stage.state === 'active'" :size="13" class="spin" />
              </span>
              {{ stage.label }}
            </li>
          </ol>
          <p class="job-stage">{{ job.stage }}</p>
          <div class="job-counts">
            <div v-if="materialMode" class="plate__figure pixel"><strong>{{ job.knowledgeCount ?? 0 }}</strong><span>知识点</span></div>
            <div class="plate__figure pixel"><strong>{{ job.questionCount }}</strong><span>题目</span></div>
          </div>
          <progress v-if="job.totalBatches" :value="job.completedBatches" :max="job.totalBatches" aria-label="处理进度" />
          <progress v-else aria-label="处理进度" />
          <button v-if="!showBatch" type="button" class="btn-ghost" :disabled="store.importCancelRequested" @click="batch.length ? store.cancelFileImports() : store.cancelAiImport()"><X :size="15" /> {{ store.importCancelRequested ? '正在取消…' : '取消' }}</button>
        </div>
        <FileDrop v-else-if="!waiting.length && (!store.importing || !showBatch)" :busy="store.importing || store.submitting" :why="store.submitting ? '上一轮正在判分，完成后再选文件' : undefined" :mode="store.importMode" @files="takeFiles(store, $event)" />

        <div v-if="publicStudyMode() && !store.importing" class="composer-options">
          <label v-if="accountBanksEnabled()" class="check"><input v-model="store.syncNewBanks" type="checkbox" /> 同步新题库到账号，手机可直接练习</label>
          <small v-if="store.syncNewBanks && !narrow" class="muted">只同步题目、答案、解析和题图，原文件和作答记录留在本机。</small>
          <label v-if="!materialMode && publicStudySignedIn()" class="check"><input v-model="store.aiImportEnabled" type="checkbox" /> 用 AI 辅助整理，补全答案建议和解析</label>
          <small v-if="materialMode" class="muted">资料的文字、图表和 PDF 原页会发送给站点 AI，每次最多 16000 字、8 张图。</small>
          <small v-else-if="store.aiImportEnabled" class="muted">将待补题目的文字发送给站点 AI，含图题会附上题图。</small>
          <small v-else class="muted">Word 和文本只在你的浏览器里处理，不会上传。</small>
        </div>
        <div v-else-if="materialMode && !store.importing" class="composer-options">
          <div class="stepper" role="group" aria-label="每个知识点出题数">
            <span>每个知识点出</span>
            <button type="button" aria-label="减少" :disabled="store.materialOptions.perPoint <= 1" @click="stepPerPoint(-1)"><Minus :size="14" /></button>
            <output>{{ store.materialOptions.perPoint }}</output>
            <button type="button" aria-label="增加" :disabled="store.materialOptions.perPoint >= 4" @click="stepPerPoint(1)"><Plus :size="14" /></button>
            <span>道题</span>
          </div>
          <QuestionTypePicker :model-value="store.materialOptions.types" :options="typeOptions" heading="出题题型" required @update:model-value="updateMaterialTypes" />
          <label class="switch-row composer-options__search">
            <span>
              <strong>联网找练习</strong>
              <small id="practice-search-hint" class="muted">{{ canSearchPractice ? (includesReading ? '使用 DeepSeek Search API，搜索按次计费。' : '用 DeepSeek 搜索已有练习，缺少合适题目时由 AI 补齐。搜索按次计费。') : '在设置中选择 DeepSeek 并填写 API Key 后可用。' }}</small>
              <small v-if="includesReading" class="muted">{{ store.materialOptions.search ? '阅读理解优先使用资料里的英文原文。没有原文时，按资料词汇和主题联网找英文文章。' : '本次只从资料里的英文原文出阅读题。没有原文时会跳过阅读理解。' }}</small>
            </span>
            <input v-model="store.materialOptions.search" type="checkbox" role="switch" class="switch-input" aria-label="联网找练习" aria-describedby="practice-search-hint" :disabled="!canSearchPractice" />
          </label>
        </div>
        <div v-else-if="!store.importing" class="composer-options">
          <label class="check"><input v-model="store.aiImportEnabled" type="checkbox" /> 用 AI 整理题干、选项和答案</label>
          <label v-if="!store.aiImportEnabled" class="check"><input v-model="store.textOcrEnabled" type="checkbox" /> 为文本生成页图，方便框选</label>
        </div>

        <button v-if="!store.importing && store.aiJob?.status === 'processing'" type="button" class="btn-ghost" @click="store.resumeAiImport()">继续查看上次的处理进度</button>
        <p v-if="store.error" class="error-line" role="alert">{{ store.error }}</p>
      </section>
    </div>

    <aside v-if="!embedded" class="home-side">
      <template v-if="recent.length">
        <header class="side-head">
          <h2>继续学习</h2>
          <button type="button" class="btn-ghost" @click="store.openLibrary()">全部题库 <ArrowRight :size="15" /></button>
        </header>
        <ul class="set-list">
          <li v-for="set in recent" :key="set.id" class="set-card card" :class="{ current: store.currentSet?.id === set.id }">
            <button type="button" class="set-card__main" :disabled="store.importing" @click="open(set, 'auto')">
              <MasteryRing :value="ringValue(set)" :size="56" />
              <span class="set-card__text">
                <strong>{{ set.title }}</strong>
                <small>{{ summaryLine(set) }}</small>
                <small class="muted">{{ updatedText(set) }}更新</small>
              </span>
              <ArrowRight :size="18" class="set-card__go" aria-hidden="true" />
            </button>
            <div class="set-card__actions">
              <button v-if="set.knowledge?.length" type="button" class="btn-ghost" :disabled="store.importing" @click="open(set, 'recite')">
                <BrainCircuit :size="15" /> 背诵<span v-if="store.setSummaries[set.id]?.due" class="badge">{{ store.setSummaries[set.id].due }}</span>
              </button>
              <button type="button" class="btn-ghost" :disabled="store.importing || !set.questions.length" @click="open(set, 'practice')"><Swords :size="15" /> 练习</button>
            </div>
          </li>
        </ul>
      </template>

      <template v-else>
        <header class="side-head"><h2>上传后你会得到</h2></header>
        <ol class="preview-steps">
          <li class="card">
            <span class="step-index">1</span>
            <div>
              <strong>知识点</strong>
              <p class="preview-sample"><b>归一化</b> 把特征线性缩放到 [0,1]，对异常值敏感。</p>
            </div>
          </li>
          <li class="card">
            <span class="step-index">2</span>
            <div>
              <strong>按知识点出的题</strong>
              <p class="preview-sample">归一化依赖最大值和最小值，因此对 <u>　异常值　</u> 很敏感。</p>
            </div>
          </li>
          <li class="card">
            <span class="step-index">3</span>
            <div>
              <strong>掌握度与复习安排</strong>
              <p class="preview-sample preview-sample--row"><MasteryRing :value="0.62" :size="40" :stroke="4" /> 下次背诵：3 天后</p>
            </div>
          </li>
        </ol>
      </template>
    </aside>
  </section>
</template>

<style scoped>
.import-batch { display: grid; gap: 14px; min-width: 0; padding: 22px 0; }
:is(.import-batch__heading, .import-batch__actions) { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 24px; }
.import-batch h2 { font-variant-numeric: tabular-nums; }
.import-batch__list { display: grid; max-height: 240px; margin: 0; padding: 0; overflow-y: auto; border-top: 1px solid var(--line); list-style: none; }
.import-batch__list > li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 16px; padding: 12px 0; border-bottom: 1px solid var(--line); font-size: 14px; }
.import-batch__list progress { grid-column: 1 / -1; width: 100%; margin-top: 8px; }
.import-batch__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.import-batch__status { color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.import-batch__status--processing { color: var(--ink); font-weight: 600; }
.import-batch__status--failed, .import-batch__error { color: var(--alert); }
.import-batch__notice, .import-batch__error { grid-column: 1 / -1; }
.import-batch__error { font-size: 13px; overflow-wrap: anywhere; }
.import-batch__actions { justify-content: flex-start; }
.import-waiting { display: grid; gap: 14px; margin-top: 24px; padding-bottom: 22px; border-bottom: 1px solid var(--line); }
.import-waiting p { max-width: 40em; }
.import-waiting ul { display: grid; gap: 4px; max-height: 200px; margin: 0; padding: 0; overflow-y: auto; list-style: none; font-weight: 600; overflow-wrap: anywhere; }
</style>
