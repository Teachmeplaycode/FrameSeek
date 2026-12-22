<script setup lang="ts">
import { computed, ref } from 'vue'
import { CheckCircle2 } from 'lucide-vue-next'
import { isLongPrompt } from '../../services/quiz/longPrompt'
import { blockProgress, changeBlock, isReference, materialText, type Work, type Workbench } from '../../services/workbench/spec'
import PracticeBlock from './PracticeBlock.vue'
import MathText from '../MathText.vue'
import AnswerTabs from '../AnswerTabs.vue'
import { REVIEW_LIMIT } from '../../services/quiz/answerLimits'

const props = defineProps<{ sheet: Workbench; work: Work; locked?: boolean; origin?: string; questionId?: string }>()
const scratch = defineModel<boolean>('scratchOpen', { default: false })
const emit = defineEmits<{ change: [work: Work]; busy: [value: boolean] }>()
const preparing = ref<number>()
function busy(index: number, value: boolean) {
  preparing.value = value ? index : undefined
  emit('busy', value)
}
const items = computed(() => props.sheet.blocks.map((block, i) => ({ block, i, cells: props.work[i] ?? [] })))
const references = computed(() => items.value.filter(({ block }) => isReference(block)))
const inputs = computed(() => items.value.filter(({ block }) => !isReference(block)))
// Reserve a prompt column for actual reference material. A short prompt on its
// own leaves more space for the user's work when placed above the tools.
const side = computed(() => props.sheet.layout === 'side' && (references.value.length > 0 || isLongPrompt(props.sheet.task)))
const pair = computed(() => {
  if (inputs.value.length !== 2) return false
  const [first, second] = inputs.value
  const tool = first.block
  return second.block.kind === 'text' && (tool.kind === 'text' || tool.kind === 'terminal'
    || (tool.kind === 'table' && tool.columns.length <= 6))
})
// Only offer a one-click transfer when the formal destination is unambiguous.
const writing = computed(() => {
  const fields = inputs.value.filter(({ block }) => block.kind === 'text')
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
}, { done: 0, total: 0 }))
function change(i: number, cells: string[]) {
  if (!props.locked) emit('change', changeBlock(props.sheet, props.work, i, cells))
}
</script>

<template>
  <article class="practice-board" :class="{ 'practice-board--side': side, 'practice-board--single': !side && !pair }">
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
      <template v-if="questionId" #status><slot name="status" /></template>
      <template v-if="questionId && scratch" #context>
        <details v-if="scratchContext" class="scratch-context">
          <summary>查看原题材料</summary>
          <pre>{{ scratchContext }}</pre>
        </details>
        <p v-if="transferError" role="alert" class="error-line">{{ transferError }}</p>
      </template>
      <div class="answer-col">
        <div class="answer-blocks" :class="{ 'answer-blocks--pair': pair }">
          <PracticeBlock v-for="{ block, i, cells } in inputs" :key="i"
            :block="block" :cells="cells" :locked="!!locked || (preparing !== undefined && preparing !== i)"
            :omit-title="inputs.length === 1 && block.label.trim() === sheet.title.trim()"
            @busy="busy(i, $event)" @change="change(i, $event)" />
        </div>
        <slot />
      </div>
    </component>
  </article>
</template>

<style scoped>
.response { min-width: 0; }
.response > :deep([role=tabpanel]) { padding-top: 9px; }
.response > :deep(.answer-tabs__bar) { padding-block: 5px; }
.scratch-context { margin: 0 0 12px; font-size: 14px; }
.scratch-context summary { cursor: pointer; color: var(--blue); }
.scratch-context pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 30vh; overflow: auto; font: 13px/1.65 var(--mono); }
.practice-board, .prompt-col, .answer-col, .answer-blocks {
  display: grid;
  align-items: start;
  gap: 12px;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
}
.practice-board {
  padding: clamp(12px, 1.4vw, 20px);
  background: var(--panel-solid);
  border: 1px solid var(--line);
  border-radius: 14px;
  gap: 8px;
}
.practice-board--single { max-width: 1040px; }
.answer-col { container: answer-column / inline-size; gap: 8px; }
.question { overflow-wrap: anywhere; }
.question-heading, .done { display: flex; align-items: center; gap: 6px; }
.question-heading { flex-wrap: wrap; gap: 6px 12px; }
.kicker, .done { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.kicker { font-weight: 600; }
.done { margin-left: auto; color: var(--faint); }
h2 { flex: 1 1 10em; margin: 0; font-size: clamp(18px, 1.55vw, 22px); font-weight: 650; line-height: 1.4; }
.question-body { color: var(--ink-soft); font-size: 15px; line-height: 1.75; margin: 6px 0 0; white-space: pre-wrap; }
@container quiz-stage (min-width: 880px) {
  .practice-board--side { grid-template-columns: minmax(285px, .86fr) minmax(0, 1.65fr); gap: 20px; }
  .practice-board--side .prompt-col { padding: 6px 0; }
  .practice-board--side .response { padding-left: 18px; border-left: 1px solid var(--line); }
  .practice-board--side h2 { flex-basis: 100%; order: 1; }
}
@container answer-column (min-width: 880px) {
  .answer-blocks--pair { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; }
}
@media (max-width: 560px) {
  .practice-board { padding: 10px; border-radius: 10px; }
  .question-heading { gap: 4px 8px; }
  .practice-board:has(.answer-tabs) .kicker { display: none; }
  .question-body { font-size: 14px; line-height: 1.65; }
  h2 { flex-basis: 9em; }
}
</style>
