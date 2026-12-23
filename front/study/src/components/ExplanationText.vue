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
.choice-reasons { display: grid; margin: 12px 0 0; border-top: 1px solid var(--line); }
.choice-reasons > div { display: grid; grid-template-columns: 26px minmax(0, 1fr); align-items: baseline; padding: 9px 0; border-bottom: 1px solid var(--line); }
.choice-reasons dt { color: var(--faint); font-weight: 600; }
.choice-reasons .selected dt { color: var(--ink); }
.choice-reasons dd { margin: 0; line-height: 1.7; overflow-wrap: anywhere; }
.original-explanation { margin-top: 12px; color: var(--muted); font-size: 14px; }
</style>
