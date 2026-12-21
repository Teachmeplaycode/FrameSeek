<script setup lang="ts">
import { computed, ref } from 'vue'
import { CheckCircle2 } from 'lucide-vue-next'
import { blockProgress, changeBlock, isReference, type Work, type Workbench } from '../../services/workbench/spec'
import PracticeBlock from './PracticeBlock.vue'
import MathText from '../MathText.vue'

const props = defineProps<{ sheet: Workbench; work: Work; locked?: boolean; origin?: string }>()
const emit = defineEmits<{ change: [work: Work]; busy: [value: boolean] }>()
const preparing = ref<number>()
function busy(index: number, value: boolean) {
  preparing.value = value ? index : undefined
  emit('busy', value)
}
const items = computed(() => props.sheet.blocks.map((block, i) => ({ block, i, cells: props.work[i] ?? [] })))
const references = computed(() => items.value.filter(({ block }) => isReference(block)))
const inputs = computed(() => items.value.filter(({ block }) => !isReference(block)))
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
          <span>{{ origin || '实操题' }}</span>
          <span class="done"><CheckCircle2 v-if="progress.done === progress.total" :size="13" />已作答 {{ progress.done }} / {{ progress.total }} 项</span>
        </div>
        <h2>{{ sheet.title }}</h2>
        <div class="question-body"><MathText :text="sheet.task" :infer="false" /></div>
      </div>
      <PracticeBlock v-for="{ block, i, cells } in references" :key="i" :block="block" :cells="cells" locked />
    </div>
    <div class="answer-col">
      <PracticeBlock v-for="{ block, i, cells } in inputs" :key="i"
        :block="block" :cells="cells" :locked="!!locked || (preparing !== undefined && preparing !== i)"
        @busy="busy(i, $event)" @change="change(i, $event)" />
      <slot />
    </div>
  </article>
</template>

<style scoped>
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
@media(max-width:830px) {
  .practice-board--side { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .practice-board .question { padding: 16px; }
  .question-body { font-size: 14px; line-height: 1.75; }
  h2 { margin: 8px 0; }
}
</style>
