<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { Loader2, MessageCircleQuestion, RotateCcw, Send, Square, X } from 'lucide-vue-next'
import type { GradeStatus, ParsedQuestion, QuizQuestion } from '../types'
import { getActivePinia } from 'pinia'
import { useReviewStore } from '../stores/review'
import { isMathQuestionType } from '../services/questions/mathResponse'
import { askQuestionTutor, type TutorMessage } from '../services/assist/questionTutor'
import MathText from './MathText.vue'

const props = defineProps<{
  question: QuizQuestion | ParsedQuestion
  userAnswer?: string | string[]
  expectedAnswer?: string
  explanation?: string
  status?: GradeStatus
  revealAnswer: boolean
  open: boolean
  messages: TutorMessage[]
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  'update:messages': [value: TutorMessage[]]
}>()

const store = getActivePinia() ? useReviewStore() : null
const draft = ref('')
const busy = ref(false)
const error = ref('')
const lastFailedPrompt = ref('')
const listRef = ref<HTMLElement | null>(null)
let controller: AbortController | null = null
let seq = 0

const mathInfer = computed(() => isMathQuestionType(props.question.type) || props.question.type === 'short' || props.question.type === 'choice' || props.question.type === 'blank')
const latestModel = computed(() => [...props.messages].reverse().find((item) => item.role === 'assistant' && item.model)?.model ?? '')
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
    listRef.value.scrollTop = listRef.value.scrollHeight
  }
}

function abortInFlight() {
  controller?.abort()
  controller = null
  busy.value = false
}

async function submitPrompt(rawPrompt?: string) {
  const prompt = (rawPrompt ?? draft.value).trim()
  if (!prompt || busy.value) return

  const priorHistory = props.messages.map(({ role, content }) => ({ role, content }))
  const userMessage: TutorMessage = { id: `u-${Date.now()}-${++seq}`, role: 'user', content: prompt }
  const withUser = [...props.messages, userMessage]
  emit('update:messages', withUser)
  if (!rawPrompt) draft.value = ''
  error.value = ''
  lastFailedPrompt.value = ''
  await scrollBottom()

  controller?.abort()
  const active = new AbortController()
  controller = active
  busy.value = true
  try {
    const result = await askQuestionTutor({
      question: props.question,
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
    if (active.signal.aborted) return
    const reply: TutorMessage = {
      id: `a-${Date.now()}-${++seq}`,
      role: 'assistant',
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
  abortInFlight()
  error.value = ''
  lastFailedPrompt.value = ''
  emit('update:messages', [])
}

function retryLast() {
  if (!lastFailedPrompt.value || busy.value) return
  const target = lastFailedPrompt.value
  const trimmed = props.messages.length && props.messages[props.messages.length - 1]?.role === 'user' && props.messages[props.messages.length - 1]?.content === target
    ? props.messages.slice(0, -1)
    : props.messages
  emit('update:messages', trimmed)
  void submitPrompt(target)
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void submitPrompt()
  }
}

watch(() => props.question.id, () => {
  abortInFlight()
  draft.value = ''
  error.value = ''
  lastFailedPrompt.value = ''
})

watch(() => props.open, (isOpen) => {
  if (isOpen) void scrollBottom()
})

onBeforeUnmount(() => abortInFlight())
</script>

<template>
  <section v-if="open" class="question-tutor card" aria-label="AI 答疑">
    <header class="question-tutor__head">
      <div class="question-tutor__title">
        <MessageCircleQuestion :size="16" />
        <strong>AI 答疑</strong>
        <span class="question-tutor__mode">{{ revealAnswer ? '已结合解析' : '思路引导 · 不剧透' }}</span>
        <span v-if="latestModel" class="muted small">{{ latestModel }}</span>
      </div>
      <div class="question-tutor__head-actions">
        <button
          v-if="messages.length"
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
          <X :size="14" /> 收起
        </button>
      </div>
    </header>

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

    <div v-if="messages.length || busy" ref="listRef" class="question-tutor__messages" aria-live="polite">
      <div
        v-for="msg in messages"
        :key="msg.id"
        class="question-tutor__msg"
        :class="`question-tutor__msg--${msg.role}`"
      >
        <span class="question-tutor__role">{{ msg.role === 'user' ? '你' : 'AI 老师' }}</span>
        <div class="question-tutor__bubble">
          <p v-if="msg.role === 'user'">{{ msg.content }}</p>
          <div v-else class="question-tutor__answer">
            <MathText :text="msg.content" :infer="mathInfer" />
          </div>
        </div>
      </div>

      <div v-if="busy" class="question-tutor__msg question-tutor__msg--assistant">
        <span class="question-tutor__role">AI 老师</span>
        <div class="question-tutor__bubble question-tutor__loading">
          <Loader2 :size="14" class="spin" />
          <span>正在结合题目推导思考…</span>
          <button type="button" class="mini-command" @click="abortInFlight"><Square :size="11" /> 停止</button>
        </div>
      </div>
    </div>

    <p v-else class="question-tutor__empty muted small">
      点击上方快捷问题，或直接在下面输入你卡住的地方，支持追问推导每一步。
    </p>

    <p v-if="error" class="question-tutor__error error-line" role="alert">
      <span>{{ error }}</span>
      <button v-if="lastFailedPrompt" type="button" class="btn-ghost btn-sm" @click="retryLast">重试</button>
    </p>

    <form class="question-tutor__composer" @submit.prevent="submitPrompt()">
      <textarea
        v-model="draft"
        rows="1"
        :disabled="busy"
        aria-label="向 AI 提问"
        placeholder="输入你不理解的地方，如「第 5 步为什么缺页？」（Enter 发送，Shift+Enter 换行）"
        @keydown="onKeydown"
      />
      <button type="submit" class="btn-dark btn-sm" :disabled="busy || !draft.trim()">
        <Send :size="13" /> 发送
      </button>
    </form>
  </section>
</template>

<style scoped>
.question-tutor {
  padding: 0.95rem 1.15rem;
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--ink);
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
}

.question-tutor__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  flex-wrap: wrap;
}

.question-tutor__title {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  flex-wrap: wrap;
}

.question-tutor__mode {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--soft);
  color: var(--muted);
  font-size: 12px;
  font-weight: 500;
}

.question-tutor__head-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
}

.question-tutor__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.question-tutor__messages {
  max-height: 320px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  padding: 0.25rem 0.15rem;
}

.question-tutor__msg {
  display: flex;
  flex-direction: column;
  gap: 0.22rem;
}

.question-tutor__msg--user {
  align-items: flex-end;
}

.question-tutor__msg--assistant {
  align-items: flex-start;
}

.question-tutor__role {
  font-size: 11.5px;
  color: var(--muted);
  padding: 0 0.25rem;
}

.question-tutor__bubble {
  max-width: min(100%, 680px);
  padding: 0.65rem 0.85rem;
  border-radius: 12px;
  border: 1px solid var(--line);
  font-size: 0.92rem;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.question-tutor__msg--user .question-tutor__bubble {
  background: var(--soft);
  border-color: var(--line-strong);
}

.question-tutor__msg--assistant .question-tutor__bubble {
  background: var(--panel-solid, #fff);
  width: 100%;
}

.question-tutor__bubble p {
  margin: 0;
  white-space: pre-wrap;
}

.question-tutor__loading {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  width: auto;
  color: var(--muted);
}

.question-tutor__empty {
  margin: 0;
  padding: 0.35rem 0;
}

.question-tutor__error {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.question-tutor__composer {
  display: flex;
  align-items: flex-end;
  gap: 0.5rem;
}

.question-tutor__composer textarea {
  flex: 1;
  min-width: 0;
  min-height: 38px;
  max-height: 110px;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm, 11px);
  background: var(--panel-solid, #fff);
  color: var(--ink);
  font: inherit;
  font-size: 0.92rem;
  line-height: 1.45;
  resize: vertical;
}

.question-tutor__composer textarea:focus {
  outline: 2px solid var(--accent, #1e2be0);
  outline-offset: 1px;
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
