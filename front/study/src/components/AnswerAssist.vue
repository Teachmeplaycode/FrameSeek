<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { CornerDownLeft, Lightbulb, Loader2, PenLine, Sparkles, X } from 'lucide-vue-next'
import type { QuizQuestion } from '../types'
import { useReviewStore } from '../stores/review'
import { hintPenalty, requestAssist } from '../services/assist/answerAssist'

const props = defineProps<{ question: QuizQuestion; value: string | string[] | undefined }>()
const emit = defineEmits<{ insert: [text: string] }>()

const store = useReviewStore()
const hints = ref<{ level: number; text: string }[]>([])
const suggestion = ref('')
const busy = ref<'hint' | 'complete' | null>(null)
const error = ref('')
// Hints and continuations run independently: a pause-triggered continuation must not cancel a hint.
const controllers: Partial<Record<'hint' | 'complete', AbortController>> = {}
let timer: ReturnType<typeof setTimeout> | undefined

const canComplete = computed(() => props.question.type === 'short' || props.question.type === 'writing')
const text = computed(() => (Array.isArray(props.value) ? props.value.map((item, index) => `第${index + 1}空：${item || '（空）'}`).join('；') : props.value ?? ''))
const canRequestCompletion = computed(() => canComplete.value && (props.question.type === 'short' || !!text.value.trim()))
const used = computed(() => store.hintUsage[props.question.id] ?? 0)
const nextPenalty = computed(() => hintPenalty(used.value + 1).toFixed(2))
const nextLevel = computed(() => Math.min(3, hints.value.length + 1))
const hintLabel = computed(() => hints.value.length >= 3 ? '提示已用完' : hints.value.length ? '更具体一点' : '给个提示')
const context = computed(() => store.knowledgeContext(props.question))

async function call(mode: 'hint' | 'complete') {
  if (store.submitting || (mode === 'complete' && !canRequestCompletion.value)) return
  if (mode === 'complete') clearTimeout(timer)
  controllers[mode]?.abort()
  const controller = new AbortController()
  controllers[mode] = controller
  busy.value = mode
  error.value = ''
  try {
    const result = await requestAssist({
      mode,
      question: props.question,
      userAnswer: text.value,
      level: nextLevel.value,
      context: context.value,
      signal: controller.signal,
    })
    if (controller.signal.aborted || store.submitting) return
    if (mode === 'hint') {
      if (!result) {
        error.value = '暂时没有更好的提示'
        return
      }
      hints.value = [...hints.value, { level: nextLevel.value, text: result }]
      store.recordHint(props.question.id)
    } else {
      suggestion.value = result
    }
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : 'AI 辅助暂时不可用'
  } finally {
    if (controllers[mode] === controller) {
      controllers[mode] = undefined
      busy.value = controllers.hint ? 'hint' : controllers.complete ? 'complete' : null
    }
  }
}

function accept() {
  if (store.submitting || !suggestion.value) return false
  emit('insert', suggestion.value)
  store.recordHint(props.question.id)
  suggestion.value = ''
  return true
}

function dismiss() {
  clearTimeout(timer)
  controllers.complete?.abort()
  suggestion.value = ''
}

watch(() => props.value, (value) => {
  dismiss()
  if (!store.assist.enabled || !store.assist.autoComplete || !canComplete.value || typeof value !== 'string') return
  if (value.trim().length < 6 || /[。.!?！？]\s*$/.test(value)) return
  timer = setTimeout(() => { void call('complete') }, 1400)
})

watch(() => store.assist.autoComplete, (enabled) => {
  if (!enabled) clearTimeout(timer)
})

watch(() => props.question.id, () => {
  dismiss()
  controllers.hint?.abort()
  hints.value = []
  error.value = ''
})

onBeforeUnmount(() => {
  clearTimeout(timer)
  controllers.hint?.abort()
  controllers.complete?.abort()
})

defineExpose({ accept, dismiss, hasSuggestion: () => Boolean(suggestion.value) })
</script>

<template>
  <section class="answer-assist" aria-label="AI 辅助">
    <div class="assist-tools">
      <span class="assist-title" :title="store.assistStatus?.defaultModel"><Sparkles :size="14" aria-hidden="true" /> AI 提示</span>
      <button type="button" class="quiz-tool" :aria-label="hintLabel" :title="hintLabel"
        :disabled="store.submitting || Boolean(busy) || hints.length >= 3" @click="call('hint')">
        <Lightbulb :size="17" aria-hidden="true" />
      </button>
      <button v-if="canComplete" type="button" class="quiz-tool" aria-label="续写一句" title="续写一句"
        :disabled="store.submitting || Boolean(busy) || !canRequestCompletion" @click="call('complete')">
        <PenLine :size="17" aria-hidden="true" />
      </button>
      <small class="muted small" role="status">
        <span v-if="used">已用 {{ used }} 次，本题计分 ×{{ hintPenalty(used).toFixed(2) }}</span>
        <span v-if="hints.length >= 3">提示已用完</span>
        <span v-else-if="!used">{{ canComplete ? '查看提示或接受续写' : '查看提示' }}后计分 ×{{ nextPenalty }}</span>
        <span v-else-if="hintPenalty(used) !== hintPenalty(used + 1)">下次 ×{{ nextPenalty }}</span>
      </small>
    </div>

    <div v-if="suggestion" class="assist-ghost" role="status">
      <p><span class="assist-ghost__typed">…{{ text.slice(-14) }}</span><mark>{{ suggestion }}</mark></p>
      <button type="button" class="quiz-tool" aria-label="接受续写" title="接受续写（Tab）" @click="accept">
        <CornerDownLeft :size="17" aria-hidden="true" />
      </button>
      <button type="button" class="quiz-tool" aria-label="忽略续写" title="忽略续写（Esc）" @click="dismiss">
        <X :size="17" aria-hidden="true" />
      </button>
      <small class="muted small"><kbd>Tab</kbd> 接受续写 · <kbd>Esc</kbd> 忽略</small>
    </div>

    <ol v-if="hints.length" class="assist-hints">
      <li v-for="hint in hints" :key="hint.level"><span class="hint-level">{{ hint.level }}</span>{{ hint.text }}</li>
    </ol>

    <p v-if="busy" class="muted small"><Loader2 :size="13" class="spin" /> {{ busy === 'hint' ? '正在想提示…' : '正在续写…' }}</p>
    <p v-if="error" class="error-line" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.answer-assist {
  min-width: 0; display: grid; gap: 8px; padding: 5px 10px; margin-top: 12px;
  background: var(--soft); border: 1px solid var(--line); border-radius: 10px; overflow-wrap: anywhere;
}
.assist-tools, .assist-title, .assist-tools small { display: flex; align-items: center; gap: 4px; }
.assist-title { margin-right: 6px; font-size: 13px; font-weight: 600; }
.assist-tools, .assist-tools small { flex-wrap: wrap; }
.assist-tools small { margin-left: auto; column-gap: 10px; }
.assist-ghost { gap: 4px; }
.assist-ghost small { grid-column: 1 / -1; }
</style>
