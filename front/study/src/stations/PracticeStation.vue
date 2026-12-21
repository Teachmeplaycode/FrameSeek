<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { BookmarkPlus, Check, ChevronDown, FileSearch, History, Loader2, Maximize2, Minimize2, RotateCcw, Sparkles, Trash2, X } from 'lucide-vue-next'
import PracticeBoard from '../components/workbench/PracticeBoard.vue'
import PracticeAnswerView from '../components/workbench/PracticeAnswerView.vue'
import { composeWorkbench, reviewWorkbench } from '../services/workbench/api'
import { examples } from '../services/workbench/examples'
import { forgetPractice, practiceBank, readPractice, restorePractice, persistPractice, type PracticeItem } from '../services/workbench/history'
import { practiceAnswer, practiceParts, type Work } from '../services/workbench/spec'
import { saveImportedStudySet } from '../services/db/indexedDb'
import { publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import { requestStudyLogin } from '../frameSeekBridge'
import { createId } from '../stores/reviewHelpers'
import { useReviewStore } from '../stores/review'
import { exceedsReviewLimit } from '../services/quiz/answerLimits'

const store = useReviewStore()
const initial = readPractice()
const items = ref(initial.items)
const active = ref(initial.active)
const current = computed(() => items.value.find(i => i.id === active.value)!)
const generated = computed(() => items.value.filter(i => i.id.startsWith('ai_')))
const isExample = computed(() => examples.some(e => e.id === active.value))
const prompt = ref(current.value.prompt)
const keepTask = ref(current.value.keepTask)
// Bring across the prompt only. A new exercise never replaces the active quiz or its answer.
const sourceQuestion = computed(() => {
  const q = store.quizQuestions[store.activeQuestionIndex]
  if (!q || q.workbench || q.visual || q.figureAssetIds?.length || q.passage || q.cloze
    || !['code', 'short', 'calculation', 'proof'].includes(q.type) || q.stem.length > 4000) return
  return q.stem.trim()
})
const signedOut = publicStudyMode() && !publicStudySignedIn()
const answer = computed(() => practiceAnswer(current.value.sheet, current.value.work))
const parts = computed(() => practiceParts(current.value.sheet, answer.value))
const tooLong = computed(() => exceedsReviewLimit(parts.value.text))
const saving = ref(false)
const restoring = ref(true)
const restoreFailed = ref(false)
const modified = computed(() => current.value.work.some(c => c.length > 0))
const saved = computed(() => store.recentSets.some(set => set.id === current.value.bank))
const warning = ref('')
const error = ref('')
const preview = ref(false)
const focused = ref(false)
const busy = ref<'compose' | 'review' | 'save' | 'image' | ''>('')
const confirmation = ref<'reset' | 'remove'>()
const dialog = ref<HTMLDialogElement>()
const revision = ref(0)
const input = ref<HTMLTextAreaElement>()
const feedback = ref<HTMLElement>()
let controller: AbortController | undefined

async function restore() {
  restoreFailed.value = false
  restoring.value = true
  try {
    const history = await restorePractice()
    items.value = history.items
    active.value = history.active
    prompt.value = current.value.prompt
    keepTask.value = current.value.keepTask
  } catch { restoreFailed.value = true }
  finally { restoring.value = false }
}
onMounted(restore)
let saveId = 0
async function persist() {
  const id = ++saveId
  saving.value = true
  const ok = await persistPractice(current.value, items.value)
  if (saveId !== id) return
  saving.value = false
  warning.value = ok ? '' : '浏览器存储不可用，本次修改尚未保存。请先复制你的作答。'
}
function reuseQuestion() {
  if (!sourceQuestion.value) return
  prompt.value = sourceQuestion.value
  keepTask.value = true
  input.value?.focus()
}
function choose(id: string) {
  if (busy.value || id === active.value || !items.value.some(i => i.id === id)) return
  active.value = id
  prompt.value = current.value.prompt
  keepTask.value = current.value.keepTask
  preview.value = false
  error.value = ''
  confirmation.value = undefined
  persist()
}
function change(work: Work) {
  if (busy.value === 'review') return
  current.value.work = work
  delete current.value.review
  confirmation.value = undefined
  preview.value = false
  error.value = ''
  persist()
}
function ask(action: 'reset' | 'remove') {
  confirmation.value = action
  dialog.value?.showModal()
}
function confirmAction() {
  dialog.value?.close()
  if (confirmation.value === 'remove' && !isExample.value) {
    const id = active.value
    items.value = items.value.filter(i => i.id !== id)
    forgetPractice(id)
    choose(examples[0]!.id)
  } else {
    change([])
    revision.value++
  }
}
function cancel() {
  controller?.abort()
  controller = undefined
  busy.value = ''
}
onBeforeUnmount(cancel)

async function request(mode: 'compose' | 'review') {
  if (busy.value || signedOut || (mode === 'compose' ? !prompt.value.trim() : !answer.value || tooLong.value)) return
  confirmation.value = undefined
  error.value = ''
  busy.value = mode
  const request = new AbortController()
  controller = request
  try {
    if (mode === 'compose') {
      const sheet = await composeWorkbench(prompt.value, keepTask.value, request.signal)
      if (request.signal.aborted) return
      const item: PracticeItem = { id: createId('ai'), prompt: prompt.value.trim(), keepTask: keepTask.value, sheet, work: [] }
      items.value.unshift(item)
      active.value = item.id
      preview.value = false
    } else {
      const review = await reviewWorkbench(current.value.sheet, answer.value, request.signal)
      if (request.signal.aborted) return
      current.value.review = review
      preview.value = false
      await nextTick()
      feedback.value?.scrollIntoView?.({ block: 'nearest' })
    }
    persist()
  } catch (e) {
    if (!request.signal.aborted) error.value = e instanceof Error && !(e instanceof TypeError)
      ? e.message : '连接不到模型服务，请检查网络后重试。'
  } finally {
    if (controller === request) { controller = undefined; busy.value = '' }
  }
}
async function saveToLibrary() {
  if (busy.value || saved.value) return
  error.value = ''
  busy.value = 'save'
  try {
    const set = practiceBank(current.value.sheet)
    await saveImportedStudySet(set, [])
    store.recentSets = [set, ...store.recentSets]
    current.value.bank = set.id
    persist()
  } catch { error.value = '暂时无法存入题库。请检查浏览器存储空间。' }
  finally { busy.value = '' }
}
</script>

<template>
  <section v-if="restoring" class="practice-station" role="status">正在恢复实操题…</section>
  <section v-else-if="restoreFailed" class="practice-station" role="alert">
    图片草稿暂时无法读取，已保留原有记录。<button class="btn-outline" @click="restore">重新读取</button>
  </section>
  <section v-else class="practice-station" :class="{ 'is-focused': focused }" @keydown.esc="focused = false">
    <header class="practice-head">
      <h1>实操题</h1>
      <div class="practice-tools">
        <button v-if="sourceQuestion && !focused" type="button" class="btn-ghost btn-sm" :disabled="!!busy"
          title="只带入当前练习的题干，保留原来的作答" @click="reuseQuestion">带入正在练的题</button>
        <label v-if="generated.length && !focused" class="history">
          <History :size="15" />生成记录 ({{ generated.length }})<ChevronDown :size="13" />
          <select aria-label="生成记录" :value="isExample ? '' : active" :disabled="!!busy" @change="choose(($event.target as HTMLSelectElement).value)">
            <option value="" disabled>选择已生成的题目</option>
            <option v-for="(item, index) in generated" :key="item.id" :value="item.id">{{ generated.length - index }} · {{ item.sheet.title }}</option>
          </select>
        </label>
        <button v-if="!isExample && !focused" type="button" class="btn-ghost btn-sm" :disabled="!!busy" aria-label="移除当前生成记录" title="移除当前生成记录" @click="ask('remove')">
          <Trash2 :size="15" />
        </button>
        <button type="button" class="btn-ghost btn-sm" aria-controls="practice-generator" :aria-expanded="!focused"
          :disabled="!!busy" @click="focused = !focused">
          <Minimize2 v-if="focused" :size="15" /><Maximize2 v-else :size="15" />{{ focused ? '展开出题栏' : '专注作答' }}
        </button>
        <button class="btn-outline btn-sm" type="button" :disabled="!!busy" :title="saved ? '打开我的题库' : '把题目和模板保存为一套本机题库，不含个人作答'"
          @click="saved ? store.openLibrary() : saveToLibrary()">
          <Check v-if="saved" :size="15" /><BookmarkPlus v-else :size="15" />{{ saved ? '已保存 · 去题库' : '存入题库' }}
        </button>
      </div>
    </header>

    <div v-show="!focused" id="practice-generator" class="generate">
      <label for="practice-instruction"><Sparkles :size="17" />{{ keepTask ? '粘贴原题' : '想练什么？' }}</label>
      <textarea id="practice-instruction" ref="input" v-model="prompt" maxlength="4000" rows="2" :disabled="!!busy"
        :placeholder="keepTask ? '输入完整题目，保留原文生成作答工具' : '例如，给出两个矩阵，让我填写它们的乘积并解释计算过程'"
        @keydown.meta.enter.prevent="request('compose')" @keydown.ctrl.enter.prevent="request('compose')" />
      <div class="generate-actions">
        <label><input v-model="keepTask" :disabled="!!busy" type="checkbox" />保留原题</label>
        <button v-if="busy === 'compose'" type="button" class="btn-outline" @click="cancel"><Loader2 class="spin" :size="16" />生成中 · 取消</button>
        <button v-else-if="signedOut" type="button" class="btn-dark" @click="requestStudyLogin">登录后生成</button>
        <button v-else type="button" class="btn-dark" :disabled="!!busy || !prompt.trim()" @click="request('compose')">
          <Sparkles :size="16" />生成答题区
        </button>
      </div>
    </div>

    <div v-show="!focused" class="practice-examples" aria-label="切换实操示例">
      <span>试试示例</span>
      <button v-for="example in examples" :key="example.id" type="button" :aria-pressed="active === example.id"
        :disabled="!!busy" @click="choose(example.id)">{{ example.label }}</button>
      <button v-if="!isExample" class="new-task" type="button" aria-pressed="true" @click="input?.focus()"><Sparkles :size="13" />当前生成题</button>
    </div>
    <p v-if="warning" class="banner banner--error" role="alert">{{ warning }}</p>
    <p v-if="error" class="banner banner--error" role="alert">{{ error }} 已保留原题和作答。</p>

    <dialog ref="dialog" aria-labelledby="practice-confirm" @close="confirmation = undefined">
      <div class="confirm">
        <span id="practice-confirm">{{ confirmation === 'remove' ? '移除本次生成的题目和作答？已存入题库的副本不受影响。' : '清空本题作答和评阅，恢复最初的模板？' }}</span>
        <button type="button" autofocus class="btn-ghost btn-sm" @click="dialog?.close()">取消</button>
        <button type="button" class="btn-dark btn-sm" @click="confirmAction">{{ confirmation === 'remove' ? '确认移除' : '确认重置' }}</button>
      </div>
    </dialog>

    <PracticeBoard :key="active + ':' + revision" :sheet="current.sheet" :work="current.work" :locked="!!busy && busy !== 'image'" :origin="isExample ? '内置示例' : 'AI 生成'"
      @busy="busy = $event ? 'image' : ''" @change="change">
      <div class="answer-bar">
        <button type="button" class="btn-ghost btn-sm" :disabled="!!busy || !modified" @click="ask('reset')"><RotateCcw :size="14" />重置</button>
        <span v-if="!warning && modified" class="autosave" role="status">{{ saving ? '正在保存…' : '已在本机保存' }}</span>
        <button type="button" class="btn-outline btn-sm" :aria-expanded="preview" :disabled="!!busy" @click="preview = !preview">
          <X v-if="preview" :size="15" /><FileSearch v-else :size="15" />{{ preview ? '收起预览' : '预览作答' }}
        </button>
        <button v-if="busy === 'review'" type="button" class="btn-outline btn-sm" @click="cancel"><Loader2 class="spin" :size="16" />评阅中 · 取消</button>
        <button v-else type="button" class="btn-dark btn-sm" :disabled="!!busy || !answer || tooLong" @click="signedOut ? requestStudyLogin() : request('review')">
          <Sparkles :size="15" />{{ signedOut ? '登录后评阅' : parts.images.length ? 'AI 视觉评阅' : 'AI 静态评阅' }}
        </button>
      </div>
      <div v-if="preview" class="answer-preview">
        <strong>正式作答</strong>
        <PracticeAnswerView v-if="answer" :sheet="current.sheet" :value="answer" />
        <pre v-else>还没有作答。题目材料和未修改的模板不计入答案。</pre>
      </div>
      <p v-if="tooLong" class="review-note" role="alert">作答超过 12,000 字符，请缩短后再送评。</p>
      <p v-else-if="!current.review" class="review-note">{{ parts.images.length ? '点击评阅才会将本题文字和 ' + parts.images.length + ' 张作答图发送给视觉模型。' : '点击评阅才会将题目与正式作答发送给模型。' }}</p>
      <section v-if="current.review" ref="feedback" class="answer-preview" aria-label="评阅反馈">
        <header><strong>{{ parts.images.length ? 'AI 视觉评阅' : 'AI 静态评阅' }} · 参考分 {{ current.review.score }} / 100</strong></header>
        <p>{{ current.review.summary }}</p>
        <p v-for="(issue, i) of current.review.issues" :key="i">{{ issue.reason }} {{ issue.suggestion }}</p>
        <details><summary>查看参考作法</summary><pre>{{ current.review.referenceAnswer }}</pre></details>
      </section>
    </PracticeBoard>
  </section>
</template>

<style scoped>
.practice-station { width: min(1260px, 100%); padding: clamp(18px, 3vh, 32px) var(--gutter) 50px; margin-inline: auto; min-width: 0; }
.practice-station.is-focused { width: min(1560px, 100%); padding-top: 12px; }
.is-focused :deep(.practice-files .practice-code .cm-editor) { height: clamp(320px, 58vh, 800px); }
.practice-head, .practice-tools, .generate-actions, .history, .generate label, .practice-examples, .practice-examples button, .answer-bar, .confirm {
  display: flex; align-items: center; flex-wrap: wrap; gap: 9px;
}
.practice-head { justify-content: space-between; margin-bottom: 16px; }
.practice-head h1 { margin: 0; font-size: 26px; font-weight: 660; letter-spacing: -.04em; }
.practice-tools { gap: 6px; }
.history { font-size: 13px; gap: 5px; position: relative; padding: 7px; color: var(--muted); }
.history:focus-within { outline: 2px solid var(--blue); border-radius: 6px; }
.history select { opacity: 0; position: absolute; inset: 0; width: 100%; cursor: pointer; }
.generate { display: grid; grid-template-columns: auto minmax(0,1fr) auto; gap: 16px; padding: 14px 16px; align-items: center; border: 1px solid var(--line-strong); border-radius: 14px; background: var(--panel-solid); }
.generate:focus-within { border-color: var(--blue); box-shadow: 0 0 0 3px var(--blue-wash); }
.generate > label { font-weight: 600; color: var(--blue); font-size: 14px; }
.generate textarea { color: var(--ink); align-content: center; width: 100%; outline: none; resize: vertical; border: 0; background: none; padding: 4px 12px; min-height: 44px; max-height: 30vh; font-size: 14px; line-height: 1.6; border-left: 1px solid var(--line); border-radius: 0; }
.generate-actions { justify-content: space-between; gap: 14px; }
.generate-actions label { font-size: 13px; gap: 5px; color: var(--muted); cursor: pointer; }
.generate-actions input { accent-color: var(--blue); }
.practice-examples { margin: 12px 0 22px; font-size: 13px; gap: 5px; }
.practice-examples span { padding-right: 7px; color: var(--faint); }
.practice-examples button { gap: 5px; padding: 7px 12px; border-radius: 9px; background: transparent; border: 1px solid transparent; color: var(--muted); }
.practice-examples button:hover { background: var(--panel); }
.practice-examples button[aria-pressed=true] { color: var(--blue); border-color: var(--blue-soft); background: var(--blue-wash); font-weight: 600; }
.answer-bar { justify-content: flex-end; }
.autosave { margin-right: auto; font-size: 12px; color: var(--faint); }
.answer-bar > :first-child:has(+ button) { margin-right: auto; }
dialog { background: var(--panel-solid); color: var(--ink); border-radius: 14px; border: 1px solid var(--line); padding: 20px; width: min(390px, 92vw); }
dialog::backdrop { background: rgb(0 0 0 / 36%); }
.confirm { font-size: 15px; line-height: 1.7; justify-content: flex-end; }
.confirm span { width: 100%; margin-bottom: 10px; }
.answer-preview { overflow-wrap: anywhere; padding: 16px 19px; border-radius: 12px; background: var(--panel-solid); border: 1px solid var(--line); line-height: 1.7; font-size: 14px; }
.answer-preview summary { cursor: pointer; color: var(--blue); }
.answer-preview p { white-space: pre-line; }
.answer-preview pre { white-space: pre-wrap; font: 13px/1.7 var(--mono); max-height: 350px; overflow: auto; }
.review-note { text-align: right; color: var(--faint); font-size: 12px; margin: -4px 0 0; }
@media(max-width:940px) {
  .generate { grid-template-columns: minmax(0,1fr) auto; gap: 8px; }
  .generate > label { grid-column: 1/-1; }
  .generate textarea { border: 0; padding-inline: 0; }
}
@media(max-width:710px) {
  .practice-station { padding-inline: 13px; }
  .practice-tools { gap: 2px; }
  .practice-head { gap: 8px; margin-bottom: 10px; }
  .practice-head h1 { font-size: 22px; }
  .generate { display: flex; flex-direction: column; align-items: stretch; gap: 6px; padding: 13px; }
  .generate textarea { font-size: 16px; min-height: 86px; }
  .practice-examples { margin: 8px 0 14px; gap: 2px; }
  .practice-examples button { padding: 6px 8px; font-size: 12px; }
  .practice-examples span { font-size: 12px; }
  .autosave { width: 100%; order: 1; text-align: right; }
  .answer-bar { gap: 5px; }
  .answer-bar :deep(button) { padding-inline: 9px; }
}
</style>
