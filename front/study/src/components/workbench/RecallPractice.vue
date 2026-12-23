<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { Eye, Loader2, RefreshCw, Sparkles } from 'lucide-vue-next'
import { requestStudyLogin } from '../../frameSeekBridge'
import { exceedsReviewLimit } from '../../services/quiz/answerLimits'
import { publicStudyMode, publicStudySignedIn } from '../../services/studyIdentity'
import { composeWorkbench, reviewWorkbench, type Draft } from '../../services/workbench/api'
import { persistPractice, type PracticeItem } from '../../services/workbench/history'
import { recallPrompt, recallStyles, type RecallStyle } from '../../services/workbench/recallPractice'
import { practiceAnswer, practiceParts, type Work } from '../../services/workbench/spec'
import { submittedSheet } from '../../services/workbench/submission'
import { createId } from '../../stores/reviewHelpers'
import type { KnowledgePoint } from '../../types'
import PracticeBoard from './PracticeBoard.vue'
import PracticeAnswerView from './PracticeAnswerView.vue'
import SheetPreview from './SheetPreview.vue'

const props = defineProps<{ point: KnowledgePoint; disabled: boolean }>()
const item = defineModel<PracticeItem>()
const revealed = defineModel<boolean>('revealed', { required: true })
const signedOut = publicStudyMode() && !publicStudySignedIn()
const style = ref<RecallStyle>('auto')
const busy = ref<'' | 'compose' | 'review' | 'image'>('')
const error = ref('')
const draft = ref<Draft>()
const saving = ref(false)
const failed = ref(false)
const preview = ref(false)
const answer = computed(() => item.value && practiceAnswer(item.value.sheet, item.value.work))
const parts = computed(() => item.value && practiceParts(item.value.sheet, answer.value))
const tooLong = computed(() => exceedsReviewLimit(parts.value?.text ?? ''))
let controller: AbortController | undefined
let saveId = 0

async function save(next: PracticeItem) {
  item.value = next
  const id = ++saveId
  saving.value = true
  const ok = await persistPractice(next)
  if (id !== saveId) return
  failed.value = !ok
  saving.value = false
}
function change(work: Work) {
  if (!item.value || props.disabled) return
  error.value = ''
  preview.value = false
  void save({ ...item.value, work, review: undefined })
}
function cancel() {
  controller?.abort()
  controller = undefined
  draft.value = undefined
  busy.value = ''
}
onBeforeUnmount(cancel)

async function request(mode: 'compose' | 'review') {
  if (busy.value || props.disabled) return
  if (signedOut) return requestStudyLogin()
  const request = new AbortController()
  controller = request
  error.value = ''
  busy.value = mode
  try {
    if (mode === 'compose') {
      const prompt = recallPrompt(props.point, style.value, item.value?.sheet.task)
      draft.value = { blocks: [] }
      const sheet = await composeWorkbench(prompt, false, request.signal, next => { if (controller === request) draft.value = next })
      if (request.signal.aborted) return
      revealed.value = false
      preview.value = false
      // Store the generated question, never a copy of the private source notes.
      await save({ id: createId('ai'), sheet, work: [], prompt: '复习「' + props.point.title + '」', keepTask: false })
    } else if (item.value && answer.value && !tooLong.value) {
      const submitted = item.value
      const review = await reviewWorkbench(submittedSheet(submitted.sheet, submitted.work), answer.value, request.signal)
      if (request.signal.aborted || submitted !== item.value) return
      preview.value = false
      revealed.value = true
      await save({ ...submitted, review })
    }
  } catch (cause) {
    if (!request.signal.aborted) error.value = cause instanceof Error && !(cause instanceof TypeError)
      ? cause.message : '暂时无法连接模型，请重试或直接核对要点。'
  } finally {
    if (controller === request) cancel()
  }
}
</script>

<template>
  <section class="dynamic-recall" aria-label="动态练习">
    <div class="actions">
      <select v-model="style" aria-label="出题方式" :disabled="!!busy || disabled">
        <option v-for="(label, key) in recallStyles" :key="key" :value="key">{{ label }}</option>
      </select>
      <button v-if="busy === 'compose'" type="button" class="btn-outline btn-sm" @click="cancel"><Loader2 :size="15" class="spin" />出题中 · 取消</button>
      <button v-else class="btn-dark btn-sm" type="button" :disabled="!!busy || disabled || failed || saving" @click="request('compose')">
        <RefreshCw v-if="item" :size="15" /><Sparkles v-else :size="15" />
        {{ signedOut ? '登录后生成' : item ? '换一道' : '生成练习' }}
      </button>
      <button v-if="!revealed" class="btn-ghost btn-sm" type="button" :disabled="!!busy || disabled" @click="revealed = true">
        <Eye :size="15" />核对要点
      </button>
    </div>
    <p v-if="!item" class="note">根据当前知识点出一道题，答完再看要点。点击生成时才会将本条笔记发送给模型。</p>
    <p v-if="error" class="error-line" role="alert">{{ error }}</p>
    <p v-if="failed && item" class="error-line" role="alert">本次作答尚未保存，请先复制答案。<button class="btn-ghost btn-sm" @click="save(item)">重新保存</button></p>
    <SheetPreview v-if="draft" :draft="draft" />
    <PracticeBoard v-else-if="item" :key="item.id" :sheet="item.sheet" :work="item.work" origin="知识点练习"
      :view="item.view" @view="save({ ...item, view: $event })"
      :locked="disabled || (!!busy && busy !== 'image')" @busy="busy = $event ? 'image' : ''" @change="change">
      <div class="actions">
        <span v-if="!failed" class="note" role="status">{{ saving ? '保存中…' : '已保存，可在做题时继续练习' }}</span>
        <button type="button" class="btn-outline btn-sm" :aria-expanded="preview" :disabled="!!busy || !answer || disabled" @click="preview = !preview">{{ preview ? '收起预览' : '预览作答' }}</button>
        <button v-if="busy === 'review'" class="btn-outline btn-sm" @click="cancel"><Loader2 :size="15" class="spin" />评阅中 · 取消</button>
        <button v-else class="btn-dark btn-sm" type="button" :disabled="!!busy || !answer || tooLong || disabled" @click="request('review')">
          <Sparkles :size="15" />{{ parts?.images.length ? 'AI 视觉评阅' : 'AI 评阅' }}
        </button>
      </div>
      <p v-if="tooLong" class="error-line" role="alert">作答超过 12,000 字符，请缩短后再送评。</p>
      <p v-else-if="!item.review" class="note">点击评阅才会发送题目及正式作答{{ parts?.images.length ? '（含作答图片）' : '' }}。代码只做静态检查。</p>
      <PracticeAnswerView v-if="preview" :sheet="item.sheet" :value="answer" />
      <section v-if="item.review" class="feedback" aria-label="评阅反馈" aria-live="polite">
        <strong>参考分 {{ item.review.score }} / 100</strong>
        <p>{{ item.review.summary }}</p>
        <p v-for="(issue, i) in item.review.issues" :key="i">{{ issue.reason }} {{ issue.suggestion }}</p>
        <details><summary>查看参考作法</summary><pre>{{ item.review.referenceAnswer }}</pre></details>
      </section>
    </PracticeBoard>
    <slot v-if="revealed && !busy && !saving" />
  </section>
</template>

<style scoped>
.dynamic-recall { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; min-width: 0; margin-top: 18px; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 20px; }
.actions select { width: auto; min-height: 36px; font-size: 14px; }
.note { margin: 0 auto 0 0; color: var(--muted); font-size: 14px; line-height: 1.7; }
.feedback { padding-top: 14px; border-top: 1px solid var(--ink); font-size: 15px; line-height: 1.75; overflow-wrap: anywhere; }
.feedback > strong { font-size: 19px; font-weight: 600; }
.feedback p { margin-top: 8px; white-space: pre-line; }
.feedback pre { font: 13px/1.75 var(--mono); white-space: pre-wrap; }
.feedback summary { margin-top: 10px; text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 5px; }
</style>
