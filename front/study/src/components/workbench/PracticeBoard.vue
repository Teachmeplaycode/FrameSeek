<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { CheckCircle2, ChevronUp, Plus } from 'lucide-vue-next'
import { isLongPrompt } from '../../services/quiz/longPrompt'
import { blockAnswer, blockProgress, changeBlock, isReference, materialText, type PracticeView, type Work, type Workbench } from '../../services/workbench/spec'
import PracticeBlock from './PracticeBlock.vue'
import MathText from '../MathText.vue'
import AnswerTabs from '../AnswerTabs.vue'
import { REVIEW_LIMIT } from '../../services/quiz/answerLimits'

const props = defineProps<{ sheet: Workbench; work: Work; view?: PracticeView; locked?: boolean; origin?: string; questionId?: string }>()
const scratch = defineModel<boolean>('scratchOpen', { default: false })
const emit = defineEmits<{ change: [work: Work]; busy: [value: boolean]; view: [value: PracticeView] }>()
const preparing = ref<number>()
function busy(index: number, value: boolean) {
  preparing.value = value ? index : undefined
  emit('busy', value)
}
const items = computed(() => props.sheet.blocks.map((block, i) => ({ block, i, cells: props.work[i] ?? [] })))
const references = computed(() => items.value.filter(({ block }) => isReference(block)))
const inputs = computed(() => items.value.filter(({ block }) => !isReference(block)))
const hidden = computed(() => Array.isArray(props.view?.hidden) ? props.view.hidden : [])
const follow = computed(() => {
  const i = props.sheet.blocks.length
  return props.sheet.followUp && { block: props.sheet.followUp, i, cells: props.work[i] ?? [] }
})
const answered = computed(() => !!(follow.value && blockAnswer(follow.value.block, follow.value.cells)))
const followOpen = computed(() => !!follow.value && (props.view?.followOpen ?? !!follow.value.cells.length))
const followVisited = ref(followOpen.value)
const followField = ref<HTMLElement>()
function toggleChart(i: number) {
  if (props.locked || preparing.value !== undefined) return
  const ids = hidden.value.includes(i) ? hidden.value.filter(id => id !== i) : [...hidden.value, i]
  emit('view', { ...props.view, hidden: ids })
}
async function toggleFollow() {
  if (props.locked || preparing.value !== undefined) return
  const show = !followOpen.value
  followVisited.value = true
  emit('view', { ...props.view, followOpen: show })
  if (show) {
    await nextTick()
    followField.value?.focus({ preventScroll: true })
    followField.value?.scrollIntoView({ block: 'nearest' })
  }
}
const visible = computed(() => follow.value && followOpen.value ? [...inputs.value, follow.value] : inputs.value)
// Reserve a prompt column for actual reference material. A short prompt on its
// own leaves more space for the user's work when placed above the tools.
const side = computed(() => props.sheet.layout === 'side' && (references.value.length > 0 || isLongPrompt(props.sheet.task)))
const pair = computed(() => {
  if (visible.value.length !== 2) return false
  const [first, second] = visible.value
  const tool = first.block
  return second.block.kind === 'text' && (tool.kind === 'text' || tool.kind === 'terminal'
    || (tool.kind === 'table' && tool.columns.length <= 6))
})
// Only offer a one-click transfer when the formal destination is unambiguous.
const writing = computed(() => {
  const fields = visible.value.filter(({ block }) => block.kind === 'text')
  return fields.length === 1 ? fields[0] : undefined
})
const scratchContext = computed(() => materialText({
  ...props.sheet, blocks: inputs.value.flatMap(({ block }) => block.kind === 'text' ? [] : [block]),
}))
const transferError = ref('')
function transfer(text: string, image?: string) {
  if (!writing.value || props.locked) return
  const { i, cells } = writing.value
  const combined = [cells[0]?.trimEnd(), text].filter(Boolean).join('\n')
  if (combined.length > REVIEW_LIMIT) {
    transferError.value = '合并后超过 12,000 字符。请精简草稿后再填入，已保留原答案。'
    return
  }
  const photo = cells[1] || image
  change(i, photo ? [combined, photo] : [combined])
  transferError.value = ''
  scratch.value = false
}
const progress = computed(() => inputs.value.reduce(({ done, total }, { block, cells }) => {
  const [count, size] = blockProgress(block, cells)
  return { done: done + count, total: total + size }
}, { done: Number(answered.value), total: Number(answered.value) }))
function change(i: number, cells: string[]) {
  if (!props.locked) emit('change', changeBlock(props.sheet, props.work, i, cells))
}
</script>

<template>
  <article class="practice-board" :class="{ 'practice-board--side': side, 'practice-board--single': !side && !pair && !follow }">
    <div class="prompt-col">
      <div class="question">
        <div class="question-heading">
          <span class="kicker">{{ origin || '题目' }}</span>
          <h2>{{ sheet.title }}</h2>
          <span class="done"><CheckCircle2 v-if="progress.done === progress.total" :size="13" />已作答 {{ progress.done }} / {{ progress.total }} 项</span>
        </div>
        <div v-if="sheet.task.trim() !== sheet.title.trim()" class="question-body"><MathText :text="sheet.task" :infer="false" /></div>
      </div>
      <PracticeBlock v-for="{ block, i, cells } in references" :key="i" :block="block" :cells="cells" locked />
    </div>
    <component :is="questionId ? AnswerTabs : 'div'" class="response"
      v-bind="questionId ? { questionId, modelValue: scratch, disabled: !!locked || preparing !== undefined,
        canTransferScratch: !!writing, canTransferImage: !!writing && !writing.cells[1] } : {}"
      @update:model-value="scratch = $event; transferError = ''" @busy="emit('busy', $event)" @transfer-scratch="transfer">
      <template v-if="questionId" #status>
        <span v-if="follow" class="follow-actions">
          <slot name="status" />
          <button type="button" class="btn-ghost btn-sm" :aria-expanded="followOpen" :disabled="locked || preparing !== undefined"
            @click="toggleFollow">
            <ChevronUp v-if="followOpen" :size="15" /><Plus v-else :size="15" />
            {{ followOpen ? '收起追问' : answered ? '追问已答' : '追加一问' }}
          </button>
        </span>
        <slot v-else name="status" />
      </template>
      <template v-if="questionId && scratch" #context>
        <details v-if="scratchContext" class="scratch-context">
          <summary>查看原题材料</summary>
          <pre>{{ scratchContext }}</pre>
        </details>
        <p v-if="transferError" role="alert" class="error-line">{{ transferError }}</p>
      </template>
      <div class="answer-col">
        <div class="answer-blocks" :class="{ 'answer-blocks--pair': pair, 'answer-blocks--linked': pair && inputs[0]?.block.kind === 'table' && inputs[0].block.interval }">
          <PracticeBlock v-for="{ block, i, cells } in inputs" :key="i"
            :block="block" :cells="cells" :locked="!!locked || (preparing !== undefined && preparing !== i)"
            :hide-chart="hidden.includes(i)" @toggle-chart="toggleChart(i)"
            :omit-title="inputs.length === 1 && block.label.trim() === sheet.title.trim()"
            @busy="busy(i, $event)" @change="change(i, $event)" />
          <div v-if="follow && (followVisited || followOpen)" v-show="followOpen" ref="followField" class="follow-field" tabindex="-1">
            <PracticeBlock :block="follow.block" :cells="follow.cells"
              :locked="!!locked || (preparing !== undefined && preparing !== follow.i)"
              @busy="busy(follow.i, $event)" @change="change(follow.i, $event)" />
            <small>选答，填写后随本题一起评阅。</small>
          </div>
        </div>
        <button v-if="follow && !questionId" type="button" class="btn-ghost btn-sm" :aria-expanded="followOpen"
          :disabled="locked || preparing !== undefined" @click="toggleFollow">{{ followOpen ? '收起追问' : answered ? '追问已答' : '追加一问' }}</button>
        <slot />
      </div>
    </component>
  </article>
</template>

<style scoped>
/* The task, then the tools it needs. Two columns with a line between them once both fit. */
.practice-board, .prompt-col, .answer-col, .answer-blocks { display: grid; align-items: start; grid-template-columns: minmax(0, 1fr); gap: 16px; min-width: 0; }
.practice-board--single { max-width: 960px; }
.response { min-width: 0; }
.response > :deep([role=tabpanel]) { padding-top: 12px; }
.follow-actions { display: flex; align-items: center; gap: 14px; }
.follow-field { min-width: 0; scroll-margin-top: 56px; }
.follow-field:focus { outline: none; }
.follow-field small { color: var(--faint); font-size: 13px; }
.scratch-context { margin: 0 0 12px; font-size: 14px; }
.scratch-context summary { text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 5px; }
.scratch-context pre { max-height: 30vh; overflow: auto; font: 13px/1.7 var(--mono); overflow-wrap: anywhere; white-space: pre-wrap; }
.answer-col { container: answer-column / inline-size; gap: 12px; }
.answer-blocks { row-gap: 28px; }
.question { overflow-wrap: anywhere; }
.question-heading, .done { display: flex; align-items: center; gap: 6px; }
.question-heading { flex-wrap: wrap; gap: 2px 16px; }
.kicker, .done { color: var(--faint); font-size: 14px; font-variant-numeric: tabular-nums; }
.done { margin-left: auto; }
h2 { flex: 1 1 10em; font-size: 22px; line-height: 1.5; }
.question-body { margin: 8px 0 0; font-size: 16px; line-height: 1.8; white-space: pre-wrap; }
@container quiz-stage (min-width: 880px) {
  .practice-board--side { grid-template-columns: minmax(285px, .86fr) minmax(0, 1.65fr); gap: clamp(20px, 2.4vw, 40px); }
  .practice-board--side .response { padding-left: clamp(18px, 2.4vw, 40px); border-left: 1px solid var(--line); }
  .practice-board--side h2 { order: 1; flex-basis: 100%; }
}
@container answer-column (min-width: 880px) {
  .answer-blocks--pair { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 40px; }
  .answer-blocks--linked { grid-template-columns: minmax(0, 1.42fr) minmax(0, 1fr); }
}
@container quiz-stage (max-width: 500px) {
  .follow-actions :deep([role=status]) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
}
@media (max-width: 640px) {
  .practice-board, .prompt-col, .answer-col { gap: 12px; }
  .answer-blocks { row-gap: 18px; }
  h2 { flex-basis: 9em; font-size: 16px; line-height: 1.45; }
  .kicker, .done { font-size: 12.5px; }
  .question-heading { gap: 2px 10px; }
  .practice-board:has(.answer-tabs) .kicker { display: none; }
  .question-body { font-size: 14px; line-height: 1.65; }
}
</style>
