<script setup lang="ts">
import {
  CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, FileSearch, LayoutGrid,
  Maximize2, MessageCircleQuestion, Minimize2, Sparkles, XCircle,
} from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PracticeControls from '../components/PracticeControls.vue'
import QuestionNavigator from '../components/QuestionNavigator.vue'
import CodeStatementRepair from '../components/CodeStatementRepair.vue'
import { isCodeReferenceOnly } from '../services/questions/codeStatement'
import { hasLongStatement } from '../services/quiz/answerLayout'
import QuizCard from '../components/QuizCard.vue'
import QuizAnswerSheet from '../components/QuizAnswerSheet.vue'
import SubmissionPreview from '../components/SubmissionPreview.vue'
import { answerTooLong } from '../services/quiz/answerLimits'
import ProgrammingWorkbench from '../components/ProgrammingWorkbench.vue'
import QuizGradingSwitch from '../components/QuizGradingSwitch.vue'
import ExplanationText from '../components/ExplanationText.vue'
import { explanationComplete } from '../services/questions/choiceReasons'
import MathText from '../components/MathText.vue'
import QuestionFigures from '../components/QuestionFigures.vue'
import QuestionTutor from '../components/QuestionTutor.vue'
import type { TutorMessage } from '../services/assist/questionTutor'
import { useReviewStore } from '../stores/review'
import { isChoiceQuestion, isVisualOnlyQuestion } from '../services/questions/visualQuestion'
import { isMultipleChoice, orderedChoice } from '../services/questions/orderedChoice'
import { isMathQuestionType } from '../services/questions/mathResponse'
import { publicStudySignedIn } from '../services/studyIdentity'
import { gradeQuestion, usesRuleBasedScore } from '../services/grading/grader'
import { normalizeAnswer } from '../services/grading/normalize'
import { canRequestLanguageReview, needsLanguageReview } from '../services/judge/languageReview'
import { canGenerateQuestionExplanation, explanationVersion } from '../services/importers/questionExplanation'
import { hasInput } from '../services/quiz/rounds'
import { hasQuestionAnswer } from '../stores/reviewHelpers'
import { resolveQuizNav, type QuizGradingMode } from '../services/db/uiPrefs'

const store = useReviewStore()
const currentQuestion = computed(() => store.quizQuestions[store.activeQuestionIndex])
const liveCurrentQuestion = computed(() => {
  const q = currentQuestion.value
  if (!q) return undefined
  const live = store.currentSet?.questions.find((item) => item.id === q.id)
  if (!live || explanationVersion(live) !== explanationVersion(q)) return q
  const nextFigures = q.figureAssetIds?.length ? q.figureAssetIds : live.figureAssetIds
  const nextExpFigures = q.explanationFigureAssetIds?.length ? q.explanationFigureAssetIds : live.explanationFigureAssetIds
  const updated = !explanationComplete(q) && explanationComplete(live)
  if (updated || nextFigures !== q.figureAssetIds || nextExpFigures !== q.explanationFigureAssetIds) {
    return {
      ...q,
      explanation: updated ? live.explanation : q.explanation,
      explanationSource: updated ? live.explanationSource : q.explanationSource,
      originalExplanation: updated ? live.originalExplanation : q.originalExplanation,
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
const answerOpen = ref(false)

const mobileQuiz = () => window.matchMedia?.('(max-width: 768px), (pointer: coarse)').matches
const autoExpand = computed(() => Boolean(currentQuestion.value && (showWorkbench.value || hasLongStatement(currentQuestion.value))))
let manualFocus = false
function setFocus(value: boolean) {
  if (mobileQuiz()) manualFocus = true
  expanded.value = value
}
// The host can also dismiss the focus dialog, e.g. with the system back button.
watch(expanded, active => {
  if (!active && autoExpand.value && mobileQuiz()) manualFocus = true
})
watch([() => store.round, () => store.quizQuestions, () => currentQuestion.value?.id], ([round], [previous]) => {
  if (round !== previous) manualFocus = false
  scratchOpen.value = false
  answerOpen.value = false
  if (!manualFocus) expanded.value = autoExpand.value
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
const currentNumber = computed(() => total.value ? store.activeQuestionIndex + 1 : 0)
const partialInputs = computed(() => store.quizQuestions.filter((_, index) => isPartial(index)).length)
const unanswered = computed(() => total.value - store.answeredCount - partialInputs.value)
const locked = computed(() => runningCode.value || editingAnswerImage.value || store.submitting || store.pausing)
const gradingMode = computed(() => store.gradingMode)
const instantMode = computed(() => gradingMode.value === 'instant')
const currentInstantResult = computed(() => currentQuestion.value ? store.instantChecks[currentQuestion.value.id] : undefined)
const feedbackHead = ref<HTMLElement>()
watch([currentInstantResult, currentQuestion], ([result, question], [previousResult, previousQuestion]) => {
  // Do not pull readers back up when a delayed AI explanation arrives.
  if (result && question === previousQuestion && result.userAnswer !== previousResult?.userAnswer
    && instantMode.value && mobileQuiz() && !scratchOpen.value && !browsing.value
    && !preview.value && !answerOpen.value && !tutorOpen.value) {
    feedbackHead.value?.scrollIntoView?.({ block: 'nearest' })
  }
}, { flush: 'post' })
const currentChecking = computed(() => Boolean(currentQuestion.value && store.checkingQuestions[currentQuestion.value.id]))
const currentAnswered = computed(() => Boolean(currentQuestion.value && hasQuestionAnswer(currentQuestion.value, store.answers[currentQuestion.value.id])))
const canCheck = computed(() => currentAnswered.value || (currentQuestion.value?.type === 'blank' && hasInput(store.answers[currentQuestion.value.id])))
const currentMath = computed(() => Boolean(currentQuestion.value && isMathQuestionType(currentQuestion.value.type)))
const currentExpectedAnswer = computed(() => {
  const res = currentInstantResult.value
  if (!res) return ''
  return res.expectedAnswer.trim() || res.languageReview?.referenceAnswer.trim() || ''
})
// Reuse the pure grader's formatting for multi-blank, ordered and cloze keys
// without submitting an answer or creating a check in the store.
const bankAnswer = computed(() => liveCurrentQuestion.value
  ? gradeQuestion(liveCurrentQuestion.value, '').expectedAnswer.trim() : '')
const answerLabel = computed(() => {
  const question = liveCurrentQuestion.value
  if (!bankAnswer.value || question?.answerSource === 'ai') return 'AI 参考答案'
  if (question && (isChoiceQuestion(question) || question.type === 'true_false')) return '标准答案'
  return '参考答案'
})
const currentExplanation = computed(() => liveCurrentQuestion.value?.explanation?.trim() || '')
const choiceErrors = computed(() => {
  const check = currentInstantResult.value
  if (!check || check.status !== 'wrong' || !isChoiceQuestion(check.question) || orderedChoice(check.question)) return
  const selected = normalizeAnswer(Array.isArray(check.userAnswer) ? check.userAnswer.join('') : check.userAnswer)
  const expected = normalizeAnswer(check.question.answer)
  const difference = (from: string, to: string) => check.question.options.map(o => o.label)
    .filter(label => from.includes(normalizeAnswer(label)) && !to.includes(normalizeAnswer(label))).join('、')
  return { extra: difference(selected, expected), missing: isMultipleChoice(check.question) ? difference(expected, selected) : '' }
})
const currentExplanationSource = computed(() => liveCurrentQuestion.value?.explanationSource)
const currentExplanationFigures = computed(() => liveCurrentQuestion.value?.explanationFigureAssetIds)
const currentIsRuleScored = computed(() => Boolean(currentInstantResult.value && usesRuleBasedScore(currentInstantResult.value)))
const canGenerateCurrentExplanation = computed(() => Boolean(
  currentInstantResult.value
  && !currentChecking.value
  && currentIsRuleScored.value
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
const tutorLabel = computed(() => tutorOpen.value ? '收起答疑' : 'AI 答疑')
const navView = ref<'numbers' | 'list'>()
const initialView = computed(() => navView.value ?? resolveQuizNav(store.uiPrefs.quizNav, total.value))
watch([() => store.quizQuestions, () => store.uiPrefs.quizNav], () => { navView.value = undefined })

function setGradingMode(mode: QuizGradingMode) {
  answerOpen.value = false
  store.round.grading = mode
  if (store.round.stage === 'initial') store.quizConfig.grading = mode
  void store.persistQuizDraft()
  if (mode === 'submit' && currentQuestion.value && currentAnswered.value) {
    void store.prefetchQuestionReview(currentQuestion.value.id)
  }
}

const pendingAi = computed(() => publicStudySignedIn() ? store.quizQuestions.filter(question => {
  const answer = store.answers[question.id]
  if (!hasQuestionAnswer(question, answer)) return false
  const checked = store.instantChecks[question.id]
  if (checked?.languageReview && JSON.stringify(checked.userAnswer) === JSON.stringify(answer)) return false
  return needsLanguageReview(gradeQuestion(question, answer, undefined, store.codeReviews[question.id]))
}).length : 0)

function submit(useAi = true) {
  if (locked.value) return
  if ((unanswered.value > 0 || partialInputs.value || pendingAi.value) && !confirmSubmit.value) {
    confirmSubmit.value = true
    return
  }
  confirmSubmit.value = false
  void store.submitQuiz(useAi)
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

function isPartial(index: number): boolean {
  const question = store.quizQuestions[index]
  return Boolean(question && !isDone(index) && hasInput(store.answers[question.id]))
}

let advanceTimer: ReturnType<typeof setTimeout> | undefined
let prefetchTimer: ReturnType<typeof setTimeout> | undefined

watch([scratchOpen, browsing, preview, answerOpen, confirmSubmit, instantMode, currentQuestion], () => {
  clearTimeout(advanceTimer)
})

/** Single-answer questions move on by themselves after a short beat (or grade immediately in instant mode). */
function onAnswer(questionId: string, value: string | string[]) {
  if (store.pausing || store.submitting) return
  store.setAnswer(questionId, value)
  clearTimeout(advanceTimer)
  clearTimeout(prefetchTimer)
  const question = currentQuestion.value
  if (!question || question.id !== questionId || isVisualOnlyQuestion(question)) return
  const single = question.type === 'true_false' ||
    (isChoiceQuestion(question) && !orderedChoice(question) && !isMultipleChoice(question))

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
      if (!store.submitting && store.gradingMode === 'submit') {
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

watch([currentQuestion, instantMode, () => store.slideIndex], () => {
  if (store.round.stage !== 'wrong' || !instantMode.value || store.slideIndex !== 3) return
  const start = store.activeQuestionIndex
  store.prepareCorrections(store.quizQuestions.slice(start, start + 3).map(q => q.id))
}, { immediate: true })

function instantStatusText(): string {
  if (currentChecking.value && !currentIsRuleScored.value) return 'AI 判题中…'
  const status = currentInstantResult.value?.status
  if (status === 'correct') return '回答正确'
  if (status === 'partial') return '部分正确'
  if (status === 'wrong') return '回答有误'
  return '待核对'
}

function cancelAdvance() {
  clearTimeout(advanceTimer)
}

function onKey(event: KeyboardEvent) {
  if (document.querySelector('dialog[open]') || browsing.value || preview.value || answerOpen.value || event.defaultPrevented || event.isComposing || locked.value || event.metaKey || event.ctrlKey || event.altKey) return
  if (event.composedPath().some((target) => target instanceof Element && target.matches(
    'input, textarea, select, [role="combobox"], [contenteditable], .programming-workbench, .math-entry, math-field, dialog, .question-tutor',
  ))) return
  if (event.key === 'Escape' && expanded.value && !tutorOpen.value) {
    event.preventDefault()
    setFocus(false)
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
        <nav aria-label="题目导航">
          <button type="button" class="quiz-tool" aria-label="上一题" title="上一题（←）" aria-keyshortcuts="ArrowLeft"
            :disabled="locked || store.activeQuestionIndex <= 0" @click="store.previousQuestion">
            <ChevronLeft aria-hidden="true" />
          </button>
          <button type="button" class="browse-btn" aria-label="题目列表" aria-haspopup="dialog"
            :aria-expanded="browsing" :aria-description="`第 ${currentNumber} 题，共 ${total} 题，已答 ${store.answeredCount} 题`"
            title="选题 · 搜索题号、题干或题型" :disabled="!total || locked" @click="browsing = true">
            <LayoutGrid :size="16" aria-hidden="true" />
            <span class="browse-label">选题</span>
            <strong>{{ currentNumber }}</strong>
            <span class="total">/ {{ total }}</span>
            <ChevronDown :size="14" aria-hidden="true" />
          </button>
          <button type="button" class="quiz-tool" aria-label="下一题" title="下一题（→）" aria-keyshortcuts="ArrowRight"
            :disabled="locked || store.activeQuestionIndex >= total - 1" @click="store.nextQuestion">
            <ChevronRight aria-hidden="true" />
          </button>
        </nav>
        <div class="quiz-bar__status muted small">
          <span>已答 {{ store.answeredCount }}<template v-if="partialInputs"> · 部分填写 {{ partialInputs }}</template></span>
          <span v-if="!instantMode && (store.prefetchingCount > 0 || prefetchedCount > 0)" role="status">
            {{ store.prefetchingCount > 0 ? '后台预判中…' : `已预判 ${prefetchedCount} 题` }}
          </span>
        </div>
        <div class="quiz-bar__actions">
          <button type="button" class="btn-ghost quiz-bar__answer" aria-haspopup="dialog"
            :disabled="locked || !currentQuestion" @click="answerOpen = true">查看答案</button>
          <QuizGradingSwitch :mode="gradingMode" :disabled="locked" @change="setGradingMode" />
          <button v-if="currentQuestion && !needsStatement" type="button" class="quiz-tool tutor-toggle-btn"
            :aria-pressed="tutorOpen" :aria-label="tutorLabel" :title="tutorLabel" @mousedown.prevent @click="tutorOpen = !tutorOpen">
            <MessageCircleQuestion aria-hidden="true" />
            <span v-if="currentTutorMessages.length" class="tutor-dot" aria-hidden="true"></span>
          </button>
          <button type="button" class="quiz-tool" :aria-label="expanded ? '退出专注' : '专注作答'"
            :title="expanded ? '退出专注（Esc）' : '专注作答'" :aria-pressed="expanded" @click="setFocus(!expanded)">
            <Minimize2 v-if="expanded" aria-hidden="true" /><Maximize2 v-else aria-hidden="true" />
          </button>
          <button type="button" class="quiz-tool" aria-label="交卷预览" title="交卷预览" aria-haspopup="dialog"
            :disabled="locked || !total" @click="preview = true">
            <FileSearch aria-hidden="true" />
          </button>
          <button class="btn-dark submit-btn" type="button" :disabled="!total || locked || confirmSubmit" @click="submit()">
            {{ store.submitting ? '判分中…' : '交卷' }}
          </button>
        </div>
      </header>
      <PracticeControls :locked="locked || confirmSubmit" @interact="cancelAdvance" />
      <div v-if="store.answerReviewProgress" class="banner" role="status">
        AI 判题 {{ store.answerReviewProgress.completed }}/{{ store.answerReviewProgress.total }}
      </div>

      <div v-if="confirmSubmit" class="banner" role="alert">
        <span v-if="unanswered">还有 {{ unanswered }} 题没答。{{ store.round.stage === 'initial' && !instantMode ? '自测中可计分的未答题计零分。' : '' }}{{ ['wrong', 'partial', 'unsure'].includes(store.round.stage) ? '跳过的题会留在本轮任务里。' : '交卷后可单独补做，未答题不进错题本。' }}</span>
        <span v-if="partialInputs">有 {{ partialInputs }} 题只填了一部分，按已填内容判分。</span>
        <span v-if="pendingAi">AI 判题会发送 {{ pendingAi }} 道题及作答（含附图）。</span>
        <button type="button" class="btn-ghost" @click="confirmSubmit = false">继续作答</button>
        <button v-if="pendingAi" type="button" class="btn-ghost" @click="submit(false)">交卷并自评</button>
        <button type="button" class="btn-dark btn-sm" @click="submit()">{{ pendingAi ? '交卷并用 AI 判题' : '仍然交卷' }}</button>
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
          :locked="store.submitting || store.pausing"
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
            <template #grading>
              <QuizGradingSwitch class="mobile-grading" :mode="gradingMode" :disabled="locked" @change="setGradingMode" />
            </template>
            <div v-if="instantMode && !currentInstantResult && canCheck" class="instant-check-bar">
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
              <header ref="feedbackHead" class="instant-feedback__head">
                <span class="instant-feedback__badge">
                  <CheckCircle2 v-if="currentInstantResult.status === 'correct'" :size="16" />
                  <XCircle v-else-if="currentInstantResult.status === 'wrong'" :size="16" />
                  <Sparkles v-else :size="16" />
                  {{ instantStatusText() }}
                </span>
                <span v-if="!currentChecking" class="instant-feedback__score">
                  {{ Math.round(currentInstantResult.score * 100) }} 分
                </span>
                <div v-if="canGenerateCurrentExplanation || canRequestInstantAi" class="instant-feedback__actions">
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
                </div>
              </header>

              <p v-if="store.firstChecks[currentQuestion.id]?.status === 'correct' && currentInstantResult.status !== 'correct'" class="muted small">
                首次作答正确，本轮保留首次成绩。
              </p>
              <p v-else-if="store.firstChecks[currentQuestion.id] && store.firstChecks[currentQuestion.id].status !== 'correct'" class="muted small">
                本轮按首次作答计分，下轮独立答对后移出待订正。
              </p>
              <p v-if="currentChecking && currentIsRuleScored" role="status" class="muted small">正在补充解析…</p>
              <div v-if="choiceErrors && currentExpectedAnswer" class="choice-feedback">
                <strong v-if="choiceErrors.extra">误选 {{ choiceErrors.extra }}</strong>
                <strong v-if="choiceErrors.missing">漏选 {{ choiceErrors.missing }}</strong>
                <strong class="expected">应选 {{ currentExpectedAnswer }}</strong>
              </div>
              <div v-else-if="currentExpectedAnswer" class="instant-feedback__block">
                <strong>{{ answerLabel }}</strong>
                <p><MathText :text="currentExpectedAnswer" :infer="currentMath" :math-only="currentQuestion.type === 'calculation'" /></p>
              </div>

              <div v-if="currentExplanation || currentExplanationFigures?.length" class="instant-feedback__block">
                <strong>{{ currentExplanationSource === 'ai' ? 'AI 解析' : '解析' }}</strong>
                <ExplanationText v-if="liveCurrentQuestion" :chosen="currentInstantResult.userAnswer" :question="liveCurrentQuestion" :infer="currentMath" />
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
              <div class="feedback-next">
                <button class="btn-ghost" type="button" :aria-pressed="tutorOpen" @click="tutorOpen = !tutorOpen">
                  <MessageCircleQuestion :size="16" />{{ tutorOpen ? '收起追问' : '追问这道题' }}
                </button>
                <button v-if="currentNumber < total" class="btn-dark" :disabled="locked" @click="store.nextQuestion()">继续下一题 <ChevronRight :size="16" /></button>
                <button v-else class="btn-dark" :disabled="locked || confirmSubmit" @click="submit()">完成本轮</button>
              </div>
            </section>
          </QuizCard>
        </template>
        <div v-else class="empty-panel card">
          <p>这一轮没有可作答的题目。</p>
          <button class="btn-dark" type="button" @click="store.goTo(2)">调整练习设置</button>
        </div>
      </div>
    </div>

    <footer v-if="total > 0" class="quiz-mobile-nav" aria-label="移动端题目导航">
      <button type="button" class="btn-ghost quiz-mobile-nav__btn" :disabled="locked || store.activeQuestionIndex <= 0" @click="store.previousQuestion">
        <ChevronLeft :size="18" aria-hidden="true" />
        <span>上一题</span>
      </button>
      <button type="button" class="quiz-mobile-nav__btn quiz-mobile-nav__answer" aria-haspopup="dialog"
        :disabled="locked || !currentQuestion" @click="answerOpen = true">
        查看答案
      </button>
      <button v-if="currentNumber < total" type="button" class="btn-dark quiz-mobile-nav__btn quiz-mobile-nav__next" :disabled="locked" @click="store.nextQuestion">
        <span>下一题</span>
        <ChevronRight :size="18" aria-hidden="true" />
      </button>
      <button v-else type="button" class="btn-dark quiz-mobile-nav__btn quiz-mobile-nav__next" :disabled="locked || confirmSubmit" @click="submit()">
        <span>{{ store.submitting ? '判分中…' : '交卷' }}</span>
      </button>
    </footer>

    <QuizAnswerSheet v-if="answerOpen && liveCurrentQuestion" :question="liveCurrentQuestion"
      :number="currentNumber" :has-next="currentNumber < total" :locked="locked"
      :answer="bankAnswer || currentExpectedAnswer" :label="answerLabel" :asset-urls="store.assetUrls"
      @close="answerOpen = false" @next="store.nextQuestion" />
    <QuestionNavigator v-if="browsing" :questions="store.quizQuestions" :active="store.activeQuestionIndex"
      :done="isDone" :partial="isPartial" :marked="store.round.marked" :disabled="locked" :view="initialView" @update:view="navView = $event"
      @jump="jump" @close="browsing = false">
      <div class="drawer-mode">
        判题方式
        <QuizGradingSwitch :mode="gradingMode" :disabled="locked" @change="setGradingMode" />
      </div>
    </QuestionNavigator>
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
  </section>
</template>

<style scoped>
.quiz-page {
  height: calc(100dvh - var(--header-height));
  min-height: 0;
  display: grid;
  grid-template: auto minmax(0, 1fr) / minmax(0, 1fr) auto;
}
.quiz-controls {
  grid-column: 1 / -1;
  min-width: 0;
  max-height: 40dvh;
  overflow: auto;
}
.quiz-bar, .quiz-bar nav, .quiz-bar__actions, .quiz-bar__status, .browse-btn {
  display: flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.quiz-bar {
  padding: 8px var(--gutter);
  background: var(--paper);
  border-bottom: 1px solid var(--line);
}
.quiz-bar__actions { margin-left: auto; }
.quiz-bar__actions .quiz-mode-switch { margin-right: 8px; }
.browse-btn, .submit-btn, .instant-check-bar button, .instant-feedback__actions button, .quiz-controls .banner button {
  height: var(--quiz-tool-size);
  font-size: 13px;
  border-radius: 8px;
}
.browse-btn {
  padding: 0 9px;
  border: 1px solid var(--line);
  background: var(--panel-solid);
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
.browse-btn:enabled:hover { border-color: var(--line-strong); background: var(--soft); }
.browse-label { font-weight: 600; margin: 0 7px 0 2px; }
.browse-btn .total, .browse-btn svg:last-child { color: var(--muted); }
.browse-btn svg:last-child { margin-left: 3px; }
.quiz-bar__status {
  gap: 14px;
  margin-left: 6px;
  padding-left: 14px;
  border-left: 1px solid var(--line-strong);
  font-variant-numeric: tabular-nums;
}
.tutor-dot {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 5px;
  height: 5px;
  background: currentColor;
  border-radius: 50%;
}
.submit-btn { margin-left: 6px; padding-inline: 16px; }
.drawer-mode, .quiz-page .mobile-grading, .quiz-bar .quiz-bar__answer { display: none; }
/* On a wide touch screen the toolbar has room and the bottom bar is hidden. */
@media (width > 768px) and (pointer: coarse) {
  .quiz-bar .quiz-bar__answer { display: inline-flex; height: var(--quiz-tool-size); font-size: 13px; padding-inline: 10px; }
  .quiz-bar__status [role=status] { display: none; }
}
@media (max-width: 840px) {
  .quiz-bar__status [role=status] { display: none; }
}
@media (max-width: 700px) {
  .quiz-bar__status, .browse-label { display: none; }
  .quiz-bar { padding: 6px 8px; }
  .quiz-bar, .quiz-bar nav, .quiz-bar__actions { gap: 2px; }
  .submit-btn { margin-left: 2px; padding-inline: 10px; }
}
@media (max-width: 540px) {
  .quiz-bar__actions .quiz-mode-switch { display: none; }
  .quiz-page .mobile-grading { display: inline-flex; flex: none; margin-inline-start: auto; height: 40px; }
  .mobile-grading :deep(button) { font-size: 13px; touch-action: manipulation; }
  .drawer-mode { display: flex; align-items: center; justify-content: space-between; font-size: .85rem; }
}
@media (max-width: 370px) {
  .quiz-bar { padding-inline: 4px; }
  .quiz-bar, .quiz-bar nav, .quiz-bar__actions { gap: 0; }
  .browse-btn { padding-inline: 5px; gap: 3px; }
  .browse-btn svg:first-child { display: none; }
  .submit-btn { padding-inline: 7px; }
  .browse-btn svg:last-child { margin-left: 0; }
}
@media (max-width: 340px) and (pointer: coarse) {
  .browse-btn { padding-inline: 3px; font-size: 12px; }
  .submit-btn { padding-inline: 5px; }
}
.quiz-stage {
  grid-area: 2 / 1;
  min-width: 0;
  margin-bottom: env(safe-area-inset-bottom);
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
}
.quiz-page--expanded {
  height: 100dvh;
  --gutter: clamp(12px, 1.4vw, 24px);
}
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
  .quiz-controls .quiz-bar, .quiz-page .quiz-stage { padding-block: 6px; }
}

.feedback-next, .choice-feedback { display: flex; align-items: center; gap: .65rem; flex-wrap: wrap; }
.feedback-next { justify-content: space-between; }
.choice-feedback strong { font-size: 14px; color: var(--ink); padding: 4px 10px; border-radius: 6px; background: color-mix(in srgb, #ce553e 12%, var(--panel-solid)); }
.choice-feedback .expected { background: color-mix(in srgb, #298665 14%, var(--panel-solid)); }
.instant-check-bar {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 0.5rem;
  max-width: 820px;
  width: 100%;
  margin: 0.75rem auto 0;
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

.quiz-mobile-nav {
  display: none;
}

@media (max-width: 768px) {
  .quiz-page {
    grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr) auto;
  }
  .quiz-stage {
    margin-bottom: 0;
    padding-bottom: 20px;
  }
  .quiz-mobile-nav {
    grid-column: 1 / -1;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center;
    gap: 10px;
    padding: 8px 12px calc(10px + env(safe-area-inset-bottom));
    background: var(--paper);
    border-top: 1px solid var(--line);
    box-shadow: 0 -4px 16px rgba(0, 0, 0, 0.05);
    z-index: 5;
  }
  .quiz-mobile-nav__btn {
    min-height: 44px;
    padding: 0 8px;
    white-space: nowrap;
    border-radius: 10px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    font-size: 15px;
    font-weight: 600;
    touch-action: manipulation;
  }
  .quiz-mobile-nav__answer {
    padding-inline: clamp(10px, 4vw, 22px);
    border: 1px solid var(--line);
    background: var(--panel-solid);
    color: var(--ink);
  }
  .instant-feedback { padding: .85rem; overflow-wrap: anywhere; }
  .instant-feedback__head { scroll-margin-block: 58px min(7rem, 16dvh); }
}
@media (max-width: 360px) {
  .quiz-mobile-nav { gap: 6px; padding-inline: 8px; }
  .quiz-mobile-nav__btn { font-size: 14px; }
  .mobile-grading :deep(button) { padding-inline: 7px; }
}
</style>
