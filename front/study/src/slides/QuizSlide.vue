<script setup lang="ts">
import {
  CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, FileSearch, LayoutGrid,
  Maximize2, Menu, MessageCircleQuestion, Minimize2, RefreshCw, Sparkles, XCircle,
} from 'lucide-vue-next'
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { requestStudyLogin } from '../frameSeekBridge'
import { adaptQuestionWorkbench, type Draft } from '../services/workbench/api'
import { canAdaptQuestion } from '../services/workbench/dynamicMode'
import { practiceAnswer, validWork, validWorkbench, type PracticeView, type Work, type Workbench } from '../services/workbench/spec'
import QuestionNavigator from '../components/QuestionNavigator.vue'
import RoundPanel from '../components/RoundPanel.vue'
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
import QuestionActionMenu from '../components/QuestionActionMenu.vue'
import type { TutorMessage } from '../services/assist/questionTutor'
import { useReviewStore } from '../stores/review'
import { isChoiceQuestion, isVisualOnlyQuestion } from '../services/questions/visualQuestion'
import { orderedChoice } from '../services/questions/orderedChoice'
import { isMathQuestionType } from '../services/questions/mathResponse'
import { publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import { gradeQuestion, usesRuleBasedScore } from '../services/grading/grader'
import { isAnswerUnverified } from '../services/questions/verificationState'
import { canRequestLanguageReview, needsLanguageReview } from '../services/judge/languageReview'
import { canGenerateQuestionExplanation, explanationVersion } from '../services/importers/questionExplanation'
import { hasQuestionAnswer } from '../stores/reviewHelpers'
import { resolveQuizNav, type QuizGradingMode } from '../services/db/uiPrefs'
import { isDynamicModuleLoadError, STUDY_RELOAD_MESSAGE } from '../services/moduleLoadError'
import { modKeyLabel } from '../services/platform'

const modKey = modKeyLabel()
const reloadStudyPage = () => window.location.reload()
const QuestionComposer = defineAsyncComponent(() => import('../components/QuestionComposer.vue'))
const adding = ref(false)
const resetting = ref(false)
const resetCount = ref(0)
const PracticeBoard = defineAsyncComponent(() => import('../components/workbench/PracticeBoard.vue'))
const SheetPreview = defineAsyncComponent(() => import('../components/workbench/SheetPreview.vue'))

const store = useReviewStore()
const currentQuestion = computed(() => store.quizQuestions[store.activeQuestionIndex])
const practice = computed(() => {
  const q = currentQuestion.value
  if (!q || !validWorkbench(q.workbench)) return undefined
  if (q.dynamicAdapted) return q.workbench
  return q.type === 'short' ? { ...q.workbench, task: q.stem } : undefined
})
const canDynamicCurrent = computed(() => Boolean(currentQuestion.value && canAdaptQuestion(currentQuestion.value)))
const isDynamicActive = computed(() => Boolean(currentQuestion.value?.dynamicAdapted && validWorkbench(currentQuestion.value.workbench)))
const dynamicDraft = ref<Draft>()
const dynamicAdaptingId = ref('')
const dynamicError = ref('')
const dynamicSkipped = ref<Record<string, boolean>>({})
const prefetchedSheets = new Map<string, Workbench>()
let dynamicController: AbortController | undefined
let prefetchController: AbortController | undefined

function cancelDynamic() {
  dynamicController?.abort()
  dynamicController = undefined
  dynamicDraft.value = undefined
  dynamicAdaptingId.value = ''
}
function cancelPrefetch() {
  prefetchController?.abort()
  prefetchController = undefined
}
function prefetchNextDynamic() {
  if (!store.quizConfig.enableDynamicUi || store.submitting || store.results.length) return
  if (publicStudyMode() && !publicStudySignedIn()) return
  const next = store.quizQuestions[store.activeQuestionIndex + 1]
  if (!next || !canAdaptQuestion(next) || next.dynamicAdapted || dynamicSkipped.value[next.id]) return
  if (prefetchedSheets.has(next.id) || store.answerWorkspaces[next.id]?.dynamicSheet) return
  cancelPrefetch()
  const round = store.quizQuestions
  const controller = new AbortController()
  prefetchController = controller
  void adaptQuestionWorkbench(next, [], controller.signal).then((sheet) => {
    if (controller.signal.aborted || round !== store.quizQuestions) return
    prefetchedSheets.set(next.id, sheet)
  }).catch(() => {}).finally(() => {
    if (prefetchController === controller) prefetchController = undefined
  })
}

async function adaptQuestion(question: typeof currentQuestion.value, { regenerate = false } = {}) {
  if (!question || !canAdaptQuestion(question) || store.submitting) return
  if (publicStudyMode() && !publicStudySignedIn()) {
    requestStudyLogin()
    return
  }
  const nextSkipped = { ...dynamicSkipped.value }
  delete nextSkipped[question.id]
  dynamicSkipped.value = nextSkipped
  dynamicError.value = ''
  const workspace = store.answerWorkspaces[question.id]
  const cached = !regenerate ? (workspace?.dynamicSheet ?? prefetchedSheets.get(question.id)) : undefined
  if (cached && validWorkbench(cached)) {
    prefetchedSheets.delete(question.id)
    const kinds = [...new Set([...(workspace?.dynamicTriedKinds ?? []), ...cached.blocks.map(b => b.kind)])]
    await store.applyDynamicWorkbench(question.id, cached, kinds)
    prefetchNextDynamic()
    return
  }
  cancelDynamic()
  const round = store.quizQuestions
  const controller = new AbortController()
  dynamicController = controller
  dynamicAdaptingId.value = question.id
  dynamicDraft.value = { blocks: [] }
  const currentKinds = question.workbench?.blocks.map(b => b.kind) ?? []
  const avoidKinds = regenerate ? [...new Set([...(workspace?.dynamicTriedKinds ?? []), ...currentKinds])] : []
  try {
    const sheet = await adaptQuestionWorkbench(question, avoidKinds, controller.signal, (next) => {
      if (dynamicController === controller) dynamicDraft.value = next
    })
    if (controller.signal.aborted || round !== store.quizQuestions) return
    const triedKinds = [...new Set([...avoidKinds, ...sheet.blocks.map(b => b.kind)])]
    await store.applyDynamicWorkbench(question.id, sheet, triedKinds)
    prefetchNextDynamic()
  } catch (cause) {
    if (!controller.signal.aborted) {
      dynamicError.value = isDynamicModuleLoadError(cause)
        ? STUDY_RELOAD_MESSAGE
        : cause instanceof Error && !(cause instanceof TypeError)
          ? cause.message : '暂时无法生成动态界面，已保留原题形式。'
    }
  } finally {
    if (dynamicController === controller) cancelDynamic()
  }
}

function exitDynamicCurrent() {
  const q = currentQuestion.value
  if (!q) return
  cancelDynamic()
  dynamicError.value = ''
  dynamicSkipped.value = { ...dynamicSkipped.value, [q.id]: true }
  if (q.dynamicAdapted) void store.restoreOriginalQuestion(q.id)
}

function toggleDynamicCurrent() {
  const q = currentQuestion.value
  if (!q || locked.value) return
  if (dynamicAdaptingId.value === q.id || isDynamicActive.value) exitDynamicCurrent()
  else void adaptQuestion(q)
}

watch(() => store.quizQuestions, () => {
  cancelDynamic()
  cancelPrefetch()
  prefetchedSheets.clear()
  dynamicSkipped.value = {}
  dynamicError.value = ''
})

watch([() => currentQuestion.value?.id, () => store.quizConfig.enableDynamicUi], () => {
  const q = currentQuestion.value
  if (dynamicAdaptingId.value && dynamicAdaptingId.value !== q?.id) cancelDynamic()
  dynamicError.value = ''
  if (!q || !store.quizConfig.enableDynamicUi || store.results.length) return
  if (q.dynamicAdapted) {
    prefetchNextDynamic()
    return
  }
  if (canAdaptQuestion(q) && !dynamicSkipped.value[q.id]) {
    void adaptQuestion(q)
  }
}, { immediate: true })
const practiceWork = computed(() => {
  const work = currentQuestion.value && store.answerWorkspaces[currentQuestion.value.id]?.practice
  return practice.value && validWork(work, practice.value) ? work : []
})
const savedQuestion = ref('')
let saveIndex = 0
async function setPractice(change: Work | PracticeView) {
  if (!practice.value || !currentQuestion.value || store.submitting || currentChecking.value) return
  const id = currentQuestion.value.id
  const index = ++saveIndex
  savedQuestion.value = ''
  if (Array.isArray(change)) {
    await store.setAnswer(id, practiceAnswer(practice.value, change), { practice: change, ...(!change.length && { practiceView: undefined }) })
  } else {
    // View preferences must not clear an existing grade or record a blank answer.
    await store.updateWorkspace(id, { practiceView: change })
  }
  if (index === saveIndex && !store.draftSaveError) savedQuestion.value = id
}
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
const compact = defineModel<boolean>('compact', { default: false })
const columnRatio = ref(44)
const browsing = ref(false)
const scratchOpen = ref(false)
const answerOpen = ref(false)
const direction = ref<'next' | 'prev'>()
watch(() => store.activeQuestionIndex, (index, previous) => {
  direction.value = index > previous ? 'next' : 'prev'
})

const mobileQuiz = () => window.matchMedia?.('(max-width: 768px), (pointer: coarse)').matches
const autoExpand = computed(() => Boolean(currentQuestion.value && (showWorkbench.value || hasLongStatement(currentQuestion.value))))
let manualFocus = false
function setFocus(value: boolean) {
  manualFocus = true
  expanded.value = value
  if (!value) compact.value = false
}
// The host can also dismiss the focus dialog, e.g. with the system back button.
watch(expanded, active => {
  if (!active && autoExpand.value) manualFocus = true
})
watch([() => store.quizQuestions, () => currentQuestion.value?.id], ([questions], [previous]) => {
  if (questions !== previous) manualFocus = false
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
  resetting.value = false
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
const unanswered = computed(() => total.value - store.answeredCount)
const locked = computed(() => runningCode.value || editingAnswerImage.value || store.submitting)
const gradingMode = computed(() => store.uiPrefs.gradingMode)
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
  store.setUiPrefs({ gradingMode: mode })
  if (mode === 'submit' && currentQuestion.value && currentAnswered.value) {
    void store.prefetchQuestionReview(currentQuestion.value.id)
  }
}

const pendingAi = computed(() => store.quizQuestions.filter(question => {
  if (!publicStudySignedIn() && (publicStudyMode() || !question.workbench)) return false
  const answer = store.answers[question.id]
  if (!hasQuestionAnswer(question, answer)) return false
  const checked = store.instantChecks[question.id]
  if (checked?.languageReview && JSON.stringify(checked.userAnswer) === JSON.stringify(answer)) return false
  return needsLanguageReview(gradeQuestion(question, answer, undefined, store.codeReviews[question.id]))
}).length)

function submit(useAi = true) {
  if (locked.value) return
  if ((unanswered.value > 0 || pendingAi.value) && !confirmSubmit.value) {
    confirmSubmit.value = true
    return
  }
  confirmSubmit.value = false
  void store.submitQuiz(useAi)
}

function jump(index: number) {
  scratchOpen.value = false
  confirmSubmit.value = false
  store.jumpToQuestion(index)
}

function goPrevious() {
  if (locked.value || store.activeQuestionIndex <= 0) return
  scratchOpen.value = false
  confirmSubmit.value = false
  store.previousQuestion()
}

function goNext() {
  if (locked.value || store.activeQuestionIndex >= total.value - 1) return
  scratchOpen.value = false
  confirmSubmit.value = false
  store.nextQuestion()
}

const isLastQuestion = computed(() => total.value > 0 && store.activeQuestionIndex >= total.value - 1)
const progressPercent = computed(() => total.value ? Math.min(100, (store.answeredCount / total.value) * 100) : 0)
const editorShortcutHint = computed(() => {
  if (instantMode.value) {
    if (currentInstantResult.value) return isLastQuestion.value ? `${modKey}+Enter 交卷` : `${modKey}+Enter 下一题`
    return `${modKey}+Enter 判这一题`
  }
  return isLastQuestion.value ? `${modKey}+Enter 交卷` : `${modKey}+Enter 下一题`
})

function onEditorSubmit() {
  if (locked.value || !currentQuestion.value) return
  if (instantMode.value) {
    if (currentInstantResult.value) {
      if (isLastQuestion.value) submit()
      else goNext()
      return
    }
    if (currentAnswered.value && !currentChecking.value && !answerTooLong(currentQuestion.value, store.answers[currentQuestion.value.id])) {
      void store.checkQuestionNow(currentQuestion.value.id)
    }
    return
  }
  if (isLastQuestion.value) submit()
  else goNext()
}

function isDone(index: number): boolean {
  const question = store.quizQuestions[index]
  if (!question) return false
  return hasQuestionAnswer(question, store.answers[question.id])
}

let advanceTimer: ReturnType<typeof setTimeout> | undefined
let prefetchTimer: ReturnType<typeof setTimeout> | undefined

watch([scratchOpen, browsing, preview, answerOpen, confirmSubmit, instantMode, currentQuestion], () => {
  clearTimeout(advanceTimer)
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
  if (adding.value || browsing.value || preview.value || answerOpen.value || event.defaultPrevented || event.isComposing || locked.value || event.metaKey || event.ctrlKey || event.altKey) return
  if (event.composedPath().some((target) => target instanceof Element && target.matches(
    'input, textarea, select, [role="combobox"], [contenteditable], .programming-workbench, .math-entry, math-field, dialog, .question-tutor',
  ))) return
  if (event.key === 'Escape' && expanded.value && !tutorOpen.value) {
    event.preventDefault()
    setFocus(false)
  }
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    event.preventDefault()
    goNext()
    return
  }
  if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    event.preventDefault()
    goPrevious()
    return
  }
  if (event.key === 'Enter' && instantMode.value && currentInstantResult.value) {
    if (event.composedPath().some((target) => target instanceof Element && target.matches(
      'button, a, [role="button"], [role="link"], [role="tab"], [role="radio"], [role="checkbox"], summary',
    ))) return
    event.preventDefault()
    if (isLastQuestion.value) submit()
    else goNext()
    return
  }
  const q = currentQuestion.value
  if (!q || practice.value || dynamicAdaptingId.value === q.id || scratchOpen.value || isVisualOnlyQuestion(q) || orderedChoice(q)) return
  const key = event.key.toLowerCase()
  if (q.type === 'true_false') {
    if (key === '1' || key === 't' || key === 'y') {
      event.preventDefault()
      onAnswer(q.id, '√')
    } else if (key === '2' || key === 'f' || key === 'n') {
      event.preventDefault()
      onAnswer(q.id, '×')
    }
    return
  }
  if (isChoiceQuestion(q) && q.options.length) {
    const idx = /^[1-8]$/.test(key) ? Number(key) - 1 : /^[a-h]$/.test(key) ? key.charCodeAt(0) - 97 : -1
    const opt = idx >= 0 ? q.options[idx] : undefined
    if (!opt) return
    event.preventDefault()
    const isMulti = /^[A-H]{2,}$/.test(q.answer)
    if (isMulti) {
      const current = Array.isArray(store.answers[q.id]) ? [...(store.answers[q.id] as string[])] : []
      onAnswer(q.id, current.includes(opt.label) ? current.filter((item) => item !== opt.label) : [...current, opt.label])
    } else {
      onAnswer(q.id, opt.label)
    }
  }
}

onMounted(() => {
  compact.value = true
  window.addEventListener('keydown', onKey)
})
onBeforeUnmount(() => {
  compact.value = false
  expanded.value = false
  window.removeEventListener('keydown', onKey)
  clearTimeout(advanceTimer)
  clearTimeout(prefetchTimer)
  cancelDynamic()
  cancelPrefetch()
})
</script>

<template>
  <section class="quiz-page" :class="{ 'quiz-page--code': showWorkbench && !needsStatement, 'quiz-page--expanded': expanded, 'quiz-page--compact': compact }">
    <div class="quiz-controls">
      <header class="quiz-bar">
        <button v-if="!expanded" type="button" class="quiz-nav-toggle" :aria-expanded="!compact"
          :aria-label="compact ? '展开学习导航' : '收起学习导航'" :title="compact ? '展开学习导航' : '收起学习导航'"
          @click="compact = !compact">
          <Menu :size="17" aria-hidden="true" /><span>{{ compact ? '学习导航' : '收起导航' }}</span>
        </button>
        <nav aria-label="题目导航">
          <button type="button" class="quiz-tool quiz-bar__step" aria-label="上一题" title="上一题（← / ↑）" aria-keyshortcuts="ArrowLeft ArrowUp"
            :disabled="locked || store.activeQuestionIndex <= 0" @click="goPrevious">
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
          <button type="button" class="quiz-tool quiz-bar__step" aria-label="下一题" title="下一题（→ / ↓）" aria-keyshortcuts="ArrowRight ArrowDown"
            :disabled="locked || isLastQuestion" @click="goNext">
            <ChevronRight aria-hidden="true" />
          </button>
        </nav>
        <div class="quiz-bar__status muted small">
          <span>已答 {{ store.answeredCount }}</span>
          <span v-if="!instantMode && (store.prefetchingCount > 0 || prefetchedCount > 0)" role="status">
            {{ store.prefetchingCount > 0 ? '后台预判中…' : `已预判 ${prefetchedCount} 题` }}
          </span>
        </div>
        <div class="quiz-bar__actions">
          <button type="button" class="btn-ghost quiz-bar__answer" aria-haspopup="dialog"
            :disabled="locked || !currentQuestion" @click="answerOpen = true">查看答案</button>
          <button v-if="canDynamicCurrent" type="button" class="quiz-dynamic-btn quiz-bar__dynamic"
            :aria-pressed="isDynamicActive || dynamicAdaptingId === currentQuestion?.id"
            :title="isDynamicActive ? '当前为 AI 动态交互界面，点击切回题库原题形式' : '由 AI 将本题动态转换为最合适的交互界面'"
            :disabled="locked || currentChecking"
            @click="toggleDynamicCurrent">
            <Sparkles :size="15" aria-hidden="true" />
            <span>{{ dynamicAdaptingId === currentQuestion?.id ? '适配中…' : isDynamicActive ? '动态界面' : '动态考法' }}</span>
          </button>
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
      <div v-if="total > 0" class="quiz-progress" aria-hidden="true">
        <div class="quiz-progress__fill" :style="{ width: `${progressPercent}%` }" />
      </div>
      <div v-if="store.answerReviewProgress" class="banner" role="status">
        AI 判题 {{ store.answerReviewProgress.completed }}/{{ store.answerReviewProgress.total }}
      </div>

      <div v-if="confirmSubmit" class="banner" role="alert">
        <span v-if="unanswered">还有 {{ unanswered }} 题没答，交卷后这些题按未作答计分。</span>
        <span v-if="pendingAi">AI 判题会发送 {{ pendingAi }} 道题及作答（含附图）。</span>
        <button type="button" class="btn-ghost" @click="confirmSubmit = false">继续作答</button>
        <button v-if="pendingAi" type="button" class="btn-ghost" @click="submit(false)">交卷并自评</button>
        <button type="button" class="btn-dark btn-sm" @click="submit()">{{ pendingAi ? '交卷并用 AI 判题' : '仍然交卷' }}</button>
      </div>
      <p v-if="store.error" class="banner banner--error" role="alert">{{ store.error }}</p>
      <div v-if="dynamicError" class="banner banner--error" role="alert">
        <span>{{ dynamicError }}</span>
        <button type="button" class="btn-ghost btn-sm" @click="adaptQuestion(currentQuestion)">重试动态界面</button>
        <button type="button" class="btn-ghost btn-sm" @click="exitDynamicCurrent">使用原题作答</button>
      </div>
      <p v-if="store.draftSaveError" class="banner banner--error">{{ store.draftSaveError }}</p>
    </div>

    <div ref="stage" class="quiz-stage" :class="{ 'quiz-stage--tutor-open': Boolean(currentQuestion && tutorOpen) }">
      <div class="quiz-stage__main">
        <CodeStatementRepair v-if="currentQuestion && needsStatement" :key="currentQuestion.id" :question="currentQuestion" />
        <section v-else-if="currentQuestion && dynamicAdaptingId === currentQuestion.id && dynamicDraft" class="dynamic-adapting" aria-label="正在生成动态考法">
          <div class="dynamic-adapting__bar">
            <span class="muted small">原题：{{ currentQuestion.stem }}</span>
            <button type="button" class="btn-ghost btn-sm" @click="exitDynamicCurrent">改用原题作答</button>
          </div>
          <SheetPreview :draft="dynamicDraft" />
        </section>
        <PracticeBoard v-else-if="currentQuestion && practice" :key="currentQuestion.id + ':' + resetCount"
          v-model:scratch-open="scratchOpen" :question-id="currentQuestion.id"
          :origin="currentQuestion.dynamicAdapted ? `第 ${currentNumber} 题 · AI 动态考法` : `第 ${currentNumber} 题`" :sheet="practice" :work="practiceWork" :locked="store.submitting || currentChecking"
          :view="store.answerWorkspaces[currentQuestion.id]?.practiceView"
          @view="setPractice"
          @busy="editingAnswerImage = $event" @change="setPractice">
          <template #status>
            <span v-if="savedQuestion === currentQuestion.id && !store.draftSaveError" class="muted small" role="status">已在本机保存</span>
          </template>
          <div v-if="currentQuestion.dynamicAdapted" class="dynamic-bar">
            <details class="dynamic-origin">
              <summary>查看题库原题</summary>
              <p>{{ currentQuestion.stem }}</p>
              <ul v-if="currentQuestion.options.length" class="dynamic-origin__options">
                <li v-for="opt in currentQuestion.options" :key="opt.label">{{ opt.label }}. {{ opt.text }}</li>
              </ul>
            </details>
            <div class="dynamic-bar__actions">
              <button type="button" class="btn-ghost btn-sm" :disabled="locked || currentChecking" @click="adaptQuestion(currentQuestion, { regenerate: true })">
                <RefreshCw :size="14" aria-hidden="true" /> 换种考法
              </button>
              <button type="button" class="btn-ghost btn-sm" :disabled="locked || currentChecking" @click="exitDynamicCurrent">
                切回原题
              </button>
            </div>
          </div>
          <div class="practice-grading">
            <QuizGradingSwitch class="mobile-grading" :mode="gradingMode" :disabled="locked" @change="setGradingMode" />
            <template v-if="resetting">
              <span>清空本题作答并恢复模板？</span>
              <button type="button" class="btn-ghost btn-sm" @click="resetting = false">取消</button>
              <button type="button" class="btn-dark btn-sm" :disabled="locked || currentChecking"
                @click="setPractice([]); resetCount++; resetting = false">确认重置</button>
            </template>
            <button v-else type="button" class="btn-ghost btn-sm" :disabled="locked || currentChecking" @click="resetting = true">重置本题</button>
            <span v-if="answerTooLong(currentQuestion, store.answers[currentQuestion.id])" class="error-line" role="alert">作答超过 12,000 字符，请精简后再交卷。</span>
            <template v-else>
              <span>{{ Array.isArray(store.answers[currentQuestion.id]) ? '评阅时会将作答图和文字一起发送给视觉模型。' : 'AI 仅静态评阅题目和正式作答，不会运行代码。' }}</span>
              <button v-if="instantMode && !currentInstantResult?.languageReview" type="button" class="btn-dark btn-sm"
                :disabled="!currentAnswered || currentChecking || locked" @click="store.checkQuestionNow(currentQuestion.id)">
                {{ currentChecking ? 'AI 判题中…' : '判这一题' }}
              </button>
            </template>
          </div>
          <section v-if="instantMode && currentInstantResult && !currentChecking" ref="feedbackHead"
            class="instant-feedback instant-feedback--practice card"
            :class="`instant-feedback--${currentInstantResult.status}`"
            aria-live="polite">
            <header class="instant-feedback__head">
              <span class="instant-feedback__badge">
                <CheckCircle2 v-if="currentInstantResult.status === 'correct'" :size="16" />
                <XCircle v-else-if="currentInstantResult.status === 'wrong'" :size="16" />
                <Sparkles v-else :size="16" />
                <strong v-if="currentInstantResult.languageReview">{{ currentInstantResult.languageReview.model }} · {{ Math.round(currentInstantResult.score * 100) }} 分</strong>
                <span v-else class="practice-review__status">{{ instantStatusText() }}</span>
              </span>
              <span v-if="currentInstantResult.languageReview" class="practice-review__tag" :data-status="currentInstantResult.status">
                {{ currentInstantResult.status === 'correct' ? '已掌握' : currentInstantResult.status === 'partial' ? '部分正确' : '需订正' }}
              </span>
            </header>
            <div class="practice-review__summary" :role="currentInstantResult.languageReview ? 'status' : 'alert'">
              <MathText v-if="currentInstantResult.languageReview?.summary" :text="currentInstantResult.languageReview.summary" :infer="false" />
              <template v-else>{{ currentInstantResult.detail }} 已保留原题和作答。</template>
            </div>
            <div v-if="currentInstantResult.languageReview?.issues?.length" class="practice-review__section">
              <strong class="practice-review__label">逐项反馈与订正建议</strong>
              <ol class="practice-review__issues">
                <li v-for="(issue, i) in currentInstantResult.languageReview.issues" :key="i" class="practice-review__issue">
                  <span class="practice-review__idx">{{ String(i + 1).padStart(2, '0') }}</span>
                  <div class="practice-review__issue-body">
                    <p v-if="issue.original?.trim()" class="practice-review__quote">「{{ issue.original.trim() }}」</p>
                    <p v-if="issue.reason?.trim()" class="practice-review__reason"><MathText :text="issue.reason.trim()" :infer="false" /></p>
                    <p v-if="issue.suggestion?.trim()" class="practice-review__fix"><span>建议</span><MathText :text="issue.suggestion.trim()" :infer="false" /></p>
                  </div>
                </li>
              </ol>
            </div>
            <details v-if="currentExpectedAnswer" class="practice-review__ref">
              <summary>查看参考作法</summary>
              <div class="practice-review__ref-body">
                <MathText :text="currentExpectedAnswer" :infer="false" />
              </div>
            </details>
          </section>
        </PracticeBoard>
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
            :class="direction && `quiz-card--${direction}`"
            :locked="locked"
            v-model:ratio="columnRatio"
            :key="currentQuestion.id"
            :question="currentQuestion"
            :index="store.activeQuestionIndex"
            :total="total"
            :value="store.answers[currentQuestion.id]"
            :asset-url="currentQuestion.visual ? store.assetUrls[currentQuestion.visual.assetId] : undefined"
            :figure-urls="store.assetUrls"
            :shortcut-hint="editorShortcutHint"
            :reveal-knowledge="Boolean(currentInstantResult || answerOpen)"
            :check="instantMode ? currentInstantResult : undefined"
            @answer="onAnswer"
            @busy="editingAnswerImage = $event"
            @submit="onEditorSubmit"
          >
            <template #grading>
              <div class="quiz-card__controls">
              <button v-if="canDynamicCurrent" type="button" class="quiz-dynamic-btn mobile-dynamic" :aria-label="isDynamicActive ? '动态界面' : '动态考法'"
                :aria-pressed="isDynamicActive || dynamicAdaptingId === currentQuestion?.id"
                :disabled="locked || currentChecking" @click="toggleDynamicCurrent">
                <Sparkles :size="14" aria-hidden="true" />
                <span>{{ dynamicAdaptingId === currentQuestion?.id ? '适配中…' : isDynamicActive ? '动态界面' : '动态考法' }}</span>
              </button>
              <QuizGradingSwitch class="mobile-grading" :mode="gradingMode" :disabled="locked" @change="setGradingMode" />
              <QuestionActionMenu :question="currentQuestion" allow-rewrite compact />
              </div>
            </template>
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
                <span v-if="isAnswerUnverified(currentQuestion)" class="trust-reference-note">
                  仅供参考 · 答案待核对，不计入错题本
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

              <div v-if="currentExpectedAnswer" class="instant-feedback__block">
                <strong>{{ answerLabel }}</strong>
                <p><MathText :text="currentExpectedAnswer" :infer="currentMath" :math-only="currentQuestion.type === 'calculation'" /></p>
              </div>

              <div v-if="currentExplanation || currentExplanationFigures?.length" class="instant-feedback__block">
                <strong>{{ currentExplanationSource === 'ai' ? 'AI 解析' : '解析' }}</strong>
                <ExplanationText v-if="liveCurrentQuestion" :question="liveCurrentQuestion" :infer="currentMath" />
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
                <button v-if="currentInstantResult.detail.includes('请刷新页面')" type="button" class="btn-outline btn-sm" style="margin-left: 8px;" @click="reloadStudyPage">刷新工作台</button>
              </p>

              <div class="instant-feedback__footer">
                <button v-if="!isLastQuestion" type="button" class="btn-dark instant-feedback__next" :disabled="locked" @click="goNext">
                  下一题 <ChevronRight :size="16" aria-hidden="true" />
                </button>
                <button v-else type="button" class="btn-dark instant-feedback__next" :disabled="locked || confirmSubmit" @click="submit()">
                  {{ store.submitting ? '判分中…' : '交卷查看结果' }}
                </button>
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

    <!-- Beside a question that leaves room for it; the task boards, code and two-column questions fill the page. -->
    <RoundPanel v-if="currentQuestion && !practice && dynamicAdaptingId !== currentQuestion.id && !showWorkbench && !needsStatement && !tutorOpen"
      :title="store.currentSet?.title ?? ''" :questions="store.quizQuestions" :active="store.activeQuestionIndex"
      :answers="store.answers" :checks="instantMode ? store.instantChecks : {}" :done="isDone"
      :locked="locked" :submitting="store.submitting" @jump="jump" @submit="submit()" />

    <footer v-if="total > 0" class="quiz-mobile-nav" aria-label="移动端题目导航">
      <button type="button" class="btn-ghost quiz-mobile-nav__btn" :disabled="locked || store.activeQuestionIndex <= 0" @click="goPrevious">
        <ChevronLeft :size="18" aria-hidden="true" />
        <span>上一题</span>
      </button>
      <button type="button" class="quiz-mobile-nav__btn quiz-mobile-nav__answer" aria-haspopup="dialog"
        :disabled="locked || !currentQuestion" @click="answerOpen = true">
        查看答案
      </button>
      <button v-if="!isLastQuestion" type="button" class="btn-dark quiz-mobile-nav__btn quiz-mobile-nav__next" :disabled="locked" @click="goNext">
        <span>下一题</span>
        <ChevronRight :size="18" aria-hidden="true" />
      </button>
      <button v-else type="button" class="btn-dark quiz-mobile-nav__btn quiz-mobile-nav__next" :disabled="locked || confirmSubmit" @click="submit()">
        <span>{{ store.submitting ? '判分中…' : '交卷' }}</span>
      </button>
    </footer>

    <QuizAnswerSheet v-if="answerOpen && liveCurrentQuestion" :question="liveCurrentQuestion"
      :number="currentNumber" :has-next="!isLastQuestion" :locked="locked"
      :answer="bankAnswer || currentExpectedAnswer" :label="answerLabel" :asset-urls="store.assetUrls"
      @close="answerOpen = false" @next="goNext" />
    <QuestionNavigator v-if="browsing" :questions="store.quizQuestions" :active="store.activeQuestionIndex"
      :done="isDone" :disabled="locked" :view="initialView" @update:view="navView = $event"
      @jump="jump" @close="browsing = false">
      <button type="button" class="btn-outline" :disabled="locked || !!store.results.length"
        @click="browsing = false; confirmSubmit = false; adding = true">添加题目</button>
      <div class="drawer-mode">
        判题方式
        <QuizGradingSwitch :mode="gradingMode" :disabled="locked" @change="setGradingMode" />
      </div>
    </QuestionNavigator>
    <QuestionComposer v-if="adding" in-round @close="adding = false" />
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
.quiz-page { position: relative; display: grid; grid-template: auto minmax(0, 1fr) / minmax(0, 1fr) auto; height: calc(100dvh - var(--header-height)); min-height: 0; }
.quiz-page--compact, .quiz-page--expanded { height: 100dvh; }

/* The top line. */
.quiz-controls { grid-column: 1 / -1; min-width: 0; max-height: 40dvh; overflow: auto; }
.quiz-bar, .quiz-bar nav, .quiz-bar__actions, .quiz-bar__status, .browse-btn { display: flex; align-items: center; gap: 4px; white-space: nowrap; }
.quiz-bar { padding: 8px var(--gutter); background: var(--paper); }
.quiz-nav-toggle { display: inline-flex; flex: none; align-items: center; gap: 8px; min-width: var(--quiz-tool-size); height: var(--quiz-tool-size); margin-right: 18px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; }
.quiz-nav-toggle:hover { color: var(--ink); }
.browse-btn { gap: 5px; height: var(--quiz-tool-size); padding: 0 4px; border: 0; background: none; color: var(--ink); font-size: 14px; font-variant-numeric: tabular-nums; }
.browse-btn > svg:first-child { display: none; }
.browse-btn :is(strong, .total) { font: 400 16.5px/1 var(--pixel-text); }
.browse-btn .total { margin-left: 2px; word-spacing: -5px; }
.browse-label { margin-right: 4px; }
.browse-btn .total, .browse-btn svg:last-child { color: var(--faint); }
.browse-btn:enabled:hover .total, .browse-btn:enabled:hover svg:last-child { color: var(--ink); }
.quiz-bar__status { gap: 18px; margin-left: 18px; font-variant-numeric: tabular-nums; }
.quiz-bar__actions { margin-left: auto; }
.quiz-bar__actions .quiz-mode-switch { margin-right: 14px; }
.quiz-dynamic-btn { display: inline-flex; align-items: center; gap: 6px; height: var(--quiz-tool-size); margin-right: 10px; padding: 0 10px; border: 0; border-radius: var(--radius); background: none; color: var(--muted); font-size: 13px; cursor: pointer; }
.quiz-dynamic-btn:not(:disabled):hover { color: var(--ink); }
.quiz-dynamic-btn[aria-pressed='true'] { color: var(--signal-text); font-weight: 600; box-shadow: inset 0 -2px 0 var(--signal-mark); border-radius: 0; }
:global(:root[data-frameseek-theme='dark'] .quiz-dynamic-btn[aria-pressed='true']) { color: var(--signal-lit); }
.dynamic-adapting { display: grid; gap: 18px; max-width: 960px; }
.dynamic-adapting__bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 18px; padding-bottom: 10px; border-bottom: 1px solid var(--line); }
.dynamic-adapting__bar > span { flex: 1 1 240px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.dynamic-bar { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 18px; padding: 8px 0 4px; border-top: 1px solid var(--line); font-size: 13px; }
.dynamic-bar__actions { display: inline-flex; align-items: center; gap: 12px; margin-left: auto; }
.dynamic-origin { flex: 1 1 220px; color: var(--muted); }
.dynamic-origin summary { cursor: pointer; text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 4px; }
.dynamic-origin p { margin: 8px 0 0; color: var(--ink); font-size: 14px; line-height: 1.7; white-space: pre-wrap; }
.dynamic-origin__options { margin: 6px 0 0; padding-left: 1.2em; color: var(--muted); font-size: 13px; line-height: 1.65; }
.tutor-dot { position: absolute; top: 5px; right: 5px; width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
/* Handing in is always there but is not the next step: a ring, not a solid shape. */
.submit-btn { height: var(--quiz-tool-size); margin-left: 12px; padding: 0 16px; background: none; box-shadow: inset 0 0 0 1px var(--line-strong); color: var(--ink); }
.submit-btn:not(:disabled):hover { background: none; box-shadow: inset 0 0 0 1px var(--ink); }
.quiz-progress { position: relative; height: 1px; background: var(--line); }
.quiz-progress__fill { position: absolute; bottom: 0; left: 0; height: var(--stroke); background: var(--signal-ink); transition: width 0.24s var(--ease); }
.quiz-controls .banner { padding: 8px var(--gutter); border-bottom: 1px solid var(--line); }
.quiz-card__controls { display: contents; }
.drawer-mode, .quiz-page .mobile-grading, .quiz-page .mobile-dynamic, .quiz-bar .quiz-bar__answer { display: none; }

/* The sheet below it. What scrolls is the container itself: until Chromium 129 what grew out of a container inside it could not be scrolled to. */
.quiz-stage { container: quiz-stage / inline-size; grid-area: 2 / 1; min-width: 0; min-height: 0; margin-bottom: env(safe-area-inset-bottom); padding: clamp(20px, 4vh, 44px) var(--gutter); overflow: auto; overscroll-behavior: contain; }
.quiz-page:has(> .question-tutor--sidebar) .quiz-stage { padding-right: 24px; }
@media (min-width: 1080px) {
  .quiz-page:has(.answer-layout--side) > .round-panel { display: none; }
  .quiz-page:has(> .round-panel):not(:has(.answer-layout--side)) .quiz-stage { padding-right: 24px; }
  .quiz-page:has(> .round-panel):not(:has(.answer-layout--side)) .quiz-bar__status > :first-child { display: none; }
  /* The solid way on is at the foot of the answer sheet; the one under the marking is only its outline. */
  .quiz-page:has(> .round-panel):not(:has(.answer-layout--side)) .instant-feedback__next { background: none; box-shadow: inset 0 0 0 1px var(--line-strong); color: var(--ink); }
  .quiz-page:has(> .round-panel):not(:has(.answer-layout--side)) .instant-feedback__next:not(:disabled):hover { box-shadow: inset 0 0 0 1px var(--ink); }
}
.quiz-page .quiz-stage:has(.answer-layout--side), .quiz-page--code .quiz-stage.quiz-stage { padding: 0; }
.quiz-stage__main { min-width: 0; height: 100%; }
.quiz-stage:has(.quiz-card--pinned) { container-type: size; }
/* Two thirds of the page, not of what a side panel leaves: opening the panel moves no text. */
.quiz-stage__main > .quiz-card { width: min(100%, max((100vw - 2 * var(--gutter)) * 0.66667, 660px)); max-width: 1080px; }
.quiz-stage__main > .quiz-card:has(.answer-layout--side) { width: 100%; max-width: none; padding: 20px var(--gutter); }
.quiz-stage__main > .practice-board { max-width: 1600px; }
.quiz-stage__main > .code-repair { width: min(48rem, 100%); }
@container (width > 48rem) {
  .quiz-stage__main > .quiz-card:has(.answer-layout--side) { height: 100%; padding: 0; overflow: hidden; }
}
.practice-grading { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 20px; color: var(--muted); font-size: 14px; }
.practice-grading > span { margin-right: auto; }

/* What the answer was worth, right after it. */
.instant-check-bar { display: flex; justify-content: flex-start; margin-top: 24px; }
.instant-feedback { display: grid; gap: 18px; margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--ink); overflow-wrap: anywhere; }
.instant-feedback pre { overflow: auto; font-size: 13px; line-height: 1.7; white-space: pre-wrap; }
.instant-feedback__head { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 16px; min-height: 34px; }
.instant-feedback__badge { display: inline-flex; align-items: center; gap: 8px; font-size: 19px; font-weight: 600; }
.instant-feedback--wrong .instant-feedback__badge { color: var(--alert); }
.instant-feedback--partial .instant-feedback__badge { color: var(--amber); }
.instant-feedback__score { color: var(--muted); font-size: 15px; font-variant-numeric: tabular-nums; }
.instant-feedback__actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0 18px; margin-left: auto; }
.instant-feedback__block { display: grid; gap: 4px; }
.instant-feedback__block > strong { color: var(--faint); font-size: 13px; font-weight: 400; }
.instant-feedback__block > p { font-size: 16px; line-height: 1.8; }
.instant-feedback__issues { display: grid; gap: 6px; margin: 4px 0 0; padding-left: 1.3em; line-height: 1.7; }
.instant-feedback__footer { display: flex; }
.instant-feedback__next { touch-action: manipulation; }

/* Structured dynamic-practice grading feedback: clean cards, clear separation of reason vs fix. */
.instant-feedback--practice { gap: 14px; margin-top: 20px; padding-top: 16px; }
.instant-feedback--practice .instant-feedback__badge { font-size: 16px; }
.instant-feedback--practice .instant-feedback__badge strong { font-weight: 600; }
.practice-review__tag { padding: 2px 8px; border-radius: 999px; background: var(--wash); color: var(--muted); font-size: 12px; font-weight: 500; }
.practice-review__tag[data-status='correct'] { color: var(--signal-text); }
.practice-review__tag[data-status='partial'] { color: var(--amber); }
.practice-review__tag[data-status='wrong'] { color: var(--alert); }
.practice-review__summary { padding: 12px 14px; border-left: 2px solid var(--line-strong); border-radius: 0 var(--radius-xs) var(--radius-xs) 0; background: var(--wash); font-size: 14.5px; line-height: 1.75; white-space: pre-wrap; }
.instant-feedback--correct .practice-review__summary { border-left-color: var(--signal-mark); }
.instant-feedback--partial .practice-review__summary { border-left-color: var(--amber); }
.instant-feedback--wrong .practice-review__summary { border-left-color: var(--alert); }
.practice-review__section { display: grid; gap: 8px; }
.practice-review__label { color: var(--faint); font-size: 12.5px; font-weight: 500; letter-spacing: 0.02em; }
.practice-review__issues { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; }
.practice-review__issue { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 10px; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--paper); }
.practice-review__idx { color: var(--faint); font: 400 12px/22px var(--pixel-text); }
.practice-review__issue-body { display: grid; gap: 6px; min-width: 0; }
.practice-review__quote { color: var(--muted); font-size: 13px; line-height: 1.55; }
.practice-review__reason { color: var(--ink); font-size: 14px; line-height: 1.7; }
.practice-review__fix { display: flex; align-items: baseline; gap: 8px; padding: 6px 10px; border-left: 2px solid var(--signal-mark); border-radius: 0 var(--radius-xs) var(--radius-xs) 0; background: var(--wash); color: var(--ink); font-size: 13.5px; line-height: 1.65; }
.practice-review__fix > span { flex: none; color: var(--signal-text); font-size: 12px; font-weight: 600; }
:global(:root[data-frameseek-theme='dark'] .practice-review__fix > span) { color: var(--signal-lit); }
.practice-review__ref { border-top: 1px solid var(--line); padding-top: 10px; }
.practice-review__ref > summary { color: var(--ink); font-size: 14px; font-weight: 500; cursor: pointer; }
.practice-review__ref-body { margin-top: 10px; padding: 12px 14px; border-radius: var(--radius); background: var(--wash); font-size: 14px; line-height: 1.75; white-space: pre-wrap; overflow-wrap: anywhere; }

@media (max-width: 1100px) {
  .quiz-page--compact, .quiz-page--expanded { --gutter: clamp(12px, 1.8vw, 24px); }
}
@media (max-width: 960px) {
  .quiz-nav-toggle { margin-right: 6px; }
  .quiz-nav-toggle span { display: none; }
}
@media (width > 768px) and (pointer: coarse) {
  .quiz-bar .quiz-bar__answer { display: inline-flex; height: var(--quiz-tool-size); min-height: 0; margin-right: 14px; font-size: 14px; }
  .quiz-bar__status [role=status] { display: none; }
}
@media (max-width: 840px) {
  .quiz-bar__status [role=status] { display: none; }
}
@media (max-width: 700px) {
  .quiz-bar__status, .browse-label, .quiz-bar__dynamic { display: none; }
  .quiz-page .mobile-dynamic { display: inline-flex; margin-right: 0; }
  /* One line at any text size: when the words find no room beside their sign they fall below the edge. */
  .quiz-card__controls { display: flex; flex: 1 1 0; align-items: center; min-width: 200px; }
  .quiz-card__controls .mobile-dynamic { flex: 0 1 auto; flex-wrap: wrap; align-content: flex-start; min-width: 18px; padding: 0; overflow: hidden; }
  .quiz-card__controls .mobile-dynamic > * { display: inline-flex; align-items: center; height: var(--quiz-tool-size); white-space: nowrap; }
  .quiz-bar { padding-block: 6px; }
  .quiz-bar, .quiz-bar nav, .quiz-bar__actions { gap: 2px; }
  .submit-btn { margin-left: 4px; padding-inline: 14px; }
}
@media (max-width: 540px) {
  .quiz-bar__actions .quiz-mode-switch { display: none; }
  .quiz-page .mobile-grading { display: inline-flex; flex: none; margin-inline-start: auto; }
  .mobile-grading :deep(button) { font-size: 14px; touch-action: manipulation; }
  .drawer-mode { display: flex; align-items: center; justify-content: space-between; font-size: 14px; }
}
@media (max-width: 420px) {
  .quiz-page { --gutter: 12px; }
  .quiz-bar, .quiz-bar nav, .quiz-bar__actions { gap: 0; }
  .quiz-nav-toggle { margin-right: 0; }
  .browse-btn { gap: 3px; padding-inline: 2px; }
  .submit-btn { padding-inline: 12px; }
}
/* The bar at the foot turns the page there. */
@media (max-width: 540px) and (pointer: coarse) {
  .quiz-bar button.quiz-bar__step { display: none; }
}
@media (max-width: 340px) {
  .quiz-page { --gutter: 8px; }
  .browse-btn { gap: 2px; }
  .browse-btn :is(strong, .total) { font-size: 13.75px; }
  .browse-btn svg:last-child { display: none; }
  .submit-btn { margin-left: 0; padding-inline: 9px; }
}
@media (max-height: 520px) {
  .quiz-controls .quiz-bar, .quiz-page .quiz-stage:not(:has(.answer-layout--side)) { padding-block: 6px; }
}

/* On a phone the way on is at the bottom. */
.quiz-mobile-nav { display: none; }
@media (max-width: 768px) {
  .quiz-page { grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr) auto; }
  .quiz-bar { padding: 2px var(--gutter); }
  .quiz-page .quiz-stage { margin-bottom: 0; padding: 4px var(--gutter) 16px; }
  .quiz-mobile-nav { z-index: 5; display: grid; grid-column: 1 / -1; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: center; gap: 8px; padding: 6px var(--gutter) calc(6px + env(safe-area-inset-bottom)); border-top: 1px solid var(--line); background: var(--paper); }
  .quiz-mobile-nav__btn { min-height: 44px; font-size: 14px; white-space: nowrap; touch-action: manipulation; }
  .quiz-mobile-nav__btn:first-child { justify-self: start; }
  .quiz-mobile-nav__answer { padding: 0 8px; border: 0; background: none; color: var(--ink); text-decoration: underline; text-decoration-color: var(--line-strong); text-decoration-thickness: 1px; text-underline-offset: 5px; }
  .quiz-mobile-nav__next { justify-self: end; padding: 0 16px; }
  .quiz-page:has(.instant-check-bar) .quiz-mobile-nav__next { background: none; box-shadow: inset 0 0 0 1px var(--ink); color: var(--ink); }
  .instant-check-bar .btn-dark, .instant-feedback__next { width: 100%; }
  .instant-feedback { gap: 12px; margin-top: 18px; padding-top: 12px; }
  .instant-feedback__badge { font-size: 16.5px; }
  .instant-feedback__block > p { font-size: 15.5px; line-height: 1.7; }
  .instant-feedback__head { scroll-margin-block: 58px min(7rem, 16dvh); }
}
@media (max-width: 360px) {
  .quiz-mobile-nav { gap: 6px; }
  .quiz-mobile-nav__btn { font-size: 14px; }
  .quiz-mobile-nav__next { padding: 0 16px; }
}
</style>
