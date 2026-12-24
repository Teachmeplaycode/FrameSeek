<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref } from 'vue'
import { ArrowRight, History, Loader2, Sparkles, X } from 'lucide-vue-next'
import { requestStudyLogin } from '../frameSeekBridge'
import { publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import { composeWorkbench, type Draft } from '../services/workbench/api'
import { examples } from '../services/workbench/examples'
import { glance, handOver, still } from '../services/workbench/handover'
import { forgetPractice, restorePractice, type PracticeItem } from '../services/workbench/history'
import { practiceInQuiz } from '../services/workbench/round'
import { whenIdle } from '../services/whenIdle'
import type { Work, Workbench } from '../services/workbench/spec'
import { useNarrow } from '../services/narrow'
import { useReviewStore } from '../stores/review'

// The answer area it plays through brings every kind of exercise with it (0.9 MB of scripts). The page is
// ready without it: it is fetched once there is nothing else to do, and only where it has room, or when
// a question is being written into it.
const SheetPreview = defineAsyncComponent(() => import('./workbench/SheetPreview.vue'))

const props = defineProps<{ inRound?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const store = useReviewStore()
const narrow = useNarrow()
const root = ref<HTMLElement>()
const input = ref<HTMLTextAreaElement>()
const prompt = ref('')
const keepTask = ref(false)
const busy = ref<'' | 'generate' | 'save'>('')
const error = ref('')
const draft = ref<Draft>()
const shown = ref<string>() // the starter exercise under the pointer
const records = ref<PracticeItem[]>([])
const selected = ref('')
const removing = ref(false)
const historyError = ref(false)
const record = computed(() => records.value.find(item => item.id === selected.value))
const signedOut = publicStudyMode() && !publicStudySignedIn()
const disabled = computed(() => !!busy.value || store.importing || store.submitting)
const source = computed(() => {
  const q = props.inRound && store.quizQuestions[store.activeQuestionIndex]
  if (!q || q.workbench || q.visual || q.figureAssetIds?.length || q.passage || q.cloze
    || !['code', 'short', 'calculation', 'proof'].includes(q.type) || q.stem.length > 4000) return
  return q.stem.trim()
})
let controller: AbortController | undefined
function reuse() {
  if (!source.value) return
  prompt.value = source.value
  keepTask.value = true
  input.value?.focus()
}
async function loadRecords() {
  try {
    const { items } = await restorePractice()
    records.value = items.filter(item => item.id.startsWith('ai_') || item.review || item.work.some(row => row.length))
    historyError.value = false
  } catch { historyError.value = true }
}
async function remove() {
  if (!record.value || disabled.value) return
  if (!removing.value) { removing.value = true; return }
  busy.value = 'save'
  const id = record.value.id
  if (await forgetPractice(id)) {
    selected.value = ''
    records.value = records.value.filter(item => item.id !== id)
  } else error.value = '移除失败，请稍后重试。'
  removing.value = false
  busy.value = ''
}
function cancel() {
  controller?.abort()
  controller = undefined
  draft.value = undefined
  busy.value = ''
}
function close() {
  if (busy.value === 'save') return
  cancel()
  emit('close')
}
onMounted(() => {
  if (root.value instanceof HTMLDialogElement) root.value.showModal()
  void loadRecords()
})
const roomy = globalThis.matchMedia?.('(min-width: 1080px)')
const settled = ref(false)
const preview = computed(() => !props.inRound && (settled.value || !!draft.value))
let callOff = () => {}
function settle() {
  callOff()
  if (roomy?.matches && !settled.value) callOff = whenIdle(() => { settled.value = true })
}
onMounted(() => {
  if (props.inRound || (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return
  settle()
  roomy?.addEventListener('change', settle)
})
onBeforeUnmount(() => {
  cancel()
  callOff()
  roomy?.removeEventListener('change', settle)
})

async function start(example?: Workbench, work: Work = []) {
  if (disabled.value) return
  if (!example && signedOut) return requestStudyLogin()
  if (!example && !prompt.value.trim()) return
  const request = new AbortController()
  const round = store.quizQuestions
  const bank = store.currentSet
  controller = request
  error.value = ''
  busy.value = example ? 'save' : 'generate'
  try {
    if (!example) draft.value = { blocks: [] }
    const sheet = example ?? await composeWorkbench(prompt.value, keepTask.value, request.signal,
      next => { if (controller === request) draft.value = next })
    if (!example && !props.inRound && !request.signal.aborted && !still()) {
      draft.value = { ...sheet, done: true }
      await glance()
    }
    if (request.signal.aborted) return
    if (round !== store.quizQuestions || bank !== store.currentSet) throw Error('当前练习已切换，未添加题目。')
    busy.value = 'save'
    const open = () => practiceInQuiz(store, sheet, work, request.signal)
    await (props.inRound ? open() : handOver(open))
    if (props.inRound && !request.signal.aborted) emit('close')
  } catch (cause) {
    if (!request.signal.aborted) {
      error.value = cause instanceof Error && !(cause instanceof TypeError)
        ? cause.message : '暂时无法出题，请检查网络或本机存储后重试。'
    }
  } finally {
    if (controller === request) cancel()
  }
}
</script>

<template>
  <component :is="inRound ? 'dialog' : 'section'" ref="root" class="question-composer"
    :aria-label="inRound ? '添加题目' : '按要求出题'" @cancel.prevent="close" @keydown.stop>
    <div class="composer-body">
      <header v-if="inRound">
        <h2>添加题目</h2>
        <button type="button" class="quiz-tool" aria-label="关闭添加题目" :disabled="busy === 'save'" @click="close"><X /></button>
      </header>
      <div class="prompt-box" :class="{ 'plate ink': !inRound }">
        <div class="prompt-head">
          <label for="practice-instruction" :class="{ pixel: !inRound }">{{ keepTask ? '粘贴原题' : '想练什么？' }}</label>
          <button v-if="source" type="button" class="btn-ghost btn-sm" :disabled="disabled" @click="reuse">带入当前题干</button>
        </div>
        <textarea id="practice-instruction" ref="input" v-model="prompt" :disabled="disabled" maxlength="4000" rows="3"
          :placeholder="keepTask ? '粘贴完整题目，按原文准备答题区' : narrow ? '写下要练的内容，或粘贴一道原题' : '例如，给出 4 个进程的到达和运行时间，让我计算平均等待时间'"
          @keydown.meta.enter.prevent="start()" @keydown.ctrl.enter.prevent="start()" />
        <div class="actions">
          <label><input v-model="keepTask" type="checkbox" :disabled="disabled" />保留原题</label>
          <button v-if="busy === 'generate'" type="button" class="btn-outline btn-sm" @click="cancel"><Loader2 class="spin" :size="15" />生成中 · 取消</button>
          <button v-else type="button" class="btn-dark btn-sm" :disabled="disabled || (!signedOut && !prompt.trim())" @click="start()">
            <Sparkles :size="15" />{{ signedOut ? '登录后生成' : inRound ? '生成并加入' : '生成并作答' }}
          </button>
        </div>
      </div>
      <p v-if="error" class="banner banner--error" role="alert">{{ error }}</p>
      <dl class="starter" aria-label="试试例题">
        <template v-for="group in (['专业软件', '计算机'] as const)" :key="group">
          <dt>{{ group }}</dt>
          <dd><button v-for="example in examples.filter(e => e.group === group)" :key="example.id" type="button" class="chip" :disabled="disabled"
            @pointerenter="shown = example.id" @pointerleave="shown = undefined" @focus="shown = example.id" @blur="shown = undefined"
            @click="start(example.sheet)">{{ example.label }}</button></dd>
        </template>
      </dl>
      <p v-if="inRound || !narrow" class="muted small">{{ inRound ? '新题会加入本轮并保存到「' + store.currentSet?.title + '」，已写的答案会保留。' : '题目会存入本机题库，作答时可以继续加题。' }}</p>
      <p v-if="historyError" role="alert">旧草稿暂时无法读取。<button class="btn-ghost btn-sm" @click="loadRecords">重新读取</button></p>
      <div v-else-if="records.length" class="history">
        <label><History :size="15" />继续练习
          <select v-model="selected" aria-label="生成记录" :disabled="disabled" @change="removing = false">
            <option value="">选择以前的题目或背诵练习</option>
            <option v-for="item of records" :key="item.id" :value="item.id">{{ item.sheet.title }}</option>
          </select>
        </label>
        <template v-if="record">
          <details v-if="record.review" :key="record.id">
            <summary>上次评阅 · {{ record.review.score }} 分</summary>
            <p>{{ record.review.summary }}</p>
            <p v-for="(issue, i) in record.review.issues" :key="i">{{ issue.reason }} {{ issue.suggestion }}</p>
            <p>{{ record.review.referenceAnswer }}</p>
          </details>
          <div class="actions">
            <button type="button" class="btn-ghost btn-sm" :disabled="disabled" @click="remove">{{ removing ? '确认移除' : '移除记录' }}</button>
            <button v-if="removing" type="button" class="btn-ghost btn-sm" @click="removing = false">取消</button>
            <button type="button" class="btn-outline btn-sm" :disabled="disabled" @click="start(record.sheet, record.work)">
              {{ inRound ? '加入本轮' : '继续作答' }}<ArrowRight :size="15" />
            </button>
          </div>
        </template>
      </div>
    </div>
    <SheetPreview v-if="preview" class="composer-preview" :draft="draft" :example="shown" />
  </component>
</template>

<style scoped>
.question-composer { min-width: 0; }
section.question-composer { display: grid; grid-template-columns: minmax(0, 1fr); gap: 32px; }
/* Where there is no room beside the request, the preview appears once there is something being written. */
.composer-preview:not([data-writing]) { display: none; }
@media (min-width: 1080px) {
  section.question-composer { grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); gap: clamp(36px, 4vw, 72px); align-items: start; }
  .composer-preview:not([data-writing]) { display: block; }
}
/* Below the request there is only one thing to look at while it is written. */
@media (max-width: 1079px) { .question-composer:has([data-writing]) .prompt-box ~ * { display: none; } }
dialog.question-composer { width: min(34rem, calc(100vw - 32px)); }
.composer-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
:is(header, .prompt-head, .actions) { display: flex; align-items: center; justify-content: space-between; gap: 6px 20px; }
.actions { flex-wrap: wrap; }
.actions label { display: inline-flex; align-items: center; gap: 9px; color: var(--muted); font-size: 14px; cursor: pointer; }
.prompt-head label { font-size: 15px; font-weight: 600; }
.prompt-box textarea { min-height: 92px; padding: 8px 0 14px; border-bottom-color: var(--ink); font-size: 19px; line-height: 1.6; }
.prompt-box textarea::placeholder { font-size: 17px; }
.prompt-box .actions { padding-top: 14px; }
.prompt-box.plate { padding-block: 24px 20px; }
.prompt-box.plate textarea { min-height: 150px; border-bottom-color: var(--line-strong); }
.prompt-box.plate textarea:focus { border-bottom-color: var(--ink); }
.prompt-box.plate .prompt-head label { font-size: 16.5px; }
.starter { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: baseline; gap: 0 20px; margin: 0; }
.starter dt { color: var(--faint); font: 400 var(--pixel-size)/36px var(--pixel-text); }
.starter dd { display: flex; flex-wrap: wrap; gap: 0 20px; margin: 0; }
.starter .chip { color: var(--ink); text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 5px; }
.starter .chip:not(:disabled):hover { text-decoration-color: currentColor; }
@media (max-width: 760px) {
  .prompt-box.plate { padding: 14px 16px; }
  .prompt-box.plate textarea { min-height: 76px; padding: 4px 0 10px; font-size: 16px; }
  .prompt-box textarea::placeholder { font-size: 15px; }
  .prompt-box .actions { flex-wrap: nowrap; padding-top: 10px; }
  .prompt-box .actions > .btn-dark { height: 44px; }
  .starter { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .starter dt { margin-top: 6px; line-height: 26px; }
  .starter dt:first-child { margin-top: 0; }
  .starter .chip { min-height: 40px; }
}
.history { display: grid; gap: 10px; padding-top: 14px; border-top: 1px solid var(--line); font-size: 14px; }
.history > label { display: grid; gap: 2px; color: var(--muted); }
.history > label > svg { display: none; }
.history details { overflow-wrap: anywhere; }
[role='alert'] { color: var(--alert); }
</style>
