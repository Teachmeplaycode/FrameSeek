<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ChevronRight, X } from 'lucide-vue-next'
import type { QuizQuestion } from '../types'
import { isChoiceQuestion } from '../services/questions/visualQuestion'
import { isMathQuestionType } from '../services/questions/mathResponse'
import ExplanationText from './ExplanationText.vue'
import MathText from './MathText.vue'
import QuestionFigures from './QuestionFigures.vue'

const props = defineProps<{
  question: QuizQuestion
  number: number
  hasNext: boolean
  locked: boolean
  answer: string
  label: string
  assetUrls: Record<string, string>
}>()
const emit = defineEmits<{ close: []; next: [] }>()
const dialog = ref<HTMLDialogElement>()
onMounted(() => dialog.value?.showModal())

const math = computed(() => isMathQuestionType(props.question.type))
const options = computed(() => {
  if (!isChoiceQuestion(props.question) || !/^[A-H]+$/i.test(props.answer)) return []
  const labels = new Set(props.answer.toUpperCase())
  const matches = props.question.options.filter(option => labels.has(option.label.toUpperCase()))
  return matches.length === labels.size ? matches : []
})
</script>

<template>
  <dialog ref="dialog" class="quiz-reference" aria-label="本题答案" @keydown.stop
    @close="emit('close')" @click.self="dialog?.close()">
    <section>
      <header>
        <strong>第 {{ number }} 题 · 答案与解析</strong>
        <button class="icon-btn" type="button" autofocus aria-label="关闭答案" @click="dialog?.close()">
          <X :size="19" aria-hidden="true" />
        </button>
      </header>
      <div class="quiz-reference__body">
        <template v-if="answer">
          <h3>{{ label }}</h3>
          <div v-if="options.length" class="quiz-reference__choices">
            <div v-for="option in options" :key="option.label">
              <strong>{{ option.label }}</strong>
              <MathText :text="option.text" :infer="false" />
            </div>
          </div>
          <pre v-else-if="question.type === 'code'">{{ answer }}</pre>
          <MathText v-else :text="answer" :infer="math" :math-only="question.type === 'calculation'" />
        </template>
        <p v-else class="muted">这道题暂时没有参考答案。</p>
        <template v-if="question.explanation?.trim() || question.originalExplanation || question.explanationFigureAssetIds?.length">
          <h3>{{ question.explanationSource === 'ai' ? 'AI 解析' : '解析' }}</h3>
          <ExplanationText :question="question" :infer="math" />
          <QuestionFigures :asset-ids="question.explanationFigureAssetIds" :asset-urls="assetUrls" label="解析图" />
        </template>
      </div>
      <footer>
        <button type="button" class="btn-ghost" @click="dialog?.close()">返回作答</button>
        <button v-if="hasNext" class="btn-dark" type="button" :disabled="locked" @click="emit('next')">
          下一题 <ChevronRight :size="17" aria-hidden="true" />
        </button>
      </footer>
    </section>
  </dialog>
</template>

<style scoped>
.quiz-reference {
  inset: auto 0 0;
  margin: 0 auto;
  width: min(100%, 36rem);
  max-width: none;
  max-height: none;
  padding: 0;
  border: 0;
  border-radius: 20px 20px 0 0;
  background: var(--panel-solid);
  color: var(--ink);
  box-shadow: var(--shadow-lg);
}
.quiz-reference::backdrop { background: rgb(0 0 0 / 38%); }
section {
  display: grid;
  grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr);
  max-height: 86dvh;
}
header, footer { display: flex; align-items: center; gap: 10px; padding: 8px 16px; }
header { justify-content: space-between; padding-right: 8px; border-bottom: 1px solid var(--line); }
header button { width: 44px; height: 44px; }
.quiz-reference__body {
  padding: 16px 18px 20px;
  overflow: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  line-height: 1.65;
}
h3 { margin: 0 0 6px; font-size: .85rem; color: var(--muted); }
h3:not(:first-child) { margin-top: 18px; }
.quiz-reference__body :deep(p) { margin: 0; }
.quiz-reference__choices { display: grid; gap: 8px; }
.quiz-reference__choices > div { display: flex; align-items: baseline; gap: 10px; }
.quiz-reference__choices strong {
  flex: none;
  width: 28px;
  line-height: 28px;
  font-size: .875rem;
  text-align: center;
  background: var(--blue-wash);
  border-radius: 50%;
}
pre { overflow: auto; font-size: .875rem; }
footer { border-top: 1px solid var(--line); padding-bottom: calc(10px + env(safe-area-inset-bottom)); }
footer button { flex: 1; min-height: 44px; padding-inline: 8px; touch-action: manipulation; }
</style>
