<script setup lang="ts">
import { ArrowLeft, ArrowRight, CheckCircle2, ListFilter, Maximize2, MessageCircleQuestion, Minimize2, Sparkles, XCircle } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import QuestionNavigator from '../components/QuestionNavigator.vue'
import CodeStatementRepair from '../components/CodeStatementRepair.vue'
import { isCodeReferenceOnly } from '../services/questions/codeStatement'
import { hasLongStatement } from '../services/quiz/answerLayout'
import QuizCard from '../components/QuizCard.vue'
import SubmissionPreview from '../components/SubmissionPreview.vue'
import { answerTooLong } from '../services/quiz/answerLimits'
import ProgrammingWorkbench from '../components/ProgrammingWorkbench.vue'
import QuestionStrip from '../components/QuestionStrip.vue'
import QuestionNumbers from '../components/QuestionNumbers.vue'
import MathText from '../components/MathText.vue'
import QuestionFigures from '../components/QuestionFigures.vue'
import QuestionTutor from '../components/QuestionTutor.vue'
import type { TutorMessage } from '../services/assist/questionTutor'
import { useReviewStore } from '../stores/review'
import { isChoiceQuestion, isVisualOnlyQuestion } from '../services/questions/visualQuestion'
import { orderedChoice } from '../services/questions/orderedChoice'
import { isMathQuestionType } from '../services/questions/mathResponse'
import { usesRuleBasedScore } from '../services/grading/grader'
import { canRequestLanguageReview } from '../services/judge/languageReview'
import { canGenerateQuestionExplanation, explanationVersion } from '../services/importers/questionExplanation'
import { hasQuestionAnswer } from '../stores/reviewHelpers'
import type { QuizGradingMode } from '../services/db/uiPrefs'

const store = useReviewStore()
const currentQuestion = computed(() => store.quizQuestions[store.activeQuestionIndex])
const liveCurrentQuestion = computed(() => {
  const q = currentQuestion.value
  if (!q) return undefined
  const live = store.currentSet?.questions.find((item) => item.id === q.id)
  if (!live || explanationVersion(live) !== explanationVersion(q)) return q
  const nextFigures = q.figureAssetIds?.length ? q.figureAssetIds : live.figureAssetIds
  const nextExpFigures = q.explanationFigureAssetIds?.length ? q.explanationFigureAssetIds : live.explanationFigureAssetIds
  if ((!q.explanation?.trim() && live.explanation?.trim()) || nextFigures !== q.figureAssetIds || nextExpFigures !== q.explanationFigureAssetIds) {
    return {
      ...q,
      explanation: q.explanation?.trim() ? q.explanation : live.explanation,
      explanationSource: q.explanation?.trim() ? q.explanationSource : live.explanationSource,
      figureAssetIds: nextFigures,
      explanationFigureAssetIds: nextExpFigures,
    }
  }
  return q
})
const showWorkbench = computed(() => currentQuestion.value?.type === 'code' && !isVisualOnlyQuestion(currentQuestion.value))
const needsStatement = computed(() => Boolean(currentQuestion.value && isCodeReferenceOnly(currentQuestion.value)))
const expanded = defineModel<boolean>('expanded', { default: false })
const columnRatio = ref(44)
const browsing = ref(false)
const scratchOpen = ref(false)
watch(() => currentQuestion.value?.id, () => {
  const question = currentQuestion.value
  scratchOpen.value = false
  expanded.value = Boolean(question && (showWorkbench.value || hasLongStatement(question)))
}, { immediate: true })
const currentSource = computed(() => {
  const value = currentQuestion.value ? store.answers[currentQuestion.value.id] : ''
  return typeof value === 'string' ? value : ''
})
const confirmSubmit = ref(false)
const preview = ref(false)
const runningCode = ref(false)
const editingAnswerImage = ref(false)
const tutorOpen = ref(false)
const stage = ref<HTMLElement>()
watch(() => currentQuestion.value?.id, () => {
  if (stage.value) stage.value.scrollTop = 0
}, { flush: 'post' })
const tutorHistoryByQuestion = ref<Record<string, TutorMessage[]>>({})
const currentTutorMessages = computed(() => (currentQuestion.value ? tutorHistoryByQuestion.value[currentQuestion.value.id] ?? [] : []))

function setTutorMessages(messages: TutorMessage[]) {
  if (!currentQuestion.value) return
  tutorHistoryByQuestion.value = { ...tutorHistoryByQuestion.value, [currentQuestion.value.id]: messages }
}

watch(() => store.quizQuestions, () => {
  tutorOpen.value = false
  tutorHistoryByQuestion.value = {}
})
const total = computed(() => store.quizQuestions.length)
const unanswered = computed(() => total.value - store.answeredCount)
const locked = computed(() => runningCode.value || editingAnswerImage.value || store.submitting)
const gradingMode = computed(() => store.uiPrefs.gradingMode)
const instantMode = computed(() => gradingMode.value === 'instant')
const currentInstantResult = computed(() => currentQuestion.value ? store.instantChecks[currentQuestion.value.id] : undefined)
const currentChecking = computed(() => Boolean(currentQuestion.value && store.checkingQuestions[currentQuestion.value.id]))
const currentAnswered = computed(() => Boolean(currentQuestion.value && hasQuestionAnswer(currentQuestion.value, store.answers[currentQuestion.value.id])))
const currentMath = computed(() => Boolean(currentQuestion.value && isMathQuestionType(currentQuestion.value.type)))
const currentExpectedAnswer = computed(() => {
  const res = currentInstantResult.value
  if (!res) return ''
  return res.expectedAnswer.trim() || res.languageReview?.referenceAnswer.trim() || ''
})
const currentExplanation = computed(() => liveCurrentQuestion.value?.explanation?.trim() || '')
const currentExplanationSource = computed(() => liveCurrentQuestion.value?.explanationSource)
const currentExplanationFigures = computed(() => liveCurrentQuestion.value?.explanationFigureAssetIds)
const currentIsRuleScored = computed(() => Boolean(currentInstantResult.value && usesRuleBasedScore(currentInstantResult.value)))
const canGenerateCurrentExplanation = computed(() => Boolean(
  currentInstantResult.value
  && !currentChecking.value
  && currentIsRuleScored.value
  && !currentExplanation.value
  && liveCurrentQuestion.value
  && canGenerateQuestionExplanation(liveCurrentQuestion.value, store.currentSet?.origin),
))
const canRequestInstantAi = computed(() => Boolean(
  currentInstantResult.value
  && !currentChecking.value
  && !currentIsRuleScored.value
  && canRequestLanguageReview(currentInstantResult.value),
))
const prefetchedCount = computed(() => Object.keys(store.prefetchedReviews).length)
// "auto" keeps numbers while they still fit comfortably, and switches to the strip for long rounds.
const numberNav = computed(() => store.uiPrefs.quizNav === 'numbers' || (store.uiPrefs.quizNav === 'auto' && total.value <= 40))

function setGradingMode(mode: QuizGradingMode) {
  store.setUiPrefs({ gradingMode: mode })
  if (mode === 'submit' && currentQuestion.value && currentAnswered.value) {
    void store.prefetchQuestionReview(currentQuestion.value.id)
  }
}

function submit() {
  if (locked.value) return
  if (unanswered.value > 0 && !confirmSubmit.value) {
    confirmSubmit.value = true
    return
  }
  confirmSubmit.value = false
  void store.submitQuiz()
}

function jump(index: number) {
  scratchOpen.value = false
  store.jumpToQuestion(index)
}

function isDone(index: number): boolean {
  const question = store.quizQuestions[index]
  if (!question) return false
  return hasQuestionAnswer(question, store.answers[question.id])
}

let advanceTimer: ReturnType<typeof setTimeout> | undefined
let prefetchTimer: ReturnType<typeof setTimeout> | undefined

watch(scratchOpen, open => {
  if (open) clearTimeout(advanceTimer)
})

/** Single-answer questions move on by themselves after a short beat (or grade immediately in instant mode). */
function onAnswer(questionId: string, value: string | string[]) {
  store.setAnswer(questionId, value)
  clearTimeout(advanceTimer)
  clearTimeout(prefetchTimer)
  const question = currentQuestion.value
  if (!question || question.id !== questionId || isVisualOnlyQuestion(question)) return
  const single = question.type === 'true_false' ||
    (isChoiceQuestion(question) && !orderedChoice(question) && !/^[A-H]{2,}$/.test(question.answer))

  if (instantMode.value) {
    if (single) {
      void store.checkQuestionNow(questionId)
    }
    return
  }

  // Submit mode: silently pre-grade answered subjective/incomplete-key questions in background.
  if (hasQuestionAnswer(question, value)) {
    const delay = single ? 200 : 1400
    prefetchTimer = setTimeout(() => {
      if (!store.submitting && store.uiPrefs.gradingMode === 'submit') {
        void store.prefetchQuestionReview(questionId)
      }
    }, delay)
  }

  if (!store.uiPrefs.autoAdvance || !single || store.activeQuestionIndex >= total.value - 1) return
  const index = store.activeQuestionIndex
  advanceTimer = setTimeout(() => {
    if (store.activeQuestionIndex === index && !locked.value) store.nextQuestion()
  }, 320)
}

function instantStatusText(): string {
  if (currentChecking.value) return currentIsRuleScored.value ? '生成解析中…' : 'AI 判题中…'
  const status = currentInstantResult.value?.status
  if (status === 'correct') return '回答正确'
  if (status === 'partial') return '部分正确'
  if (status === 'wrong') return '回答有误'
  return '待核对'
}

function onKey(event: KeyboardEvent) {
  if (browsing.value || preview.value || event.defaultPrevented || event.isComposing || locked.value || event.metaKey || event.ctrlKey || event.altKey) return
  if (event.composedPath().some((target) => target instanceof Element && target.matches(
    'input, textarea, select, [role="combobox"], [contenteditable], .programming-workbench, .math-entry, math-field, dialog, .question-tutor',
  ))) return
  if (event.key === 'Escape' && expanded.value && !tutorOpen.value) {
    event.preventDefault()
    expanded.value = false
  }
  if (event.key === 'ArrowRight') store.nextQuestion()
  if (event.key === 'ArrowLeft') store.previousQuestion()
}

onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => {
  expanded.value = false
  window.removeEventListener('keydown', onKey)
  clearTimeout(advanceTimer)
  clearTimeout(prefetchTimer)
})
</script>

<template>
  <section class="quiz-page" :class="{ 'quiz-page--code': showWorkbench && !needsStatement, 'quiz-page--expanded': expanded }">
    <div class="quiz-controls">
      <header class="quiz-bar">
        <button type="button" class="btn-outline btn-sm browse-btn" aria-label="题目列表"
          title="搜索题目或筛选未答题" :disabled="!total || locked" @click="browsing = true">
          <ListFilter :size="17" /><span>选题</span>
        </button>
        <div class="quiz-bar__status">
          <strong class="num">{{ store.activeQuestionIndex + 1 }}<span> / {{ total }}</span></strong>
          <span class="muted small">已答 {{ store.answeredCount }}</span>
          <span
            v-if="!instantMode && (store.prefetchingCount > 0 || prefetchedCount > 0)"
            class="quiz-bar__prefetch muted small"
            role="status"
          >
            {{ store.prefetchingCount > 0 ? '后台预判中…' : `已预判 ${prefetchedCount} 题` }}
          </span>
        </div>
        <button type="button" class="icon-btn focus-toggle" :aria-label="expanded ? '退出专注' : '专注作答'"
          :title="expanded ? '退出专注' : '专注作答'" :aria-pressed="expanded" @click="expanded = !expanded">
          <Minimize2 v-if="expanded" :size="16" /><Maximize2 v-else :size="16" />
        </button>
        <QuestionNumbers v-if="numberNav" :count="total" :active="store.activeQuestionIndex" :done="isDone" :disabled="locked" @jump="jump" />
        <QuestionStrip v-else :count="total" :active="store.activeQuestionIndex" :done="isDone" :disabled="locked" @jump="jump" />
        <div class="quiz-bar__actions">
          <div class="quiz-mode-switch" role="radiogroup" aria-label="判题方式">
            <button
              type="button"
              role="radio"
              :aria-checked="instantMode"
              :class="{ active: instantMode }"
              :disabled="locked"
              title="答完一题立刻判分并查看解析"
              @click="setGradingMode('instant')"
            >逐题判</button>
            <button
              type="button"
              role="radio"
              :aria-checked="!instantMode"
              :class="{ active: !instantMode }"
              :disabled="locked"
              title="全部做完后统一交卷，作答时后台静默预判"
              @click="setGradingMode('submit')"
            >交卷判</button>
          </div>
          <button
            v-if="currentQuestion && !needsStatement"
            type="button"
            class="btn-outline btn-sm tutor-toggle-btn"
            :class="{ active: tutorOpen }"
            :aria-pressed="tutorOpen"
            title="打开或收起 AI 答疑"
            @mousedown.prevent
            @click="tutorOpen = !tutorOpen"
          >
            <MessageCircleQuestion :size="15" />
            {{ tutorOpen ? '收起答疑' : 'AI 答疑' }}
            <span v-if="currentTutorMessages.length" class="tutor-count">{{ currentTutorMessages.length }}</span>
          </button>
          <button class="btn-dark" type="button" :disabled="!total || locked" @click="submit">
            {{ store.answerReviewProgress ? `AI 判题 ${store.answerReviewProgress.completed}/${store.answerReviewProgress.total}` : store.submitting ? '判分中…' : confirmSubmit ? '确认交卷' : '交卷' }}
          </button>
        </div>
      </header>

      <div v-if="confirmSubmit" class="banner" role="alert">
        还有 {{ unanswered }} 题没答，交卷后这些题按未作答计分。
        <button type="button" class="btn-ghost" @click="confirmSubmit = false">继续作答</button>
        <button type="button" class="btn-dark btn-sm" @click="submit">仍然交卷</button>
      </div>
      <p v-if="store.error" class="banner banner--error" role="alert">{{ store.error }}</p>
      <p v-if="store.draftSaveError" class="banner banner--error">{{ store.draftSaveError }}</p>
    </div>

    <div ref="stage" class="quiz-stage" :class="{ 'quiz-stage--tutor-open': Boolean(currentQuestion && tutorOpen) }">
      <div class="quiz-stage__main">
        <CodeStatementRepair v-if="currentQuestion && needsStatement" :key="currentQuestion.id" :question="currentQuestion" />
        <ProgrammingWorkbench
          v-else-if="currentQuestion && showWorkbench"
          v-model:ratio="columnRatio"
          :key="currentQuestion.id"
          :question="currentQuestion"
          :index="store.activeQuestionIndex"
          :total="total"
          :model-value="currentSource"
          :language="store.codeLanguageFor(currentQuestion)"
          :submission="store.codeSubmissions[currentQuestion.id]"
          :locked="store.submitting"
          @update:model-value="store.setAnswer(currentQuestion.id, $event)"
          @language="store.setCodeLanguage(currentQuestion.id, $event)"
          @submit="store.recordCodeSubmission"
          @busy="runningCode = $event"
        />
        <template v-else-if="currentQuestion">
          <QuizCard
            v-model:scratch-open="scratchOpen"
            :locked="locked"
            v-model:ratio="columnRatio"
            :key="currentQuestion.id"
            :question="currentQuestion"
            :index="store.activeQuestionIndex"
            :total="total"
            :value="store.answers[currentQuestion.id]"
            :asset-url="currentQuestion.visual ? store.assetUrls[currentQuestion.visual.assetId] : undefined"
            :figure-urls="store.assetUrls"
            @answer="onAnswer"
            @busy="editingAnswerImage = $event"
          >
            <div v-if="instantMode && !currentInstantResult && currentAnswered" class="instant-check-bar">
              <button
                type="button"
                class="btn-dark"
                :disabled="locked || currentChecking || answerTooLong(currentQuestion, store.answers[currentQuestion.id])"
                @click="store.checkQuestionNow(currentQuestion.id)"
              >
                {{ currentChecking ? 'AI 判题中…' : '判这一题' }}
              </button>
            </div>

            <section
              v-if="instantMode && currentInstantResult"
              class="instant-feedback card"
              :class="`instant-feedback--${currentInstantResult.status}`"
              aria-live="polite"
            >
              <header class="instant-feedback__head">
                <span class="instant-feedback__badge">
                  <CheckCircle2 v-if="currentInstantResult.status === 'correct'" :size="16" />
                  <XCircle v-else-if="currentInstantResult.status === 'wrong'" :size="16" />
                  <Sparkles v-else :size="16" />
                  {{ instantStatusText() }}
                </span>
                <span v-if="!currentChecking" class="instant-feedback__score">
                  {{ Math.round(currentInstantResult.score * 100) }} 分
                </span>
                <div class="instant-feedback__actions">
                  <button
                    type="button"
                    class="btn-outline btn-sm tutor-toggle-btn"
                    :class="{ active: tutorOpen }"
                    @click="tutorOpen = !tutorOpen"
                  >
                    <MessageCircleQuestion :size="14" />
                    {{ tutorOpen ? '收起答疑' : '问 AI 答疑' }}
                    <span v-if="currentTutorMessages.length" class="tutor-count">{{ currentTutorMessages.length }}</span>
                  </button>
                  <button
                    v-if="canGenerateCurrentExplanation"
                    type="button"
                    class="btn-ghost btn-sm"
                    :disabled="locked || currentChecking"
                    @click="store.checkQuestionNow(currentQuestion.id, { includeAiFeedback: true })"
                  >
                    <Sparkles :size="14" /> 生成解析
                  </button>
                  <button
                    v-else-if="canRequestInstantAi"
                    type="button"
                    class="btn-ghost btn-sm"
                    :disabled="locked || currentChecking"
                    @click="store.checkQuestionNow(currentQuestion.id, { includeAiFeedback: true })"
                  >
                    <Sparkles :size="14" /> AI 点评
                  </button>
                  <button
                    v-if="store.activeQuestionIndex < total - 1"
                    type="button"
                    class="btn-outline btn-sm"
                    :disabled="locked"
                    @click="store.nextQuestion"
                  >
                    下一题 <ArrowRight :size="14" />
                  </button>
                </div>
              </header>

              <div v-if="currentExpectedAnswer" class="instant-feedback__block">
                <strong>标准答案</strong>
                <p><MathText :text="currentExpectedAnswer" :infer="currentMath" :math-only="currentQuestion.type === 'calculation'" /></p>
              </div>

              <div v-if="currentExplanation || currentExplanationFigures?.length" class="instant-feedback__block">
                <strong>{{ currentExplanationSource === 'ai' ? 'AI 解析' : '解析' }}</strong>
                <p v-if="currentExplanation"><MathText :text="currentExplanation" :infer="currentMath" /></p>
                <QuestionFigures :asset-ids="currentExplanationFigures" :asset-urls="store.assetUrls" label="解析图" />
              </div>

              <div v-if="currentInstantResult.languageReview && !currentIsRuleScored" class="instant-feedback__block">
                <strong>AI 点评</strong>
                <p><MathText :text="currentInstantResult.languageReview.summary" :infer="currentMath" /></p>
                <ol v-if="currentInstantResult.languageReview.issues.length" class="instant-feedback__issues">
                  <li v-for="(issue, idx) in currentInstantResult.languageReview.issues" :key="idx">
                    <span v-if="issue.suggestion"><strong>建议：</strong><MathText :text="issue.suggestion" :infer="currentMath" /></span>
                    <span v-if="issue.reason" class="muted">（{{ issue.reason }}）</span>
                  </li>
                </ol>
              </div>

              <p v-else-if="currentInstantResult.detail && (currentInstantResult.detail.startsWith('AI 判题未完成') || currentInstantResult.detail.startsWith('解析生成未完成'))" class="muted small">
                {{ currentInstantResult.detail }}
              </p>
            </section>
          </QuizCard>
        </template>
        <div v-else class="empty-panel card">
          <p>这一轮没有可作答的题目。</p>
          <button class="btn-dark" type="button" @click="store.goTo(2)">调整练习设置</button>
        </div>
      </div>
    </div>

    <QuestionNavigator v-if="browsing" :questions="store.quizQuestions" :active="store.activeQuestionIndex"
      :done="isDone" :disabled="locked" @jump="jump" @close="browsing = false" />
    <QuestionTutor
      v-if="currentQuestion && !needsStatement"
      variant="sidebar"
      :question="liveCurrentQuestion ?? currentQuestion"
      :asset-urls="store.assetUrls"
      :user-answer="store.answers[currentQuestion.id]"
      :expected-answer="currentExpectedAnswer || liveCurrentQuestion?.answer"
      :explanation="currentExplanation"
      :status="currentInstantResult?.status"
      :reveal-answer="Boolean(!showWorkbench && instantMode && currentInstantResult)"
      :open="tutorOpen"
      :messages="currentTutorMessages"
      @update:open="tutorOpen = $event"
      @update:messages="setTutorMessages"
    />

    <SubmissionPreview v-if="preview" @close="preview = false" @edit="jump" />
    <footer class="quiz-nav">
      <button class="btn-outline" type="button" :disabled="locked || store.activeQuestionIndex === 0" @click="store.previousQuestion">
        <ArrowLeft :size="16" /> 上一题
      </button>
      <div class="quiz-nav__center">
        <button type="button" class="btn-ghost btn-sm" :disabled="locked || !total" @click="preview = true">交卷预览</button>
        <span class="shortcut-hint"><kbd>←</kbd><kbd>→</kbd> 切换题目</span>
      </div>
      <button class="btn-outline" type="button" :disabled="locked || store.activeQuestionIndex >= total - 1" @click="store.nextQuestion">
        下一题 <ArrowRight :size="16" />
      </button>
    </footer>
  </section>
</template>

<style scoped>
.quiz-bar__actions {
  display: inline-flex;
  max-width: 100%;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.55rem;
  flex-shrink: 0;
}

.quiz-bar__prefetch {
  padding: 2px 9px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--soft);
  color: var(--muted);
  white-space: nowrap;
}

.quiz-mode-switch {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--soft);
}

.quiz-mode-switch button {
  min-height: 28px;
  padding: 0 11px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
}

.quiz-mode-switch button:hover:not(.active):not(:disabled) {
  color: var(--ink);
  background: var(--study-hover, var(--blue-wash));
}

.quiz-mode-switch button.active {
  background: var(--study-accent, var(--ink));
  color: var(--study-accent-ink, var(--panel-solid));
  box-shadow: inset 0 0 0 1px var(--study-control-edge, transparent);
}

.quiz-page {
  height: calc(100dvh - var(--header-height));
  min-height: 0;
  display: grid;
  grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr) auto;
}

.quiz-controls {
  grid-column: 1 / -1;
  min-width: 0;
  max-height: 40dvh;
  overflow: auto;
}

.quiz-controls .quiz-bar, .quiz-page .quiz-nav { position: static; }
.quiz-nav__center { display: flex; align-items: center; gap: 1rem; }
.quiz-page .quiz-nav { container-type: inline-size; }
@container (max-width: 35rem) {
  .quiz-nav__center .shortcut-hint { display: none; }
  .quiz-nav > .btn-outline { padding-inline: .65rem; }
}
@container (max-width: 20rem) {
  .quiz-nav > .btn-outline { padding-inline: .45rem; }
  .quiz-nav > .btn-outline svg { display: none; }
  .quiz-nav__center .btn-ghost { padding-inline: 2px; white-space: nowrap; }
}
.quiz-page .quiz-nav { grid-area: 3 / 1; padding-bottom: max(12px, env(safe-area-inset-bottom)); }
.quiz-stage {
  grid-area: 2 / 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
}
.quiz-page--expanded {
  height: 100dvh;
  --gutter: clamp(12px, 1.4vw, 24px);
}
.quiz-page--expanded .quiz-bar { padding-block: 8px; }
.quiz-page--expanded .quiz-nav { padding-block: 8px max(8px, env(safe-area-inset-bottom)); }
.quiz-page--expanded .quiz-stage, .quiz-page--code .quiz-stage, .quiz-stage:has(.answer-layout--side) {
  padding: clamp(8px, 1vw, 16px);
}
.quiz-stage__main { min-width: 0; height: 100%; container: quiz-stage / inline-size; }
.quiz-stage__main:has(.quiz-card--pinned) { container-type: size; }
.quiz-stage__main > .code-repair {
  width: min(48rem, 100%);
  margin: auto;
  background: var(--panel-solid);
  border: 1px solid var(--line);
  border-radius: var(--radius);
}
.quiz-bar { gap: 12px; }
.quiz-bar .question-numbers { mask-image: none; padding-inline: 4px; }
.browse-btn, .focus-toggle { flex: none; }
.browse-btn { white-space: nowrap; }
.focus-toggle { order: 2; }
@media (max-width: 900px) {
  .quiz-bar { gap: 8px; }
  .browse-btn span { display: none; }
  .browse-btn { padding: 0; width: 36px; }
  .quiz-bar__prefetch { display: none; }
}
@media (max-width: 760px) {
  .focus-toggle { order: 0; margin-left: auto; }
  .quiz-bar__status { display: flex; align-items: center; gap: 8px; }
  .quiz-page .quiz-bar { padding-block: 6px; }
}
@media (max-width: 550px) {
  .quiz-bar__actions { width: 100%; justify-content: space-between; }
  .quiz-bar > :is(.question-numbers,.question-strip) { display: none; }
}
.quiz-stage__main > .quiz-card {
  width: min(820px, 100%);
  margin-inline: auto;
}
@container (width > 48rem) {
  .quiz-stage__main > .quiz-card:has(.answer-layout--side) {
    width: 100%;
    height: 100%;
    padding: 0;
    overflow: hidden;
    border-radius: var(--radius);
    box-shadow: var(--shadow);
  }
}

@media (max-height: 520px) {
  .quiz-controls .quiz-bar, .quiz-page .quiz-nav, .quiz-page .quiz-stage { padding-block: 6px; }
}
@media (max-width: 460px) {
  .quiz-bar__actions { width: 100%; gap: 5px; justify-content: space-between; }
  .quiz-bar__actions button { padding-inline: 8px; }
  .quiz-bar__status { display: flex; align-items: center; gap: 8px; }
  .quiz-mode-switch button { padding-inline: 6px; }
  .quiz-nav .shortcut-hint { display: none; }
}

.instant-check-bar {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 0.5rem;
  max-width: 820px;
  width: 100%;
  margin: 0.75rem auto 0;
}

.tutor-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  white-space: nowrap;
}

.tutor-toggle-btn.active {
  background: var(--study-accent, var(--ink));
  color: var(--study-accent-ink, var(--panel-solid));
  border-color: var(--study-accent, var(--ink));
}

.tutor-count {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--soft);
  color: var(--ink);
  font-size: 11px;
  line-height: 18px;
  text-align: center;
}

.tutor-toggle-btn.active .tutor-count {
  background: rgb(255 255 255 / 20%);
  color: inherit;
}

.instant-feedback {
  max-width: 820px;
  width: 100%;
  margin: 0.85rem auto 0;
  padding: 1rem 1.25rem;
  border: 1px solid var(--line);
  border-left: 4px solid var(--line-strong);
  background: var(--panel);
  color: var(--ink);
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
}

.instant-feedback--correct {
  border-left-color: var(--mint, #2f855a);
}

.instant-feedback--partial {
  border-left-color: var(--amber, #b7791f);
}

.instant-feedback--wrong {
  border-left-color: var(--alert, #c53030);
}

.instant-feedback__head {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  flex-wrap: wrap;
}

.instant-feedback__badge {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  font-weight: 600;
}

.instant-feedback__score {
  font-size: 0.9rem;
  color: var(--muted);
}

.instant-feedback__actions {
  margin-left: auto;
  flex-wrap: wrap;
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
}

.instant-feedback__block {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.instant-feedback__block p {
  margin: 0;
}

.instant-feedback__issues {
  margin: 0.25rem 0 0;
  padding-left: 1.2rem;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}
</style>
