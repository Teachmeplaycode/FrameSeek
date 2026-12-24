<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { X } from 'lucide-vue-next'
import { useReviewStore } from '../stores/review'
import { submittedAnswer } from '../services/editor/answerBlocks'
import { hasShortDrawing } from '../services/quiz/answerLayout'
import { answerTooLong, REVIEW_LIMIT } from '../services/quiz/answerLimits'
import { isMathQuestionType } from '../services/questions/mathResponse'
import { isVisualOnlyQuestion } from '../services/questions/visualQuestion'
import MathAnswerView from './MathAnswerView.vue'
import PracticeAnswerView from './workbench/PracticeAnswerView.vue'
import MathText from './MathText.vue'

const emit = defineEmits<{ close: []; edit: [index: number] }>()
const store = useReviewStore()
const dialog = ref<HTMLDialogElement>()
onMounted(() => dialog.value?.showModal())

function promptExcerpt(stem: string) {
  const text = stem.split('\n').find((line) => line.trim() && !/^\s*(?:\||```|~~~)/.test(line)) ?? ''
  return text.length > 100 ? text.slice(0, 100) + '…' : text
}

function edit(index: number) {
  dialog.value?.close()
  emit('edit', index)
}
</script>

<template>
  <dialog ref="dialog" class="submission-preview" aria-label="交卷预览"
    @keydown.stop @close="emit('close')" @click.self="dialog?.close()">
    <section>
      <header>
        <strong>交卷预览</strong>
        <button type="button" aria-label="关闭交卷预览" class="icon-btn" @click="dialog?.close()"><X :size="16" /></button>
      </header>
      <p class="muted small">仅提交以下正式答案。草稿、程序自定义输入和答疑记录不会参与评分。</p>
      <div class="submission-preview__list">
        <article v-for="(question, index) in store.quizQuestions" :key="question.id">
          <header>
            <strong>第 {{ index + 1 }} 题</strong>
            <button type="button" class="btn-ghost btn-sm" @click="edit(index)">返回修改</button>
          </header>
          <p class="muted small">{{ promptExcerpt(question.stem) }}</p>
          <PracticeAnswerView v-if="question.workbench" :sheet="question.workbench" :value="store.answers[question.id]" />
          <MathAnswerView v-else-if="isMathQuestionType(question.type) || isVisualOnlyQuestion(question) || hasShortDrawing(question, store.answers[question.id])"
            :type="isMathQuestionType(question.type) ? question.type : undefined" :value="submittedAnswer(question.type, store.answers[question.id] ?? '')" />
          <pre v-else-if="question.type === 'code'" class="code-answer ink pixel">{{ store.answers[question.id] || '未作答' }}</pre>
          <p v-else-if="Array.isArray(store.answers[question.id])">{{ (store.answers[question.id] as string[]).map((item) => item || '未填写').join(' ｜ ') || '未作答' }}</p>
          <MathText v-else :text="String(submittedAnswer(question.type, store.answers[question.id] ?? '')).trim() || '未作答'" :infer="false" />
          <p v-if="answerTooLong(question, store.answers[question.id])" class="error-line">
            超过 {{ REVIEW_LIMIT }} 字符送评上限，请返回修改。
          </p>
        </article>
      </div>
    </section>
  </dialog>
</template>

<style scoped>
.submission-preview { width: min(46rem, 94vw); max-height: none; padding: 0; }
section { display: grid; grid-template: auto auto minmax(0, 1fr) / minmax(0, 1fr); max-height: 88dvh; padding: 24px 30px 12px; }
section > header strong { font-size: 21px; font-weight: 600; }
header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
section > p { margin: 4px 0 16px; }
.submission-preview__list { overflow: auto; overscroll-behavior: contain; border-top: 1px solid var(--ink); }
article { padding-block: 14px 18px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; white-space: pre-wrap; }
article header strong { font-weight: 600; }
article > p { margin: 2px 0 6px; }
pre { margin: 0; overflow: auto; font-size: 13px; line-height: 1.75; }
</style>
