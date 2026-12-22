<script setup lang="ts">
import { computed, ref } from 'vue'
import { CheckCircle2 } from 'lucide-vue-next'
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
  <article class="practice-board" :class="'practice-board--' + sheet.layout">
    <div class="prompt-col">
      <div class="question">
        <div class="kicker">
          <span>{{ origin || '题目' }}</span>
          <span class="done"><CheckCircle2 v-if="progress.done === progress.total" :size="13" />已作答 {{ progress.done }} / {{ progress.total }} 项</span>
        </div>
        <h2>{{ sheet.title }}</h2>
        <div class="question-body"><MathText :text="sheet.task" :infer="false" /></div>
      </div>
      <PracticeBlock v-for="{ block, i, cells } in references" :key="i" :block="block" :cells="cells" locked />
    </div>
    <component :is="questionId ? AnswerTabs : 'div'" class="response"
      v-bind="questionId ? { questionId, modelValue: scratch, disabled: !!locked || preparing !== undefined,
        canTransferScratch: !!writing, canTransferImage: !!writing && !writing.cells[1] } : {}"
      @update:model-value="scratch = $event; transferError = ''" @busy="emit('busy', $event)" @transfer-scratch="transfer">
      <template v-if="questionId && scratch" #context>
        <details v-if="scratchContext" class="scratch-context">
          <summary>查看原题材料</summary>
          <pre>{{ scratchContext }}</pre>
        </details>
        <p v-if="transferError" role="alert" class="error-line">{{ transferError }}</p>
      </template>
      <div class="answer-col">
        <PracticeBlock v-for="{ block, i, cells } in inputs" :key="i"
          :block="block" :cells="cells" :locked="!!locked || (preparing !== undefined && preparing !== i)"
          @busy="busy(i, $event)" @change="change(i, $event)" />
        <slot />
      </div>
    </component>
  </article>
</template>

<style scoped>
.response { min-width: 0; }
.response.answer-tabs { padding: 0 12px 12px; background: var(--panel-solid); border-radius: 14px; border: 1px solid var(--line); }
.response :deep(.answer-tabs__bar) { border-radius: 14px 14px 0 0; }
.scratch-context { margin: 0 0 12px; font-size: 14px; }
.scratch-context summary { cursor: pointer; color: var(--blue); }
.scratch-context pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 30vh; overflow: auto; font: 13px/1.65 var(--mono); }
.practice-board, .prompt-col, .answer-col { display: grid; align-items: start; gap: 14px; min-width: 0; grid-template-columns: minmax(0, 1fr); }
.practice-board--side { grid-template-columns: minmax(280px, .84fr) minmax(0, 1.6fr); gap: 20px; }
.question { padding: 22px 23px; background: var(--panel-solid); border: 1px solid var(--line); border-radius: 14px; overflow-wrap: anywhere; }
.kicker, .done { display: flex; gap: 6px; align-items: center; font-size: 12px; }
.kicker { flex-wrap: wrap; color: var(--blue); font-weight: 600; }
.done { margin-left: auto; color: var(--faint); font-weight: 400; }
h2 { margin: 14px 0 10px; font-weight: 650; font-size: clamp(20px,1.8vw,25px); letter-spacing: -.025em; line-height: 1.35; }
.question-body { color: var(--ink-soft); font-size: 15px; line-height: 1.85; margin: 0; white-space: pre-wrap; }
.practice-board--top .question { padding: 18px 21px; }
.practice-board--top h2 { margin: 7px 0; }
@container quiz-stage (max-width: 830px) {
  .practice-board--side { grid-template-columns: minmax(0, 1fr); gap: 12px; }
}
@media(max-width:830px) {
  .practice-board--side { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .practice-board .question { padding: 16px; }
  .question-body { font-size: 14px; line-height: 1.75; }
  h2 { margin: 8px 0; }
}
</style>
