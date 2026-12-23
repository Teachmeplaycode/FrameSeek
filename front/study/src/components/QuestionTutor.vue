<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { getActivePinia } from 'pinia'
import { Loader2, MessageCircleQuestion, RotateCcw, X } from 'lucide-vue-next'
import type { GradeStatus, ParsedQuestion, QuizQuestion } from '../types'
import { useReviewStore } from '../stores/review'
import { isMathQuestionType } from '../services/questions/mathResponse'
import {
  askQuestionTutor,
  countQuestionImages,
  parseTutorMarkdown,
  type TutorMessage, type SearchMode,
} from '../services/assist/questionTutor'
import { useSourceCheck, isSourceCheckPrompt } from '../services/assist/sourceCheck'
import MathText from './MathText.vue'
import QuestionFigures from './QuestionFigures.vue'
import QuestionVisualImage from './QuestionVisualImage.vue'
import TutorPanel from './TutorPanel.vue'
import TutorComposer from './TutorComposer.vue'

const props = withDefaults(defineProps<{
  question: QuizQuestion | ParsedQuestion
  assetUrls?: Record<string, string>
  userAnswer?: string | string[]
  expectedAnswer?: string
  explanation?: string
  status?: GradeStatus
  revealAnswer: boolean
  open: boolean
  messages: TutorMessage[]
  variant?: 'sidebar' | 'drawer'
  showStemPreview?: boolean
}>(), {
  variant: 'sidebar',
  showStemPreview: false,
})

const emit = defineEmits<{
  'update:open': [value: boolean]
  'update:messages': [value: TutorMessage[]]
}>()

const store = getActivePinia() ? useReviewStore() : null
const sourceCheck = useSourceCheck(store)
const sourceAction = sourceCheck.action
const searchMode = ref<SearchMode>('local')
// A hidden-answer view must neither display nor replay a prior revealed exchange.
const visible = computed(() => props.revealAnswer ? props.messages : props.messages.filter(m => !m.revealed))
const drafts = ref<Record<string, string>>({})
const draft = computed({
  get: () => drafts.value[props.question.id] ?? '',
  set: (value: string) => { drafts.value[props.question.id] = value },
})
const busy = ref(false)
const error = ref('')
const lastFailedPrompt = ref('')
const listRef = ref<HTMLElement | null>(null)
let controller: AbortController | null = null
let seq = 0

const effectiveAssetUrls = computed(() => props.assetUrls ?? store?.assetUrls)
const attachedImageCount = computed(() =>
  countQuestionImages(props.question, effectiveAssetUrls.value, props.userAnswer, props.revealAnswer),
)
const mathInfer = computed(() => isMathQuestionType(props.question.type) || props.question.type === 'short' || props.question.type === 'choice' || props.question.type === 'blank')
const quickPrompts = computed(() => {
  if (props.revealAnswer && (props.status === 'wrong' || props.status === 'partial')) {
    return ['为什么我选的错了？', '一步步推导过程', '总结考点和易错点']
  }
  if (props.revealAnswer) {
    return ['为什么不选其他选项？', '一步步讲清思路', '总结相关考点']
  }
  return ['这道题怎么入手？', '讲讲涉及的核心概念', '不剧透给点思路']
})

async function scrollBottom() {
  await nextTick()
  if (listRef.value) {
    listRef.value.scrollTop = visible.value.length || busy.value ? listRef.value.scrollHeight : 0
  }
}

function abortInFlight() {
  controller?.abort()
  controller = null
  busy.value = false
}

async function submitPrompt(rawPrompt?: string, retry = false) {
  const prompt = (rawPrompt ?? draft.value).trim()
  if (!prompt || busy.value) return

  const prior = retry && visible.value.at(-1)?.role === 'user' && visible.value.at(-1)?.content === prompt
    ? visible.value.slice(0, -1) : visible.value
  const priorHistory = prior.filter(item => item.provider !== 'local-source').map(({ role, content }) => ({ role, content }))
  const local = isSourceCheckPrompt(prompt)
  const revealed = props.revealAnswer
  const userMessage: TutorMessage = { id: `u-${Date.now()}-${++seq}`, role: 'user', content: prompt, revealed, provider: local ? 'local-source' : undefined }
  const withUser = [...prior, userMessage]
  emit('update:messages', withUser)
  if (!rawPrompt) draft.value = ''
  error.value = ''
  lastFailedPrompt.value = ''
  void scrollBottom()

  controller?.abort()
  const active = new AbortController()
  controller = active
  busy.value = true
  try {
    const result = local ? await sourceCheck.handle({ question: props.question, prompt, revealAnswer: revealed, signal: active.signal }) :
      await askQuestionTutor({
      searchMode: searchMode.value,
      question: props.question,
      assetUrls: effectiveAssetUrls.value,
      userAnswer: props.userAnswer,
      expectedAnswer: props.expectedAnswer,
      explanation: props.explanation,
      status: props.status,
      revealAnswer: props.revealAnswer,
      context: store?.knowledgeContext(props.question) ?? '',
      prompt,
      history: priorHistory,
      signal: active.signal,
    })
    if (active.signal.aborted || !result || (revealed && !props.revealAnswer)) return
    const reply: TutorMessage = {
      id: `a-${Date.now()}-${++seq}`,
      role: 'assistant', revealed, evidence: result.evidence,
      content: result.answer || '（暂时没有生成有效回答，请换一种问法试试）',
      model: result.model,
      provider: result.provider,
    }
    emit('update:messages', [...withUser, reply])
    await scrollBottom()
  } catch (cause) {
    if (!active.signal.aborted) {
      error.value = cause instanceof Error ? cause.message : 'AI 答疑暂时不可用'
      lastFailedPrompt.value = prompt
    }
  } finally {
    if (controller === active) {
      controller = null
      busy.value = false
    }
  }
}

function clearThread() {
  sourceCheck.reset()
  abortInFlight()
  error.value = ''
  lastFailedPrompt.value = ''
  emit('update:messages', [])
}

function retryLast() {
  if (!lastFailedPrompt.value || busy.value) return
  void submitPrompt(lastFailedPrompt.value, true)
}

watch(() => [props.question.id, props.revealAnswer] as const, ([id, reveal], [lastId, wasRevealed]) => {
  if (id === lastId && (!wasRevealed || reveal)) return
  sourceCheck.reset()
  abortInFlight()
  error.value = ''
  lastFailedPrompt.value = ''
  if (props.open) void scrollBottom()
})

watch(() => props.open, (isOpen) => {
  if (isOpen) void scrollBottom()
})

onBeforeUnmount(() => { sourceCheck.reset(); abortInFlight() })
</script>

<template>
  <TutorPanel v-if="open" :variant="variant" @close="emit('update:open', false)">
    <header class="question-tutor__head">
      <div class="question-tutor__title">
        <MessageCircleQuestion :size="16" />
        <strong>AI 答疑</strong>
        <span class="question-tutor__mode">{{ revealAnswer ? '已结合解析' : '思路引导 · 不剧透' }}</span>
      </div>
      <div class="question-tutor__head-actions">
        <button
          v-if="visible.length"
          type="button"
          class="btn-ghost btn-sm"
          title="清空当前对话" aria-label="清空当前对话"
          @click="clearThread"
        >
          <RotateCcw :size="14" />
        </button>
        <button
          type="button"
          class="btn-ghost btn-sm"
          aria-label="收起答疑" title="收起答疑"
          @click="emit('update:open', false)"
        >
          <X :size="14" />
        </button>
      </div>
    </header>

    <TutorComposer :key="question.id" v-model="draft" v-model:search="searchMode"
      :busy="busy" :image-count="attachedImageCount" :preview="showStemPreview && !visible.length"
      :prompts="quickPrompts" :source-action="sourceAction" @ask="submitPrompt" @stop="abortInFlight">
      <template #stem>
        <div class="question-tutor__stem">
          <p v-if="question.passage">{{ question.passage }}</p>
          <MathText :text="question.stem" :infer="mathInfer" />
          <QuestionFigures :asset-ids="question.figureAssetIds" :asset-urls="effectiveAssetUrls" />
          <QuestionVisualImage v-if="question.visual && effectiveAssetUrls?.[question.visual.assetId]"
            :visual="question.visual" :asset-url="effectiveAssetUrls[question.visual.assetId]" />
          <p v-for="option in question.options" :key="option.label">{{ option.label }}. <MathText :text="option.text" :infer="false" /></p>
        </div>
      </template>
      <div ref="listRef" class="question-tutor__messages">
        <div v-if="visible.length || busy" class="question-tutor__thread" aria-live="polite">
          <div
            v-for="msg in visible"
            :key="msg.id"
            class="question-tutor__msg"
            :class="`question-tutor__msg--${msg.role}`"
          >
            <span class="question-tutor__role">
              {{ msg.role === 'user' ? '你' : msg.provider === 'local-source' ? '原文核查 · 本机' : 'AI 老师' }}
              <template v-if="msg.role === 'assistant' && msg.model"> · {{ msg.model }}</template>
            </span>
            <div class="question-tutor__bubble">
              <p v-if="msg.role === 'user'">{{ msg.content }}</p>
              <div v-else class="question-tutor__answer">
                <template v-for="(block, bIdx) in parseTutorMarkdown(msg.content)" :key="bIdx">
                  <h4 v-if="block.kind === 'heading'" class="tutor-md-heading" :data-level="block.level">
                    <template v-for="(seg, sIdx) in block.runs" :key="sIdx">
                      <strong v-if="seg.kind === 'bold'">{{ seg.text }}</strong>
                      <code v-else-if="seg.kind === 'code'" class="tutor-md-code">{{ seg.text }}</code>
                      <MathText v-else :text="seg.text" :infer="mathInfer" />
                    </template>
                  </h4>
                  <component :is="block.ordered ? 'ol' : 'ul'" v-else-if="block.kind === 'list'" class="tutor-md-list">
                    <li v-for="(itemRuns, iIdx) in block.items" :key="iIdx">
                      <template v-for="(seg, sIdx) in itemRuns" :key="sIdx">
                        <strong v-if="seg.kind === 'bold'">{{ seg.text }}</strong>
                        <code v-else-if="seg.kind === 'code'" class="tutor-md-code">{{ seg.text }}</code>
                        <MathText v-else :text="seg.text" :infer="mathInfer" />
                      </template>
                    </li>
                  </component>
                  <p v-else-if="block.kind === 'paragraph'" class="tutor-md-para">
                    <template v-for="(seg, sIdx) in block.runs" :key="sIdx">
                      <strong v-if="seg.kind === 'bold'">{{ seg.text }}</strong>
                      <code v-else-if="seg.kind === 'code'" class="tutor-md-code">{{ seg.text }}</code>
                      <MathText v-else :text="seg.text" :infer="mathInfer" />
                    </template>
                  </p>
                  <MathText v-else :text="block.raw" :infer="mathInfer" />
                </template>
                <div v-if="msg.evidence && msg.evidence.status !== 'local'" class="tutor-sources">
                  <small>{{ msg.evidence.message }}</small>
                  <a v-for="(source, index) in msg.evidence.sources" :key="source.url" :href="source.url"
                    target="_blank" rel="noopener noreferrer">[{{ index + 1 }}] {{ source.title }}</a>
                </div>
              </div>
            </div>
          </div>

          <div v-if="busy" class="question-tutor__msg question-tutor__msg--assistant">
            <span class="question-tutor__role">AI 老师</span>
            <div class="question-tutor__bubble question-tutor__loading">
              <Loader2 :size="14" class="spin" />
              <span>{{ attachedImageCount > 0 ? '正在识图并结合题干推导…' : '正在结合题干推导思考…' }}</span>
            </div>
          </div>
        </div>

        <div v-else class="question-tutor__empty muted small">
          <p>{{ attachedImageCount > 0 ? '当前题图/表格将随问题一起发给 AI 识图解答。' : '题干与你的作答会自动带入对话。' }}</p>
        </div>

        <p v-if="error" class="question-tutor__error error-line" role="alert">
          <span>{{ error }}</span>
          <button v-if="lastFailedPrompt" type="button" class="btn-ghost btn-sm" @click="retryLast">重试</button>
        </p>
      </div>
    </TutorComposer>
  </TutorPanel>
</template>

<style scoped>
.question-tutor__head { display: flex; flex: none; align-items: center; justify-content: space-between; gap: 12px; }
.question-tutor__title { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 0 14px; min-width: 0; }
.question-tutor__title > svg { display: none; }
.question-tutor__title strong { font-size: 17px; font-weight: 600; }
.question-tutor__mode { color: var(--faint); font-size: 13px; }
.question-tutor__head-actions { display: inline-flex; flex: none; align-items: center; gap: 2px; margin-right: -9px; }
.question-tutor__head-actions button { width: var(--quiz-tool-size); height: var(--quiz-tool-size); min-height: 0; border-radius: 50%; }
.question-tutor__head-actions button:hover { background: var(--wash); }
.question-tutor__stem { font-size: 15px; line-height: 1.7; }
.question-tutor__stem p { margin: 6px 0; white-space: pre-wrap; }
/* The question asked is set heavier, the answer below it is plain text. */
.question-tutor__messages { display: flex; flex-direction: column; grid-area: 1 / 1; gap: 14px; min-width: 0; min-height: 0; overflow: auto; overflow-wrap: anywhere; overscroll-behavior: contain; }
.question-tutor__thread { display: grid; gap: 22px; }
.question-tutor__msg { display: grid; gap: 6px; min-width: 0; }
.question-tutor__msg--user { padding-top: 14px; border-top: 1px solid var(--line); }
.question-tutor__msg--user:first-child { padding-top: 0; border-top: 0; }
.question-tutor__msg--user .question-tutor__role { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.question-tutor__role { color: var(--faint); font-size: 13px; }
.question-tutor__bubble { min-width: 0; font-size: 15px; line-height: 1.75; }
.question-tutor__bubble p { line-height: inherit; white-space: pre-wrap; }
.question-tutor__msg--user .question-tutor__bubble { font-weight: 600; }
.question-tutor__answer { display: grid; gap: 10px; min-width: 0; }
.tutor-md-heading { margin-top: 4px; font-size: 15px; }
.tutor-md-heading[data-level='1'] { font-size: 16px; }
.tutor-md-list { display: grid; gap: 4px; margin: 0; padding-left: 1.3em; }
.tutor-md-code { font-size: 0.9em; }
.tutor-sources { display: grid; gap: 4px; margin-top: 4px; padding-top: 10px; border-top: 1px solid var(--line); color: var(--faint); font-size: 13px; }
.tutor-sources a { color: var(--ink); text-decoration-color: var(--line-strong); text-underline-offset: 4px; overflow-wrap: anywhere; }
.tutor-sources a:hover { text-decoration-color: currentColor; }
.question-tutor__loading { display: inline-flex; align-items: center; gap: 8px; color: var(--muted); }
.question-tutor__empty { padding: 8px 0; }
.question-tutor__error { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: 0 16px; }
</style>
