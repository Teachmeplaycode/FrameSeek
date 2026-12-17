<script setup lang="ts">
import { computed } from 'vue'
import type { ParsedQuestion } from '../types'
import { choiceReasons } from '../services/questions/choiceReasons'
import MathText from './MathText.vue'

const props = defineProps<{ question: ParsedQuestion; infer: boolean }>()
const reasons = computed(() => props.question.explanationSource === 'ai' && !props.question.explanationEdited
  ? choiceReasons(props.question) : undefined)
</script>

<template>
  <dl v-if="reasons" class="choice-reasons" aria-label="逐项解析">
    <div v-for="item in reasons" :key="item.label" :class="{ selected: item.correct }">
      <dt>{{ item.label }} · {{ item.correct ? '应选' : '不选' }}</dt>
      <dd><MathText :text="item.reason" :infer="infer" /></dd>
    </div>
  </dl>
  <p v-else-if="question.explanation"><MathText :text="question.explanation" :infer="infer" /></p>
  <details v-if="question.originalExplanation" class="original-explanation">
    <summary>查看原有解析</summary>
    <MathText :text="question.originalExplanation" :infer="infer" />
  </details>
</template>

<style scoped>
.choice-reasons { display: grid; gap: 8px; margin: 10px 0 0; }
.choice-reasons > div { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: baseline; gap: 12px; }
.choice-reasons dt { padding: 2px 7px; border-radius: 6px; background: var(--soft); font-size: 12px; font-weight: 600; }
.choice-reasons .selected dt { color: var(--mint); background: var(--mint-wash); }
.choice-reasons dd { margin: 0; overflow-wrap: anywhere; line-height: 1.65; }
.original-explanation { margin-top: 10px; font-size: 13px; color: var(--muted); }
.original-explanation summary { cursor: pointer; }
</style>
