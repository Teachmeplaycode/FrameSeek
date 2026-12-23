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
          <pre v-else-if="question.type === 'code'" class="code-answer ink pixel">{{ answer }}</pre>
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
/* Pulled up from the bottom edge, so the question stays in sight above it. */
.quiz-reference { inset: auto 0 0; width: min(100%, 40rem); max-height: none; margin: 0 auto; padding: 0; border-radius: var(--radius-sheet) var(--radius-sheet) 0 0; }
section { display: grid; grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr); max-height: 86dvh; }
header { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 18px 18px 10px 28px; }
header strong { font-size: 17px; font-weight: 600; }
header .icon-btn { width: 44px; height: 44px; margin: 0; }
.quiz-reference__body { padding: 6px 28px 24px; overflow: auto; overflow-wrap: anywhere; overscroll-behavior: contain; font-size: 16px; line-height: 1.8; }
h3 { margin: 0 0 4px; color: var(--faint); font: 400 13px/1.6 var(--sans); }
h3:not(:first-child) { margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--line); }
.quiz-reference__choices { display: grid; gap: 8px; }
.quiz-reference__choices > div { display: flex; align-items: flex-start; gap: 14px; line-height: 30px; }
.quiz-reference__choices strong { flex: none; width: 30px; border-radius: var(--radius-sm); background: var(--signal); color: var(--signal-on); font: 400 16.5px/30px var(--pixel-text); text-align: center; }
pre { margin: 0; overflow: auto; font-size: 13px; line-height: 1.75; }
footer { display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 12px 28px calc(16px + env(safe-area-inset-bottom)); border-top: 1px solid var(--line); }
footer button { min-height: 44px; touch-action: manipulation; }
</style>
