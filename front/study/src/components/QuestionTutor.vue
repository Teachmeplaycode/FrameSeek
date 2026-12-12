<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { getActivePinia } from 'pinia'
import { ImageIcon, Loader2, MessageCircleQuestion, RotateCcw, Send, Square, X } from 'lucide-vue-next'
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
const stemOpen = ref(props.showStemPreview)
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
const contextSummary = computed(() =>
  attachedImageCount.value > 0 ? `已带题干 · 含 ${attachedImageCount.value} 张图` : '已带题干',
)
const mathInfer = computed(() => isMathQuestionType(props.question.type) || props.question.type === 'short' || props.question.type === 'choice' || props.question.type === 'blank')
const latestModel = computed(() => [...visible.value].reverse().find((item) => item.role === 'assistant' && item.model)?.model ?? '')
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

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void submitPrompt()
  }
}

watch(() => [props.question.id, props.revealAnswer] as const, ([id, reveal], [lastId, wasRevealed]) => {
  if (id === lastId && (!wasRevealed || reveal)) return
  sourceCheck.reset()
  abortInFlight()
  stemOpen.value = props.showStemPreview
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
          title="清空当前对话"
          @click="clearThread"
        >
          <RotateCcw :size="13" /> 清空
        </button>
        <button
          type="button"
          class="btn-ghost btn-sm"
          aria-label="收起答疑"
          @click="emit('update:open', false)"
        >
          <X :size="14" />
        </button>
      </div>
    </header>

    <div ref="listRef" class="question-tutor__messages">
      <div class="question-tutor__context-row">
        <span class="question-tutor__ctx-badge" :class="{ 'has-images': attachedImageCount > 0 }">
          <ImageIcon v-if="attachedImageCount > 0" :size="12" />
          {{ contextSummary }}
        </span>
        <span v-if="latestModel" class="muted small">{{ latestModel }}</span>
      </div>

      <div class="tutor-tools">
        <select v-model="searchMode" aria-label="查证方式" :disabled="busy">
          <option value="local">仅当前资料</option>
          <option value="auto">自动联网</option>
          <option value="verify">主动查证</option>
        </select>
        <button type="button" class="mini-command" :disabled="busy" @click="submitPrompt('核查原文是否缺图或缺项')">核查原文</button>
        <button v-if="sourceAction" type="button" class="mini-command" :disabled="busy" @click="submitPrompt(sourceAction)">{{ sourceAction }}</button>
      </div>
      <small v-if="searchMode !== 'local'" class="muted">联网仅检索公开概念。需开启设置中的联网查证。</small>

      <details class="question-tutor__stem" :open="stemOpen" @toggle="stemOpen = ($event.target as HTMLDetailsElement).open">
        <summary>查看题干与题图</summary>
        <p v-if="question.passage">{{ question.passage }}</p>
        <MathText :text="question.stem" :infer="mathInfer" />
        <QuestionFigures :asset-ids="question.figureAssetIds" :asset-urls="effectiveAssetUrls" />
        <QuestionVisualImage v-if="question.visual && effectiveAssetUrls?.[question.visual.assetId]"
          :visual="question.visual" :asset-url="effectiveAssetUrls[question.visual.assetId]" />
        <p v-for="option in question.options" :key="option.label">{{ option.label }}. <MathText :text="option.text" :infer="false" /></p>
      </details>

      <div class="question-tutor__chips" role="group" aria-label="快捷提问">
        <button
          v-for="item in quickPrompts"
          :key="item"
          type="button"
          class="mini-command"
          :disabled="busy"
          @click="submitPrompt(item)"
        >
          {{ item }}
        </button>
      </div>

      <div v-if="visible.length || busy" class="question-tutor__thread" aria-live="polite">
        <div
          v-for="msg in visible"
          :key="msg.id"
          class="question-tutor__msg"
          :class="`question-tutor__msg--${msg.role}`"
        >
          <span class="question-tutor__role">{{ msg.role === 'user' ? '你' : msg.provider === 'local-source' ? '原文核查 · 本机' : 'AI 老师' }}</span>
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

        <div v-if="busy"  class="question-tutor__msg question-tutor__msg--assistant">
          <span class="question-tutor__role">AI 老师</span>
          <div class="question-tutor__bubble question-tutor__loading">
            <Loader2 :size="14" class="spin" />
            <span>{{ attachedImageCount > 0 ? '正在识图并结合题干推导…' : '正在结合题干推导思考…' }}</span>
            <button type="button" class="mini-command" @click="abortInFlight"><Square :size="11" /> 停止</button>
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

    <form class="question-tutor__composer" @submit.prevent="submitPrompt()">
      <textarea
        v-model="draft"
        rows="2"
        :disabled="busy"
        aria-label="向 AI 提问"
        placeholder="输入卡住的地方，如「表里第2行怎么算？」（Enter 发送）"
        @keydown="onKeydown"
      />
      <button type="submit" class="btn-dark btn-sm" :disabled="busy || !draft.trim()">
        <Send :size="13" /> 发送
      </button>
    </form>
  </TutorPanel>
</template>

<style scoped>
.tutor-tools { display: flex; gap: .35rem; flex-wrap: wrap; align-items: center; }
.tutor-tools select {
  padding: .3rem .5rem; border-radius: 8px; color: var(--ink);
  border: 1px solid var(--line); background: var(--panel-solid); font: inherit; font-size: .79rem;
}
.tutor-sources { display: grid; gap: .25rem; border-top: 1px solid var(--line); padding-top: .45rem; }
.tutor-sources a { color: var(--blue-deep); font-size: .8rem; overflow-wrap: anywhere; }
.question-tutor__head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.question-tutor__title {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  flex-wrap: wrap;
  min-width: 0;
}

.question-tutor__mode {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--soft);
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 500;
}

.question-tutor__head-actions {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
}

.question-tutor__context-row {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.question-tutor__ctx-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--soft);
  border: 1px solid var(--line);
  color: var(--muted);
  font-size: 11.5px;
}

.question-tutor__ctx-badge.has-images {
  background: var(--blue-wash, #eceefe);
  border-color: var(--blue-soft, #c9cdf8);
  color: var(--blue-deep, #141db0);
  font-weight: 500;
}

.question-tutor__stem {
  padding: .45rem .65rem;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--soft);
  font-size: .9rem;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.question-tutor__stem summary { color: var(--muted); cursor: pointer; font-size: .83rem; }
.question-tutor__stem[open] summary { margin-bottom: .5rem; }
.question-tutor__stem p { margin: .35rem 0; white-space: pre-wrap; }

.question-tutor__chips {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.question-tutor__messages {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  padding: 0 .15rem .25rem 0;
}

.question-tutor__messages, .question-tutor__thread {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}

.question-tutor__msg {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.question-tutor__msg--user {
  align-items: flex-end;
}

.question-tutor__msg--assistant {
  align-items: flex-start;
}

.question-tutor__role {
  font-size: 11px;
  color: var(--muted);
  padding: 0 0.25rem;
}

.question-tutor__bubble {
  max-width: 100%;
  padding: 0.6rem 0.8rem;
  border-radius: 12px;
  border: 1px solid var(--line);
  font-size: 0.88rem;
  line-height: 1.58;
  overflow-wrap: anywhere;
}

.question-tutor__msg--user .question-tutor__bubble {
  background: var(--soft);
  border-color: var(--line-strong);
  max-width: 88%;
}

.question-tutor__msg--assistant .question-tutor__bubble {
  background: var(--paper, #f7f7f5);
  width: 100%;
}

.question-tutor__bubble p {
  margin: 0;
  white-space: pre-wrap;
}

.question-tutor__answer {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.tutor-md-heading {
  margin: 0.25rem 0 0;
  font-size: 0.94rem;
  font-weight: 700;
  line-height: 1.4;
  color: var(--ink);
}

.tutor-md-heading[data-level='1'] {
  font-size: 0.98rem;
}

.tutor-md-list {
  margin: 0;
  padding-left: 1.25rem;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.tutor-md-para {
  margin: 0;
  white-space: pre-wrap;
}

.tutor-md-code {
  padding: 1px 5px;
  border-radius: 5px;
  background: rgb(16 18 23 / 7%);
  font-family: var(--mono, ui-monospace, monospace);
  font-size: 0.84em;
}

.question-tutor__loading {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  width: auto;
  color: var(--muted);
}

.question-tutor__empty {
  flex: 1 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 1rem 0.5rem;
}

.question-tutor__empty p {
  margin: 0;
  line-height: 1.6;
}

.question-tutor__error {
  flex: none;
  margin: 0;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.question-tutor__composer {
  flex: none;
  display: flex;
  align-items: flex-end;
  gap: 0.45rem;
  padding-top: 0.5rem;
  border-top: 1px solid var(--line);
}

.question-tutor__composer textarea {
  flex: 1;
  min-width: 0;
  min-height: 50px;
  max-height: 112px;
  padding: 0.48rem 0.68rem;
  border: 1px solid var(--line-strong);
  border-radius: 12px;
  background: var(--panel-solid, #fff);
  color: var(--ink);
  font: inherit;
  font-size: max(.87rem, 16px);
  line-height: 1.45;
  resize: none;
  outline: none;
  box-shadow: none;
  appearance: none;
}

.question-tutor__composer textarea:focus {
  border-color: var(--ink);
  box-shadow: 0 0 0 1px var(--ink);
}

.spin {
  animation: tutor-spin 0.9s linear infinite;
}

@keyframes tutor-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
