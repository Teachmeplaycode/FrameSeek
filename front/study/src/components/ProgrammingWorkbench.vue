<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref, useId, watch } from 'vue'
import { AlignLeft, Check, ClipboardCheck, ListFilter, Loader2, PanelBottomClose, PanelBottomOpen, Play, Send, Sparkles, StepForward, X } from 'lucide-vue-next'
import WorkspaceDivider from './WorkspaceDivider.vue'
import StudyFilter from './StudyFilter.vue'
import { codeLanguageOptions } from './studyOptions'
import CodeRunPanel from './CodeRunPanel.vue'
import CodeReviewPanel from './CodeReviewPanel.vue'
import MathText from './MathText.vue'
import QuestionFigures from './QuestionFigures.vue'
import QuestionReferenceLink from './QuestionReferenceLink.vue'
import { useReviewStore } from '../stores/review'
import { readLocal, writeLocal } from '../services/db/browserStorage'
import { runCode } from '../services/judge/codeJudge'
import { programmingStatement } from '../services/questions/programmingStatement'
import { publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import { formatShortcut } from '../services/platform'
import type { AssistStatus } from '../services/judge/inlineCodeCompletion'
import type { CodeLanguage, CodeRunResult, CodeSubmission, QuizQuestion } from '../types'

const CodeEditor = defineAsyncComponent(() => import('./CodeEditor.vue'))
const ASSIST_PREFERENCE = 'review.programming-assist'
const props = defineProps<{ question: QuizQuestion; index: number; total: number; language: CodeLanguage; submission?: CodeSubmission; locked: boolean }>()
const emit = defineEmits<{ language: [value: CodeLanguage]; submit: [question: QuizQuestion, submission: CodeSubmission]; busy: [value: boolean] }>()
const ratio = defineModel<number>('ratio', { default: 44 })
const source = defineModel<string>({ required: true })
const editor = ref<InstanceType<typeof CodeEditor>>()
const web = publicStudyMode()
const signedIn = publicStudySignedIn()
const assistEnabled = ref(!web && readLocal(ASSIST_PREFERENCE) === 'on')
const assistStatus = ref<AssistStatus>({ phase: 'idle' })
const store = useReviewStore()
const saved = store.answerWorkspaces[props.question.id]?.code
const tab = ref<'problem' | 'code'>(saved?.tab ?? (source.value ? 'code' : 'problem'))
const tabs = ref<HTMLElement>()
const customInput = ref(saved?.input ?? '')
const inputMode = ref<'samples' | 'custom'>(saved?.mode ?? 'samples')
const consoleOpen = ref(true)
const consoleId = useId()
const consoleLabel = computed(() => consoleOpen.value ? '收起输入与运行结果' : '展开输入与运行结果')
watch([customInput, inputMode, tab], ([input, mode, current]) => {
  store.updateWorkspace(props.question.id, { code: { input, mode, tab: current } })
}, { flush: 'sync' })
const busy = ref<'run' | 'submit' | null>(null)
const panel = ref<CodeRunResult>()
const panelTitle = ref('')
const error = ref('')
const formatNote = ref('')
const review = computed(() => store.codeReviews[props.question.id])
const reviewStale = computed(() => Boolean(review.value && review.value.source !== source.value))
const reviewing = computed(() => store.reviewingCode === props.question.id)
const reviewLabel = computed(() => {
  if (reviewing.value) return web ? '正在评阅…' : '运行并评判中…'
  if (review.value && !reviewStale.value) return web ? '重新评阅' : '重新评判'
  return web ? 'AI 静态评阅' : 'AI 评判'
})
const reviewError = ref('')
const handwritten = computed(() => store.aiSettings?.autoImports ?? true)
// What the sandbox actually added, from the latest run or review.
const addedImports = computed(() => panel.value?.autoImports ?? props.submission?.result.autoImports ?? review.value?.run?.autoImports ?? [])

async function aiReview() {
  if (web && !publicStudySignedIn()) return
  reviewError.value = ''
  emit('busy', true)
  try {
    await store.reviewCode(props.question)
  } catch (cause) {
    reviewError.value = cause instanceof Error ? cause.message : 'AI 评判失败'
  } finally {
    emit('busy', false)
  }
}
let formatTimer: ReturnType<typeof setTimeout> | undefined

const undoShortcut = formatShortcut('Z')

function onFormatted(changed: boolean) {
  formatNote.value = changed ? `已整理格式，可以按 ${undoShortcut} 撤销` : '格式已经很整齐了'
  clearTimeout(formatTimer)
  formatTimer = setTimeout(() => { formatNote.value = '' }, 2400)
}
const tests = computed(() => props.question.programming?.tests ?? [])
const statement = computed(() => programmingStatement(props.question))
const samples = computed(() => tests.value.filter((test) => test.public))
const canSubmit = computed(() => Boolean(source.value.trim()) && !busy.value && !props.locked)
const displayResult = computed(() => panel.value ?? props.submission?.result)

watch(assistEnabled, (enabled) => writeLocal(ASSIST_PREFERENCE, enabled ? 'on' : 'off'))

watch(source, (value) => {
  if (value && tab.value !== 'code') tab.value = 'code'
})
watch([source, () => props.language, customInput, inputMode], () => {
  panel.value = undefined
  error.value = ''
})

async function showCode() {
  tab.value = 'code'
  await nextTick()
  tabs.value?.scrollIntoView({ block: 'start' })
}

async function execute(mode: 'run' | 'submit') {
  if (web || !canSubmit.value) return
  busy.value = mode
  emit('busy', true)
  error.value = ''
  panel.value = undefined
  const current = source.value
  const language = props.language
  const usingSamples = inputMode.value === 'samples' && samples.value.length > 0
  const cases = mode === 'submit'
    ? tests.value
    : usingSamples
      ? samples.value
      : [{ input: customInput.value, public: true }]
  try {
    const result = await runCode(language, current, cases)
    if (source.value !== current || props.language !== language) return
    if (mode === 'submit') emit('submit', props.question, { language, source: current, result })
    else {
      panel.value = result
      panelTitle.value = usingSamples ? '样例结果' : '运行结果'
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '运行失败'
  } finally {
    busy.value = null
    emit('busy', false)
  }
}
</script>

<template>
  <article class="programming-workbench" :data-tab="tab" :style="{ '--prompt-width': ratio + '%' }">
    <nav ref="tabs" class="programming-tabs" aria-label="编程工作区">
      <button type="button" class="mini-command" :class="{ active: tab === 'problem' }" :aria-pressed="tab === 'problem'" @click="tab = 'problem'">题目</button>
      <button type="button" class="mini-command" :class="{ active: tab === 'code' }" :aria-pressed="tab === 'code'" @click="tab = 'code'">代码与结果</button>
    </nav>

    <section class="programming-problem">
      <header>
        <span class="mono">第 {{ index + 1 }} / {{ total }} 题</span>
        <span class="type-pill">编程题</span>
        <span v-if="question.sourceTag" class="muted small">{{ question.sourceTag }}</span>
      </header>
      <h2>{{ statement.title }}</h2>
      <div class="question-stem-block">
        <div class="programming-stem">
          <template v-for="(part, i) in statement.parts" :key="i">
            <h3 v-if="part.label">{{ part.label }}</h3>
            <MathText :text="part.text" :infer="false" />
          </template>
        </div>
        <QuestionFigures :asset-ids="question.figureAssetIds" :asset-urls="store.assetUrls" />
      </div>
      <section v-for="(sample, i) in samples" :key="i" class="programming-sample">
        <h3>样例 {{ i + 1 }}</h3>
        <div class="code-case-fields">
          <section><span>输入</span><pre class="ink pixel">{{ sample.input || '（空）' }}</pre></section>
          <section><span>输出</span><pre class="ink pixel">{{ sample.expected || '（空）' }}</pre></section>
        </div>
      </section>
      <p v-if="!web && samples.length && samples.length === tests.length" class="sample-note muted small">提交仅核对所列样例。</p>
      <p v-if="!web && handwritten && !tests.length" class="programming-hint programming-hint--handwritten">手写题模式：不用写 import / #include，运行时会自动补上用到的常用库（pandas、numpy、scikit-learn、matplotlib 等）。</p>
      <p v-if="!web && !tests.length" class="programming-hint">这题没有标准输入输出用例。写完后点「AI 评判」：先在沙箱里运行你的代码，再对照题目逐条检查；交卷时没评过的也会自动评判。</p>
      <QuestionReferenceLink v-if="question.reference" class="programming-source" :source="question.reference" />
      <button type="button" class="btn-dark programming-open-editor" @click="showCode">开始写代码</button>
    </section>

    <WorkspaceDivider v-model="ratio" />
    <section class="programming-code ink pixel">
      <header class="programming-editor-header">
        <h2>代码编辑器 · 正式答案</h2>
        <div class="programming-assist" role="group" aria-label="编辑器工具">
          <StudyFilter compact label="编程语言" :model-value="language" :disabled="Boolean(busy) || locked" :options="codeLanguageOptions"
            @update:model-value="value => emit('language', value)" />
          <button type="button" class="quiz-tool" aria-label="整理格式" title="整理格式" aria-keyshortcuts="Shift+Alt+F"
            :disabled="!editor || Boolean(busy) || locked" @click="editor?.format()">
            <AlignLeft :size="17" aria-hidden="true" />
          </button>
          <button type="button" class="quiz-tool" aria-label="本地代码补全" title="本地代码补全"
            aria-keyshortcuts="Control+Space Alt+/" aria-description="输入时自动显示，按 Tab 或回车选用。"
            :disabled="!editor || Boolean(busy) || locked" @mousedown.prevent @click="editor?.suggest()">
            <ListFilter :size="17" aria-hidden="true" />
          </button>
          <button v-if="!web" type="button" class="quiz-tool" aria-label="辅助补全" title="辅助补全"
            aria-description="停顿后提示下一步，Tab 接受，Esc 忽略。" :aria-pressed="assistEnabled" @click="assistEnabled = !assistEnabled">
            <Sparkles :size="17" aria-hidden="true" />
          </button>
          <button v-if="assistEnabled" type="button" class="quiz-tool" aria-label="补一步" title="补一步"
            aria-keyshortcuts="Control+Shift+Space"
            :disabled="!editor || Boolean(busy) || locked || assistStatus.phase === 'loading'" @click="editor?.complete()">
            <StepForward :size="17" aria-hidden="true" />
          </button>
        </div>
        <span v-if="formatNote" class="programming-format-note" role="status">{{ formatNote }}</span>
        <template v-if="assistEnabled">
          <span v-if="assistStatus.phase === 'loading'" class="setup-hint" role="status">正在补全…</span>
          <span v-else-if="assistStatus.phase === 'empty'" class="setup-hint" role="status">暂时没有建议，试着先写几个字或一行注释。</span>
          <span v-else-if="assistStatus.phase === 'error'" class="error-line" role="status">{{ assistStatus.message }}</span>
        </template>
      </header>
      <CodeEditor ref="editor" v-model="source" :language="language" :disabled="Boolean(busy) || locked" :assist-enabled="assistEnabled" :problem="question.stem" @assist-status="assistStatus = $event" @formatted="onFormatted" />
      <div v-if="assistEnabled && assistStatus.phase === 'ready'" class="programming-completion" aria-live="polite">
        <code>{{ assistStatus.message }}</code>
        <button type="button" class="quiz-tool" aria-label="接受" title="接受" aria-keyshortcuts="Tab" @click="editor?.accept()">
          <Check :size="17" aria-hidden="true" />
        </button>
        <button type="button" class="quiz-tool" aria-label="忽略" title="忽略" aria-keyshortcuts="Escape" @click="editor?.dismiss()">
          <X :size="17" aria-hidden="true" />
        </button>
      </div>

      <div class="programming-console">
        <div class="console-header">
          <button v-if="!web" type="button" class="quiz-tool console-toggle" :aria-expanded="consoleOpen"
            :aria-controls="consoleId + '-controls ' + consoleId" :title="consoleLabel" :aria-label="consoleLabel"
            @click="consoleOpen = !consoleOpen">
            <PanelBottomClose v-if="consoleOpen" :size="17" aria-hidden="true" />
            <PanelBottomOpen v-else :size="17" aria-hidden="true" />
          </button>
          <div v-show="consoleOpen" :id="consoleId + '-controls'" class="console-controls">
            <p v-if="web" class="muted small">网页版不运行代码。{{ signedIn ? 'AI 仅根据题目和代码评阅。' : '登录后可使用 AI 静态评阅。' }}</p>
            <div v-else class="programming-input-toolbar">
              <button v-if="samples.length" type="button" class="mini-command" :class="{ active: inputMode === 'samples' }" :aria-pressed="inputMode === 'samples'" @click="inputMode = 'samples'">样例输入</button>
              <button type="button" class="mini-command" :class="{ active: inputMode === 'custom' || !samples.length }" :aria-pressed="inputMode === 'custom' || !samples.length" @click="inputMode = 'custom'">自定义输入</button>
            </div>
            <div v-if="!web || signedIn" class="programming-actions">
              <button v-if="!web" type="button" class="btn-outline" :disabled="!canSubmit" @click="execute('run')"><Play :size="17" aria-hidden="true" /> {{ busy === 'run' ? '运行中…' : '运行代码' }}</button>
              <button v-if="!web && tests.length" type="button" class="btn-dark" :disabled="!canSubmit" @click="execute('submit')"><Send :size="17" aria-hidden="true" /> {{ busy === 'submit' ? '判题中…' : '提交代码' }}</button>
              <button v-else type="button" class="btn-dark" :disabled="!canSubmit || reviewing" @click="aiReview">
                <Loader2 v-if="reviewing" :size="17" aria-hidden="true" class="spin" /><ClipboardCheck v-else :size="17" aria-hidden="true" />
                {{ reviewLabel }}
              </button>
            </div>
          </div>
        </div>
        <div v-show="consoleOpen" :id="consoleId" class="console-panel">
          <label v-if="!web && (inputMode === 'custom' || !samples.length)" class="field">
            <span>标准输入 stdin · 运行前一次性读取，不支持实时交互。仅用于试运行，不交卷。</span>
            <textarea v-model="customInput" :disabled="locked || Boolean(busy)" rows="2" maxlength="32768" class="programming-stdin" placeholder="程序需要读取数据时，在这里输入" />
          </label>
          <p v-if="reviewError" class="error-line" role="alert">{{ reviewError }}</p>
          <p v-if="!web && addedImports.length" class="auto-imports-note">运行时自动补上：<code v-for="line in addedImports" :key="line">{{ line }}</code></p>
          <p v-if="error" class="error-line" role="alert">{{ error }}</p>
          <section v-if="!web && displayResult" class="programming-console__output" aria-live="polite">
            <h3>{{ panel ? panelTitle : '判题结果' }}</h3>
            <CodeRunPanel :result="displayResult" />
          </section>
          <CodeReviewPanel v-if="review" :review="review" :stale="reviewStale" @jump="editor?.gotoLine($event)" />
        </div>
      </div>
    </section>
  </article>
</template>

<style scoped>
/* The question on paper, the terminal beside it. */
.programming-workbench[data-tab] { height: 100%; min-height: 0; }
.programming-problem { container-type: inline-size; padding: 22px var(--gutter); }
.programming-problem h2 { margin: 6px 0 12px; font-size: 22px; line-height: 1.5; overflow-wrap: anywhere; }
.sample-note { margin: 12px 0; }
@container (min-width: 28rem) {
  .programming-sample .code-case-fields { grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: 20px; }
}
.programming-editor-header { gap: 4px 16px; padding: 10px var(--inset); border-bottom: 1px solid var(--line); }
.programming-editor-header h2 { font-size: inherit; line-height: inherit; }
.programming-editor-header [role="status"] { flex: 1 0 100%; font-size: 13px; overflow-wrap: anywhere; }
.programming-assist { gap: 4px; min-width: 0; margin-right: -8px; }
.programming-assist :deep(.study-filter) { margin-right: 10px; }
.programming-code { --inset: clamp(14px, 1.8vw, 24px); margin: 12px; }
.programming-code :deep(.cm-gutters) { padding-left: calc(var(--inset) - 2px); }
.programming-completion { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 4px; padding: 8px var(--inset); }
.programming-console { padding: 10px var(--inset); }
.console-header, .console-controls { display: flex; align-items: flex-start; gap: 4px 10px; min-width: 0; }
.console-toggle { margin-left: -8px; }
.console-controls { flex: 1; flex-wrap: wrap; align-items: center; }
.programming-actions, .programming-input-toolbar { gap: 4px 20px; min-width: 0; }
.programming-actions { margin-inline-start: auto; }
.programming-workbench :is(.programming-input-toolbar, .programming-actions) button { height: var(--quiz-tool-size, 34px); min-height: 0; font-size: 13.75px; }
.programming-assist :deep(.study-filter) { font-size: 13.75px; }
.programming-actions .btn-dark { padding: 0 14px; }
.console-panel { display: grid; gap: 14px; min-width: 0; }
.console-panel:has(> *) { margin-top: 10px; padding-top: 12px; border-top: 1px solid var(--line); }
.console-panel .field { margin-top: 0; }
.programming-console__output { min-width: 0; overflow: auto; }
@container (width > 48rem) {
  .programming-workbench[data-tab] { grid-template-columns: var(--prompt-width) 16px minmax(0, 1fr); }
  .programming-code { margin-left: 0; }
  /* The edge of the terminal is the line; the handle shows itself when it is reached for. */
  .workspace-divider:not(:hover, :focus-visible, .moving)::before { display: none; }
  .programming-workbench .programming-console:has(.console-toggle[aria-expanded="true"]):has(.console-panel > *) { min-height: min(10rem, 35%); }
}
/* Too narrow for both: two words choose which one is shown. */
@container quiz-stage (max-width: 48rem) {
  .programming-workbench[data-tab] { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  .programming-tabs { display: flex; gap: 24px; padding: 4px var(--gutter); border-bottom: 1px solid var(--line); }
  .programming-workbench[data-tab='problem'] .programming-code,
  .programming-workbench[data-tab='code'] .programming-problem { display: none; }
  .programming-open-editor { display: inline-flex; margin-top: 24px; }
  .programming-code .code-editor-host { min-height: 10rem; }
  .programming-code .programming-console { min-height: min-content; max-height: 48%; }
  .programming-code .programming-console:has(.console-toggle[aria-expanded="true"]):has(.console-panel > *) { min-height: 10rem; }
}
</style>
