<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { ArrowLeft, ArrowRight, CheckCircle2, ChevronDown, Download, EyeOff, Loader2, Network, RotateCcw, Save, SlidersHorizontal, Sparkles, ToggleRight, Undo2 } from 'lucide-vue-next'
import BackupBank from '../components/BackupBank.vue'
import BatchConflictCard from '../components/BatchConflictCard.vue'
import KnowledgeAction from '../components/KnowledgeAction.vue'
import BankSourceRecheck from '../components/BankSourceRecheck.vue'
import ImportNotices from '../components/ImportNotices.vue'
import ImportOrganizationStatus from '../components/ImportOrganizationStatus.vue'
import MoreMenu from '../components/MoreMenu.vue'
import OcrPageInspector from '../components/OcrPageInspector.vue'
import QuestionEditor from '../components/QuestionEditor.vue'
import QuestionLine from '../components/QuestionLine.vue'
import { needsAnswerSuggestion } from '../services/importers/answerSuggestions'
import { explanationComplete } from '../services/questions/choiceReasons'
import { explanationBlock, explanationSummary } from '../services/importers/questionExplanation'
import { pausePublicRepair, repairPlan } from '../services/importers/publicRepair'
import { cancelExplanations, retryExplanations } from '../services/importers/bankOrganization'
import { hasPendingWordMath, validateQuestionBankFormulas, type FormulaIssue } from '../services/questions/formulaValidation'
import { isCodeReferenceOnly } from '../services/questions/codeStatement'
import { needsReadingPassage } from '../services/questions/questionTypes'
import { visualQuestionTypeLabel } from '../services/questions/visualQuestion'
import { useNarrow } from '../services/narrow'
import { bringUp } from '../services/oneOpen'
import { useReviewStore } from '../stores/review'
import { requestStudyLogin } from '../frameSeekBridge'
import { publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import StudyFilter from '../components/StudyFilter.vue'
import type { OcrBox, ParsedQuestion } from '../types'

type PreviewFilter = 'current' | 'all' | 'needs_review' | 'ignored' | 'blocked'

const store = useReviewStore()
const narrow = useNarrow()
const selectedQuestionId = ref('')
const selectedPageNumber = ref(1)
const showSettings = ref(false)
const draggedQuestionId = ref('')
// On a phone the page of the paper is folded away, and with it the questions of that page.
const previewFilter = ref<PreviewFilter>(narrow.value ? 'all' : 'current')
const missingOnly = ref(false)
const selectedSourceSection = ref('')
const formulaReport = ref<{ checked: number; formulaFields: number; issues: FormulaIssue[] } | null>(null)
const aiExplainingId = ref('')
const aiActionNote = ref('')
const jumpTrackRef = ref<HTMLElement | null>(null)
const jumpInput = ref('')

function checkFormulas() {
  formulaReport.value = validateQuestionBankFormulas(questions.value)
}

async function showSourceQuestion(id: string) {
  missingOnly.value = false
  selectedSourceSection.value = ''
  previewFilter.value = 'all'
  await nextTick()
  selectQuestion(id, true)
}

async function toggleBlocked() {
  missingOnly.value = false
  selectedSourceSection.value = ''
  previewFilter.value = previewFilter.value === 'blocked' ? 'all' : 'blocked'
  await nextTick()
  const first = visibleQuestions.value[0]
  if (first) selectQuestion(first, true)
}

async function showPendingMath() {
  const first = pendingMath.value[0]
  if (!first) return
  missingOnly.value = false
  selectedSourceSection.value = ''
  previewFilter.value = 'needs_review'
  await nextTick()
  selectQuestion(first, true)
}

function guardLatest<T extends unknown[]>(fn: (...args: T) => void) {
  return (...args: T) => {
    if (viewingRevision.value) {
      aiActionNote.value = '历史版本仅支持查看，请先「恢复为最新版本」或「返回最新版」后再编辑。'
      return
    }
    fn(...args)
  }
}

const guardedUpdateQuestion = guardLatest((...args: Parameters<typeof store.updateQuestion>) => store.updateQuestion(...args))
const guardedConfirmOcr = guardLatest((...args: Parameters<typeof store.confirmOcrQuestion>) => store.confirmOcrQuestion(...args))
const guardedConfirmAnswer = guardLatest((...args: Parameters<typeof store.confirmQuestionAnswer>) => store.confirmQuestionAnswer(...args))
const guardedUpdateOption = guardLatest((...args: Parameters<typeof store.updateOption>) => store.updateOption(...args))
const guardedAddOption = guardLatest((...args: Parameters<typeof store.addOption>) => store.addOption(...args))
const guardedRemoveOption = guardLatest((...args: Parameters<typeof store.removeOption>) => store.removeOption(...args))
const guardedSplitQuestion = guardLatest((...args: Parameters<typeof store.splitQuestion>) => store.splitQuestion(...args))
const guardedMergeWithNext = guardLatest((...args: Parameters<typeof store.mergeWithNext>) => store.mergeWithNext(...args))
const guardedSetQuestionIgnored = guardLatest((...args: Parameters<typeof store.setQuestionIgnored>) => store.setQuestionIgnored(...args))
const guardedUpdateVisual = guardLatest((...args: Parameters<typeof store.updateQuestionVisual>) => store.updateQuestionVisual(...args))
const guardedSetPageIgnored = guardLatest((...args: Parameters<typeof store.setPageIgnored>) => store.setPageIgnored(...args))
const guardedRescanPage = guardLatest((...args: Parameters<typeof store.requestBrowserRescan>) => store.requestBrowserRescan(...args))
const guardedAddManualBox = guardLatest((pageNumber: number, box: OcrBox) => addManualBox(pageNumber, box))

async function savePreview(practice: boolean) {
  if (viewingRevision.value) {
    aiActionNote.value = '历史版本仅支持查看，请先「恢复为最新版本」或「返回最新版」后再保存或练习。'
    return
  }
  store.error = ''
  try {
    if (practice) await store.finishPreview()
    else await store.saveCurrentSet()
  } catch (cause) {
    store.error = cause instanceof Error ? cause.message : '保存未完成。请先导出题库，再重新打开。'
  }
}

// What was read from a photo or a scan waits until somebody has looked at it. Where nothing speaks against
// a question one look at all of them is enough; the others stay behind and can be looked at later.
const clean = computed(() => viewingRevision.value ? [] : store.cleanOcrQuestions())
async function confirmClean() {
  const first = !store.enabledQuestions.length
  const taken = store.acceptCleanOcr()
  if (first) return savePreview(true)
  await savePreview(false)
  if (!store.error) aiActionNote.value = `已确认 ${taken} 道题，可以练习了。`
}

async function exportCurrentBank() {
  aiActionNote.value = ''
  try {
    const fileName = await store.exportStudySet()
    aiActionNote.value = `已导出题库包：${fileName}`
  } catch (cause) {
    aiActionNote.value = cause instanceof Error ? cause.message : '导出题库失败'
  }
}

async function generateExplanation(question: ParsedQuestion) {
  if (publicStudyMode() && !publicStudySignedIn()) return requestStudyLogin()
  if (aiExplainingId.value) return
  aiExplainingId.value = question.id
  aiActionNote.value = ''
  try {
    const set = store.currentSet
    if (explanationComplete(question)) {
      aiActionNote.value = '已保留已有解析。'
      return
    }
    if (question.explanationEdited) {
      delete question.explanationEdited
      await store.saveCurrentSet()
    }
    const reason = explanationBlock(question, set?.origin)
    if (reason) {
      aiActionNote.value = reason
      return
    }
    const text = await store.ensureQuestionExplanation(question.id)
    if (set === store.currentSet) aiActionNote.value = text ? '已补全本题 AI 解析。' :
      question.explanationTask?.reason || '未得到可靠解析，已保留原题。'
  } catch (cause) {
    aiActionNote.value = cause instanceof Error ? `AI 补解析失败：${cause.message}` : 'AI 补解析暂时不可用'
  } finally {
    aiExplainingId.value = ''
  }
}

function requestRegenerate(question: ParsedQuestion, autoSubmit = false) {
  if (publicStudyMode()) return
  const num = questionIndex(question) + 1
  const issues = question.warnings.filter((item) => item.trim()).slice(0, 3).join('；')
  const instruction = issues
    ? `请只重新出第 ${num} 题（保留其余题目），修正以下校验问题：${issues}。`
    : `请只重新出第 ${num} 题（保留其余题目），换一道同考点且表述更严谨清晰的题。`
  if (window.parent !== window) {
    window.parent.postMessage({
      channel: 'frameseek-study',
      type: 'request-practice',
      instruction,
      setId: store.currentSet?.id || '',
      questionCount: questions.value.length,
      autoSubmit,
    }, window.location.origin)
    aiActionNote.value = autoSubmit
      ? `已发起第 ${num} 题的一键重出请求。`
      : `已向练习对话发送第 ${num} 题的重出指令。`
  } else {
    aiActionNote.value = `可在练习对话中输入：「${instruction}」`
  }
}

const inspecting = computed(() => store.currentSet?.inspectedDocument && store.currentSet.aiOrganization?.status !== 'complete')
const viewingRevision = computed(() => store.viewingRevisionVersion != null
  ? (store.currentSet?.revisionHistory?.find((entry) => entry.version === store.viewingRevisionVersion) ?? null)
  : null)
const latestPreviousRevision = computed(() => {
  const history = store.currentSet?.revisionHistory
  return history?.length ? history[history.length - 1] : null
})
const questions = computed(() => viewingRevision.value ? viewingRevision.value.questions : (store.currentSet?.questions ?? []))

async function rollbackToVersion(version: number) {
  store.error = ''
  aiActionNote.value = ''
  try {
    const restored = await store.rollbackStudySetVersion(version)
    aiActionNote.value = `已回退至 v${version}，生成新版本 v${restored.bankVersion ?? 1}。`
  } catch (cause) {
    store.error = cause instanceof Error ? cause.message : '回退版本失败'
  }
}
const missingPassageIds = computed(() => new Set(
  questions.value.filter((question) => needsReadingPassage(question, store.currentSet?.origin)).map((question) => question.id),
))
const pendingMath = computed(() => questions.value.filter(q => !q.ignored && hasPendingWordMath(q)))
const pendingMathIds = computed(() => new Set(pendingMath.value.map(q => q.id)))
const pendingReview = computed(() => questions.value.filter((question) =>
  !question.ignored && (question.answerNeedsReview || question.optionNeedsReview || question.suggestedType
    || question.ocrReviewState === 'needs_review' || question.verification?.status === 'needs_review'
    || pendingMathIds.value.has(question.id) || missingPassageIds.value.has(question.id) || isCodeReferenceOnly(question)),
))
const verificationStats = computed(() => {
  let verified = 0
  let autoFixed = 0
  let basicChecked = 0
  let needsReview = 0
  for (const q of questions.value) {
    if (q.ignored) continue
    if (pendingMathIds.value.has(q.id) || isCodeReferenceOnly(q)) needsReview += 1
    else if (q.verification?.status === 'verified') verified += 1
    else if (q.verification?.status === 'auto_fixed') autoFixed += 1
    else if (q.verification?.status === 'basic_checked') basicChecked += 1
    else if (q.verification?.status === 'needs_review') needsReview += 1
  }
  return { total: verified + autoFixed + basicChecked + needsReview, verified, autoFixed, basicChecked, needsReview }
})
const secondaryBannerCount = computed(() => Number(showProgress.value)
  + Number(Boolean(ocrProgressText.value))
  + Number(Boolean(typeReviewText.value))
  + Number(Boolean(store.importing && store.aiJob))
  + Number(Boolean(store.browserOcrMessage))
  + Number(Boolean(pendingMath.value.length))
  + Number(Boolean(formulaReport.value))
  + Number(Boolean(aiActionNote.value)))
const showBannerDetails = ref(false)
const showPage = ref(false)
function togglePage() {
  showPage.value = !showPage.value
  previewFilter.value = showPage.value ? 'current' : 'all'
}
// A phone names what waits in the line under the title and in the list; it has no room to say it again.
const hasPrimaryTriageBanner = computed(() => !narrow.value && needsReviewCount.value > 0 && !clean.value.length && previewFilter.value !== 'needs_review')
const showProgress = computed(() => Boolean(store.currentSet && progress.value?.total && (!narrow.value || isBackfillingAnswers.value
  || progress.value.canRetry || publicBatches.value || store.publicRepairNotes[store.currentSet.id])))
const typeReviewText = computed(() => {
  const review = store.currentSet?.typeReview
  if (!review || narrow.value && !review.interrupted) return ''
  if (review.interrupted) return `AI 题型复核中断（已检查 ${review.reviewed}/${review.total} 题）。可继续使用已整理的题库。`
  return `AI 题型复核已完成，${review.classified}/${review.total} 题给出明确分类。`
})
const ocrPages = computed(() => store.currentSet?.ocr?.pages ?? [])
const progress = computed(() => store.currentSet && explanationSummary(store.currentSet))
const currentPageQuestions = computed(() => questions.value.filter((question) => question.visual?.pageNumber === selectedPageNumber.value))
const questionsByStatus = computed(() => {
  let items = questions.value

  if (previewFilter.value === 'current' && ocrPages.value.length) {
    items = currentPageQuestions.value.filter((question) => !question.ignored)
  } else if (previewFilter.value === 'blocked') {
    items = progress.value?.blocked ?? []
  } else if (previewFilter.value === 'needs_review') {
    items = pendingReview.value
  } else if (previewFilter.value === 'ignored') {
    items = questions.value.filter((question) => question.ignored || question.ocrReviewState === 'ignored')
  } else {
    items = questions.value.filter((question) => !question.ignored)
  }

  if (missingOnly.value) {
    items = items.filter((question) => !question.answer.trim())
  }

  return items
})

function sectionForQuestion(question: ParsedQuestion): string {
  return question.sourceSection || visualQuestionTypeLabel(question)
}

const sourceSections = computed(() => {
  if (!questions.value.some((question) => question.sourceSection)) return []
  const counts = new Map(questions.value.map((question) => [sectionForQuestion(question), 0]))
  for (const question of questionsByStatus.value) {
    const section = sectionForQuestion(question)
    counts.set(section, (counts.get(section) ?? 0) + 1)
  }
  return [...counts].map(([label, count]) => ({ label, count }))
})
const sectionOptions = computed(() => [{ value: '', label: '全部题型' }, ...sourceSections.value.map(({ label, count }) => ({ value: label, label: `${label} ${count}` }))])
const visibleQuestions = computed(() => {
  const section = selectedSourceSection.value
  if (!section || !sourceSections.value.some(({ label }) => label === section)) return questionsByStatus.value
  return questionsByStatus.value.filter((question) => sectionForQuestion(question) === section)
})
const selectedVisibleIndex = computed(() => visibleQuestions.value.findIndex((q) => q.id === selectedQuestionId.value))
const currentPositionLabel = computed(() => {
  if (!visibleQuestions.value.length) return '00 / 00'
  const idx = selectedVisibleIndex.value >= 0 ? selectedVisibleIndex.value : 0
  return `${idx + 1} / ${visibleQuestions.value.length}`
})

watch(() => progress.value?.blocked.length, (count) => {
  if (!count && previewFilter.value === 'blocked') previewFilter.value = 'all'
})
const publicPlan = computed(() => publicStudyMode() && store.currentSet ? repairPlan(store.currentSet) : [])
const publicBatches = computed(() => publicPlan.value.length)
const savingForRepair = ref(false)
async function repairBank(id: string) {
  if (!publicStudySignedIn()) return requestStudyLogin()
  if (savingForRepair.value || store.currentSet?.id !== id || store.publicRepairQueue.some(item => item.id === id)) return
  savingForRepair.value = true
  try {
    await store.saveCurrentSet()
    if (store.currentSet?.id === id && publicStudySignedIn() && store.answerBackfillBankId !== id) {
      store.publicRepairQueue.push({ id, explicit: true })
    }
  } catch {
    store.publicRepairNotes[id] = '保存修改失败，未开始 AI 修复。请检查浏览器存储空间。'
  } finally {
    savingForRepair.value = false
  }
}

const canRequestSuggestion = computed(() => progress.value?.blocked.some(q => needsAnswerSuggestion(q, store.currentSet?.origin)))
const isBackfillingAnswers = computed(() => Boolean(store.currentSet?.id && store.answerBackfillBankId === store.currentSet.id))

const lowConfidenceCount = computed(() => questions.value.filter((question) => question.confidence < 0.65 && !question.ignored).length)
const missingAnswerCount = computed(() => questions.value.filter((question) => !question.answer.trim() && !question.ignored).length)
const ignoredCount = computed(() => questions.value.filter((question) => question.ignored).length)
const needsReviewCount = computed(() => pendingReview.value.length)
const unclear = computed(() => needsReviewCount.value - clean.value.length)
const gathering = computed(() => Boolean(store.knowledgeRun && store.knowledgeRun.id === store.currentSet?.id))
const hasOcrPreview = computed(() => Boolean(ocrPages.value.length))
const ocrProgressText = computed(() => {
  const ocr = store.currentSet?.ocr
  if (!ocr?.status) return ''
  const current = ocr.processedPages ?? 0
  const total = ocr.totalPages ?? ocr.pages.length
  if (ocr.status === 'failed') return `OCR 扫描失败：${ocr.error || '请检查本地 OCR 引擎'}`
  if (ocr.status === 'complete') return narrow.value ? '' : `OCR 扫描完成：${total}/${total} 页`
  return narrow.value ? `正在识别 ${current}/${total} 页，认出的题会陆续出现` : `OCR 后台扫描中：${current}/${total} 页，已识别的题目会按页追加到右侧`
})

watch(
  ocrPages,
  (pages) => {
    if (!pages.length) return
    if (!pages.some((page) => page.pageNumber === selectedPageNumber.value)) {
      selectedPageNumber.value = pages[0].pageNumber
    }
  },
  { immediate: true },
)

watch(() => store.currentSet?.id, () => {
  selectedSourceSection.value = ''
  if (previewFilter.value === 'blocked') previewFilter.value = 'all'
  formulaReport.value = null
})

watch(
  visibleQuestions,
  (items) => {
    if (!items.length) {
      selectedQuestionId.value = ''
      return
    }

    if (!items.some((question) => question.id === selectedQuestionId.value)) {
      // An open question fills a phone: one opens by itself when the doubtful ones are gone through, or when it is the only one.
      if (narrow.value && previewFilter.value !== 'needs_review' && items.length > 1) selectedQuestionId.value = ''
      else selectQuestion(items[0])
    }
  },
  { immediate: true },
)

function selectQuestion(question: ParsedQuestion | string, scroll = false) {
  const item = typeof question === 'string'
    ? questions.value.find((candidate) => candidate.id === question)
    : question
  if (!item) return
  selectedQuestionId.value = item.id
  if (item.visual?.pageNumber) {
    selectedPageNumber.value = item.visual.pageNumber
  }
  // On a phone the chosen question opens and the last one closes: only then is the place right.
  if (!scroll) return
  if (narrow.value) void bringUp(`preview-q-${item.id}`)
  else document.getElementById(`preview-q-${item.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

watch(() => store.focusPreviewQuestionId, id => {
  if (!id) return
  store.focusPreviewQuestionId = null
  void showSourceQuestion(id)
}, { immediate: true })

/** On a phone the questions are a list; the one that is chosen opens. */
function openLine(question: ParsedQuestion) {
  if (selectedQuestionId.value !== question.id) return selectQuestion(question, true)
  selectedQuestionId.value = ''
}
async function checkEach() {
  previewFilter.value = 'needs_review'
  if (!narrow.value) return
  await nextTick()
  if (visibleQuestions.value[0]) selectQuestion(visibleQuestions.value[0], true)
}
const waits = computed(() => new Set(pendingReview.value.map((question) => question.id)))

function stepVisible(delta: number) {
  if (!visibleQuestions.value.length) return
  const base = selectedVisibleIndex.value >= 0 ? selectedVisibleIndex.value : 0
  const nextIdx = Math.min(visibleQuestions.value.length - 1, Math.max(0, base + delta))
  const target = visibleQuestions.value[nextIdx]
  if (target) selectQuestion(target, true)
}

function jumpToNumber() {
  const targetNum = Number(jumpInput.value)
  if (!Number.isInteger(targetNum) || targetNum < 1) return
  const byDisplayIndex = visibleQuestions.value.find((q) => questionIndex(q) + 1 === targetNum)
  const target = byDisplayIndex ?? visibleQuestions.value[Math.min(visibleQuestions.value.length, targetNum) - 1]
  if (target) {
    selectQuestion(target, true)
    jumpInput.value = ''
  }
}

watch(selectedQuestionId, async (id) => {
  if (!id) return
  await nextTick()
  const track = jumpTrackRef.value
  const activeBtn = track?.querySelector<HTMLElement>(`[data-jump-id="${CSS.escape(id)}"]`)
  if (track && activeBtn) centerInTrack(track, activeBtn)
})

/** Bring the active number into the jump bar by scrolling the bar itself. scrollIntoView would also
 *  scroll the page, and in Chromium that cancels the smooth scroll to the chosen question: the bar
 *  showed "125 / 351" while the list stayed on question 01. */
function centerInTrack(track: HTMLElement, button: HTMLElement) {
  const trackBox = track.getBoundingClientRect()
  const buttonBox = button.getBoundingClientRect()
  const left = track.scrollLeft + (buttonBox.left - trackBox.left) - (trackBox.width - buttonBox.width) / 2
  track.scrollTo({ left: Math.max(0, left), behavior: 'smooth' })
}

function selectPage(pageNumber: number) {
  selectedPageNumber.value = pageNumber
  previewFilter.value = 'current'
}

function addManualBox(pageNumber: number, box: OcrBox) {
  const id = store.addManualQuestionBox(pageNumber, box)
  if (id) {
    previewFilter.value = 'current'
    selectQuestion(id)
  }
}

function onDragStart(id: string, event: DragEvent) {
  draggedQuestionId.value = id
  event.dataTransfer?.setData('text/plain', id)
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}

function onDrop(targetId: string) {
  if (!draggedQuestionId.value) return
  const targetIndex = questions.value.findIndex((question) => question.id === targetId)
  if (targetIndex >= 0) store.moveQuestion(draggedQuestionId.value, targetIndex)
  draggedQuestionId.value = ''
}

function questionIndex(question: ParsedQuestion): number {
  return Math.max(0, questions.value.findIndex((item) => item.id === question.id))
}

const missingTypeOptions = [{ value: 'short', label: '简答题' }, { value: 'blank', label: '填空题' }, { value: 'choice', label: '选择题' }] as const
</script>

<template>
  <section v-if="inspecting && store.currentSet?.aiOrganization" class="bank-page">
    <header class="page-head"><div><h1>文档检查</h1><p class="muted">{{ store.currentSet.sourceFile }}</p></div></header>
    <ImportOrganizationStatus :organization="store.currentSet.aiOrganization" :inspected-document="store.currentSet.inspectedDocument"
      @retry="store.currentSet && store.retryAiOrganization(store.currentSet.id)" />
  </section>
  <section v-else class="bank-page" :class="{ 'bank-page--ocr': hasOcrPreview }">
    <header class="page-head" :class="{ 'bank-head': narrow }">
      <div class="page-head__left">
        <button v-if="!narrow" type="button" class="btn-outline back-pill" @click="store.openLibrary()">
          <ArrowLeft :size="15" /> 返回题库
        </button>
        <div>
          <h1>{{ narrow && store.currentSet ? store.currentSet.title : '题库' }}</h1>
          <p v-if="narrow" class="muted">
            {{ questions.length }} 道题<template v-if="viewingRevision"> · v{{ viewingRevision.version }}</template>
            <template v-if="needsReviewCount"> · <span class="text-alert">{{ needsReviewCount }} 道待确认</span></template>
            <template v-if="missingAnswerCount"> · {{ missingAnswerCount }} 道缺答案</template>
            <span v-if="store.currentSet && store.bankSyncNotes[store.currentSet.id]" role="status"> · {{ store.bankSyncNotes[store.currentSet.id] }}</span>
          </p>
          <p v-else class="muted">
            {{ store.currentSet?.sourceFile }} · {{ questions.length }} 题 · 启用 {{ store.enabledQuestions.length }}
            <template v-if="(store.currentSet?.bankVersion ?? 1) > 1"> · v{{ viewingRevision ? viewingRevision.version : store.currentSet?.bankVersion }}</template>
            <span v-if="store.currentSet && store.bankSyncNotes[store.currentSet.id]" role="status"> · {{ store.bankSyncNotes[store.currentSet.id] }}</span>
            <template v-if="verificationStats.total">
              · 已验证 {{ verificationStats.verified }}
              <template v-if="verificationStats.autoFixed"> · 自动修正 {{ verificationStats.autoFixed }}</template>
            </template>
            <template v-if="needsReviewCount"> · <span class="text-alert">{{ needsReviewCount }} 题待确认</span></template>
            <template v-if="missingAnswerCount"> · {{ missingAnswerCount }} 题缺答案</template>
          </p>
        </div>
      </div>
      <template v-if="narrow">
        <MoreMenu v-slot="{ close }" label="整理题库">
          <button v-if="!viewingRevision && clean.length && !store.enabledQuestions.length" type="button" @click="savePreview(false)"><Save :size="16" />保存</button>
          <KnowledgeAction v-if="!store.hasKnowledge && publicStudyMode() && !gathering" />
          <button v-else-if="!store.hasKnowledge && !publicStudyMode()" type="button" :disabled="store.importing || !store.enabledQuestions.length" @click="store.deriveKnowledge()"><Network :size="16" />归纳知识点</button>
          <button type="button" :disabled="!questions.length" @click="checkFormulas"><CheckCircle2 :size="16" />校验公式</button>
          <button type="button" :disabled="!questions.length && !store.hasKnowledge" @click="exportCurrentBank"><Download :size="16" />导出题库</button>
          <template v-if="!viewingRevision">
            <button type="button" @click="store.setAllQuestionsEnabled(true)"><ToggleRight :size="16" />全部启用</button>
            <button v-if="lowConfidenceCount" type="button" @click="store.disableLowConfidence()"><EyeOff :size="16" />忽略低置信度的 {{ lowConfidenceCount }} 题</button>
            <template v-if="hasOcrPreview">
              <button type="button" @click="store.setPageIgnored(selectedPageNumber, true)"><EyeOff :size="16" />忽略第 {{ selectedPageNumber }} 页</button>
              <button type="button" @click="store.setPageIgnored(selectedPageNumber, false)"><RotateCcw :size="16" />恢复第 {{ selectedPageNumber }} 页</button>
            </template>
            <button v-if="latestPreviousRevision" type="button" @click="rollbackToVersion(latestPreviousRevision.version)"><Undo2 :size="16" />回退至 v{{ latestPreviousRevision.version }}</button>
            <div v-if="missingAnswerCount" class="menu-field">
              <span>缺答案的题改成</span>
              <StudyFilter compact label="缺答案的题改成" placeholder="选择题型" model-value="" :options="missingTypeOptions"
                @update:model-value="value => { if (value) store.setMissingAnswerType(value); close() }" />
            </div>
          </template>
        </MoreMenu>
        <div v-if="!viewingRevision && (store.enabledQuestions.length || !clean.length)" class="page-head__actions bank-actions">
          <button type="button" class="btn-dark" :disabled="!store.enabledQuestions.length" @click="savePreview(true)">保存并练习 <ArrowRight :size="16" /></button>
          <button type="button" class="btn-outline" @click="savePreview(false)">保存</button>
        </div>
      </template>
      <div v-else class="page-head__actions">
        <KnowledgeAction v-if="!store.hasKnowledge && publicStudyMode()" />
        <button v-else-if="!store.hasKnowledge" type="button" class="btn-outline" :disabled="store.importing || !store.enabledQuestions.length" title="让 Agent 把这些题归入知识点，生成图谱和背诵卡" @click="store.deriveKnowledge()">
          <Network :size="16" /> {{ store.importing ? '归纳中…' : '归纳知识点' }}
        </button>
        <button type="button" class="btn-outline" :disabled="!questions.length" title="用 KaTeX 批量校验全库公式语法" @click="checkFormulas">
          <CheckCircle2 :size="16" /> 校验公式
        </button>
        <button type="button" class="btn-outline" :disabled="!questions.length && !store.hasKnowledge" title="导出完整题库包 (.frameseek.json)" @click="exportCurrentBank">
          <Download :size="16" /> 导出题库
        </button>
        <BackupBank v-if="store.currentSet" :set="store.currentSet" :disabled="store.importing || store.submitting || (!questions.length && !store.hasKnowledge)" @error="aiActionNote = $event" />
        <div v-if="!viewingRevision" class="menu-wrap">
          <button type="button" class="btn-outline" :aria-expanded="showSettings" @click="showSettings = !showSettings"><SlidersHorizontal :size="16" /> 批量</button>
          <div v-if="showSettings" class="menu card">
            <button type="button" @click="store.setAllQuestionsEnabled(true); showSettings = false">全部启用</button>
            <button type="button" @click="store.disableLowConfidence(); showSettings = false">忽略低置信度的 {{ lowConfidenceCount }} 题</button>
            <template v-if="hasOcrPreview">
              <button type="button" @click="store.setPageIgnored(selectedPageNumber, true); showSettings = false">忽略第 {{ selectedPageNumber }} 页</button>
              <button type="button" @click="store.setPageIgnored(selectedPageNumber, false); showSettings = false">恢复第 {{ selectedPageNumber }} 页</button>
            </template>
            <button v-if="latestPreviousRevision && !viewingRevision" type="button" @click="rollbackToVersion(latestPreviousRevision.version); showSettings = false">回退至 v{{ latestPreviousRevision.version }}</button>
            <div class="menu-field">
              <span>缺答案的题改成</span>
              <StudyFilter compact label="缺答案的题改成" placeholder="选择题型" model-value="" :options="missingTypeOptions"
                @update:model-value="value => value && store.setMissingAnswerType(value)" />
            </div>
          </div>
        </div>
        <button v-if="!viewingRevision" type="button" class="btn-outline" @click="savePreview(false)"><Save :size="16" /> 保存</button>
        <button v-if="!viewingRevision" type="button" class="btn-dark" :disabled="!store.enabledQuestions.length" @click="savePreview(true)">保存并练习 <ArrowRight :size="16" /></button>
      </div>
    </header>

    <p v-if="store.error" class="banner banner--error" role="alert">{{ store.error }}</p>
    <KnowledgeAction v-if="narrow && gathering" />
    <ImportNotices v-if="narrow" class="bank-notices" :warnings="store.currentSet?.importWarnings" />
    <section v-if="clean.length" class="plate ink confirm-plate" aria-label="确认识别结果">
      <h2 class="plate__title pixel">{{ store.enabledQuestions.length ? `还有 ${clean.length} 道题没确认` : `识别出 ${clean.length + unclear} 道题` }}</h2>
      <p class="muted small"><template v-if="!store.enabledQuestions.length || !unclear">{{ clean.length }} 道看得清楚，可以直接练</template><template v-if="unclear"><template v-if="!store.enabledQuestions.length">。</template>{{ unclear }} 道有疑点，留在「待确认」里</template></p>
      <div class="plate__actions">
        <button type="button" class="btn-dark" @click="confirmClean">{{ store.enabledQuestions.length ? `全部确认（${clean.length} 道）` : '确认并开始练习' }}</button>
        <button v-if="previewFilter !== 'needs_review'" type="button" class="btn-outline" @click="checkEach">逐题核对</button>
      </div>
    </section>
    <div v-if="viewingRevision" class="banner banner--triage" role="status">
      <span>
        <strong>正在查看历史版本 v{{ viewingRevision.version }}</strong>
        · 当前最新为 v{{ store.currentSet?.bankVersion ?? 1 }}
      </span>
      <div class="banner__actions">
        <button type="button" class="btn-outline btn-sm" @click="rollbackToVersion(viewingRevision.version)">恢复为最新版本</button>
        <button type="button" class="btn-ghost btn-sm" @click="store.viewingRevisionVersion = null">返回最新版 v{{ store.currentSet?.bankVersion ?? 1 }}</button>
      </div>
    </div>
    <div v-if="hasPrimaryTriageBanner || store.currentSet?.aiOrganization || secondaryBannerCount > 0" class="banners">
      <ImportOrganizationStatus
        v-if="store.currentSet?.aiOrganization"
        :organization="store.currentSet.aiOrganization" :inspected-document="store.currentSet.inspectedDocument"
        @retry="store.currentSet && store.retryAiOrganization(store.currentSet.id)"
      />
      <div v-if="hasPrimaryTriageBanner" class="banner banner--triage" role="status">
        <span>
          <strong>{{ needsReviewCount }} 题待确认</strong>
          <template v-if="store.enabledQuestions.length"> · 其余 {{ store.enabledQuestions.length }} 题已可直接练习</template>
        </span>
        <div class="banner__actions">
          <button v-if="progress?.blocked.length" type="button" class="btn-outline btn-sm"
            :aria-pressed="previewFilter === 'blocked'" @click="toggleBlocked">
            {{ previewFilter === 'blocked' ? '返回全部题目' : '查看 ' + progress.blocked.length + ' 道待核对题' }}
          </button>
          <button v-else type="button" class="btn-outline btn-sm" @click="previewFilter = 'needs_review'">集中确认 {{ needsReviewCount }} 题 →</button>
          <button v-if="secondaryBannerCount > 0" type="button" class="btn-ghost btn-sm" :aria-expanded="showBannerDetails" @click="showBannerDetails = !showBannerDetails">
            {{ showBannerDetails ? '收起处理详情' : `处理详情（${secondaryBannerCount}）` }}
          </button>
        </div>
      </div>
      <template v-if="!hasPrimaryTriageBanner || showBannerDetails">
      <div v-if="pendingMath.length" class="banner banner--error" role="status">
        <button type="button" class="btn-ghost" @click="showPendingMath">
          第 {{ questionIndex(pendingMath[0]) + 1 }} 题{{ pendingMath.length > 1 ? '等 ' + pendingMath.length + ' 题' : '' }}有 Word 公式待核对
        </button>
        已保留可读字符，请对照原件确认公式结构。
      </div>
      <div v-if="formulaReport" class="banner" :class="{ 'banner--error': formulaReport.issues.length > 0 }" role="status">
        <template v-if="!formulaReport.issues.length">
          <CheckCircle2 :size="15" /> 已校验 {{ formulaReport.checked }} 题，识别出的 {{ formulaReport.formulaFields }} 个公式字段全部通过 KaTeX 语法检查。{{ pendingMath.length ? '待核对的 Word 公式未计入。' : '' }}
        </template>
        <div v-else class="formula-report-list">
          <strong>发现 {{ formulaReport.issues.length }} 处公式语法问题（共校验 {{ formulaReport.checked }} 题）：</strong>
          <ul>
            <li v-for="(issue, idx) in formulaReport.issues" :key="`${issue.questionId}-${idx}`">
              <button type="button" class="btn-ghost" @click="selectQuestion(issue.questionId, true)">
                第 {{ issue.questionIndex + 1 }} 题 · {{ issue.field }}
              </button>
              ：{{ issue.message }}
            </li>
          </ul>
        </div>
      </div>
      <p v-if="aiActionNote" class="banner" role="status"><Sparkles :size="15" /> {{ aiActionNote }}</p>
      <div v-if="showProgress && progress && store.currentSet" class="banner" role="status">
        <Loader2 v-if="isBackfillingAnswers" :size="15" class="spin" />
        <strong>解析 {{ progress.done }} / {{ progress.total }}</strong>
        <span v-if="progress.done < progress.total">{{ isBackfillingAnswers ? '后台补写中，可先练习' : progress.canRetry ? '部分解析缺失或不完整' : '剩余题目需先核对' }}</span>
        <small v-if="progress.reasons">{{ progress.reasons }}</small>
        <button v-if="isBackfillingAnswers" type="button" class="btn-outline btn-sm" @click="publicStudyMode() ? pausePublicRepair(store.currentSet.id) : cancelExplanations(store.currentSet.id)">暂停补写</button>
        <button v-else-if="publicBatches" :disabled="savingForRepair || store.publicRepairQueue.some(item => item.id === store.currentSet?.id)" type="button" class="btn-outline btn-sm" @click="repairBank(store.currentSet.id)">
          {{ publicStudySignedIn() ? 'AI 修复缺项（' + publicBatches + ' 批）' : '登录使用 AI 修复' }}
        </button>
        <small v-if="!isBackfillingAnswers && publicPlan.some(batch => batch.kind === 'figure')">修复含图题会将对应题图发送给站点 AI。</small>
        <small v-if="publicStudyMode() && store.publicRepairNotes[store.currentSet.id]">{{ store.publicRepairNotes[store.currentSet.id] }}</small>
        <button v-if="!isBackfillingAnswers && !publicStudyMode() && !store.currentSet.aiReviewDisabled && (progress.canRetry || canRequestSuggestion)"
          type="button" class="btn-outline btn-sm" @click="retryExplanations(store.currentSet.id)">
          {{ progress.canRetry ? '继续补写缺失解析' : '请求答案建议' }}
        </button>
        <button v-if="progress.blocked.length" type="button" class="btn-outline btn-sm"
          :aria-pressed="previewFilter === 'blocked'" @click="toggleBlocked">
          {{ previewFilter === 'blocked' ? '返回全部题目' : '查看 ' + progress.blocked.length + ' 道待核对题' }}
        </button>
      </div>
      <p v-if="store.importing && store.aiJob" class="banner" role="status"><Loader2 :size="15" class="spin" /> {{ store.aiJob.stage }}</p>
      <p v-if="ocrProgressText" class="banner" :class="{ 'banner--error': store.currentSet?.ocr?.status === 'failed' }">{{ ocrProgressText }}</p>
      <p v-if="typeReviewText" class="banner" role="status">{{ typeReviewText }}</p>
      <p v-if="store.browserOcrMessage" class="banner">
        {{ store.browserOcrMessage }}
        <button v-if="store.browserOcrDraft" type="button" class="btn-ghost" @click="store.adoptBrowserOcrDraft">采用浏览器结果</button>
      </p>
      </template>
    </div>

    <BatchConflictCard v-if="!viewingRevision" :questions="questions" @inspect="showSourceQuestion" />

    <BankSourceRecheck v-if="!viewingRevision && store.currentSet && (store.currentSet.sourceAssetId || !narrow && !store.currentSet.bankSync) && /\.docx?$/i.test(store.currentSet.sourceFile)"
      :key="store.currentSet.id" @inspect="showSourceQuestion" />
    <div class="bank-toolbar">
      <div class="segmented">
        <button v-if="hasOcrPreview && (!narrow || showPage || previewFilter === 'current')" type="button" :class="{ active: previewFilter === 'current' }" :aria-pressed="previewFilter === 'current'" @click="previewFilter = 'current'">本页 {{ currentPageQuestions.filter((item) => !item.ignored).length }}</button>
        <button type="button" :class="{ active: previewFilter === 'all' || (previewFilter === 'current' && !hasOcrPreview) }" :aria-pressed="previewFilter === 'all' || (previewFilter === 'current' && !hasOcrPreview)" @click="previewFilter = 'all'">全部 {{ questions.filter((item) => !item.ignored).length }}</button>
        <button v-if="!narrow || needsReviewCount || previewFilter === 'needs_review'" type="button" :class="{ active: previewFilter === 'needs_review' }" :aria-pressed="previewFilter === 'needs_review'" @click="previewFilter = 'needs_review'">待确认 {{ needsReviewCount }}</button>
        <button v-if="!narrow || ignoredCount || previewFilter === 'ignored'" type="button" :class="{ active: previewFilter === 'ignored' }" :aria-pressed="previewFilter === 'ignored'" @click="previewFilter = 'ignored'">已忽略 {{ ignoredCount }}</button>
      </div>
      <button v-if="narrow && hasOcrPreview" type="button" class="chip bank-toolbar__page" :aria-expanded="showPage" @click="togglePage">对照原页<ChevronDown :size="15" aria-hidden="true" /></button>
      <button v-if="!narrow || missingAnswerCount" type="button" class="chip" :aria-pressed="missingOnly" :disabled="!missingAnswerCount" @click="missingOnly = !missingOnly">{{ narrow ? '缺答案' : '只看缺答案' }} {{ missingAnswerCount }}</button>
      <StudyFilter v-if="narrow && sourceSections.length > 1" v-model="selectedSourceSection" compact label="按原文题型筛选" :options="sectionOptions" />
    </div>

    <div v-if="!narrow && sourceSections.length" class="source-section-filter" role="group" aria-label="按原文题型筛选">
      <span class="source-section-filter__label">原文题型</span>
      <button type="button" :aria-pressed="!selectedSourceSection" @click="selectedSourceSection = ''">全部题型</button>
      <button
        v-for="{ label, count } in sourceSections"
        :key="label"
        type="button"
        :aria-pressed="selectedSourceSection === label"
        @click="selectedSourceSection = label"
      >{{ label }} <span class="source-section-filter__count">{{ count }}</span></button>
    </div>

    <div v-if="!narrow && visibleQuestions.length > 3" class="question-jump-bar" role="navigation" aria-label="快速跳转题目">
      <div class="question-jump-bar__meta">
        <span class="question-jump-bar__label">快速跳转</span>
        <span class="question-jump-bar__counter">{{ currentPositionLabel }}</span>
      </div>
      <div ref="jumpTrackRef" class="question-jump-bar__track">
        <button
          v-for="question in visibleQuestions"
          :key="question.id"
          type="button"
          class="question-jump-bar__item"
          :class="{ active: selectedQuestionId === question.id }"
          :data-jump-id="question.id"
          @click="selectQuestion(question, true)"
        >{{ questionIndex(question) + 1 }}</button>
      </div>
      <div class="question-jump-bar__controls">
        <button type="button" class="question-jump-bar__step" aria-label="上一题" :disabled="selectedVisibleIndex <= 0" @click="stepVisible(-1)">‹</button>
        <button type="button" class="question-jump-bar__step" aria-label="下一题" :disabled="selectedVisibleIndex >= visibleQuestions.length - 1" @click="stepVisible(1)">›</button>
        <form v-if="visibleQuestions.length > 10" class="question-jump-bar__direct" @submit.prevent="jumpToNumber">
          <input
            v-model="jumpInput"
            type="number"
            inputmode="numeric"
            :min="1"
            :max="questions.length"
            placeholder="题号"
            aria-label="输入题号跳转"
          />
        </form>
      </div>
    </div>

    <div class="bank-body">
      <aside v-if="store.currentSet?.ocr && hasOcrPreview && (!narrow || showPage)" class="bank-inspector">
        <OcrPageInspector
          :pages="ocrPages"
          :questions="questions"
          :asset-urls="store.assetUrls"
          :selected-question-id="selectedQuestionId"
          :active-page-number="selectedPageNumber"
          :show-ignored="previewFilter === 'ignored'"
          @select="selectQuestion"
          @page="selectPage"
          @update-box="guardedUpdateVisual"
          @ignore-question="guardedSetQuestionIgnored"
          @ignore-page="guardedSetPageIgnored"
          @rescan-page="guardedRescanPage"
          @add-box="guardedAddManualBox"
        />
      </aside>

      <div class="bank-list">
        <div
          v-for="question in visibleQuestions"
          :id="`preview-q-${question.id}`"
          :key="question.id"
          class="question-editor-row"
          :class="{ dragging: draggedQuestionId === question.id }"
          :draggable="!viewingRevision && !narrow"
          @click="!narrow && selectQuestion(question)"
          @focusin="!narrow && selectQuestion(question)"
          @dragstart="!viewingRevision && onDragStart(question.id, $event)"
          @dragend="draggedQuestionId = ''"
          @dragover.prevent
          @drop="!viewingRevision && onDrop(question.id)"
        >
          <QuestionLine v-if="narrow" :number="questionIndex(question) + 1" :text="question.stem || visualQuestionTypeLabel(question)"
            :note="waits.has(question.id) ? '待确认' : ''" alert :open="selectedQuestionId === question.id" @toggle="openLine(question)" />
          <QuestionEditor
            v-if="!narrow || selectedQuestionId === question.id"
            :question="question"
            :index="questionIndex(question)"
            :selected="selectedQuestionId === question.id"
            :asset-url="question.visual ? store.assetUrls[question.visual.assetId] : undefined"
            :figure-urls="store.assetUrls"
            :passage-missing="missingPassageIds.has(question.id)"
            :can-merge-next="!viewingRevision && questionIndex(question) < questions.length - 1"
            :phone="narrow"
            :ai-explaining="aiExplainingId === question.id"
            :hide-regenerate="publicStudyMode() || Boolean(viewingRevision)"
            @patch="guardedUpdateQuestion"
            :ocr-block="question.ocrReviewState === 'needs_review' ? store.ocrConfirmationBlock(question) : ''"
            @confirm-ocr="guardedConfirmOcr"
            @confirm-answer="guardedConfirmAnswer"
            @option="guardedUpdateOption"
            @add-option="guardedAddOption"
            @remove-option="guardedRemoveOption"
            @split="guardedSplitQuestion"
            @merge-next="guardedMergeWithNext"
            @ignore="guardedSetQuestionIgnored"
            @ai-explain="!viewingRevision && generateExplanation(question)"
            @ai-regenerate="(autoSubmit) => !viewingRevision && requestRegenerate(question, Boolean(autoSubmit))"
          />
        </div>

        <div v-if="!store.currentSet" class="empty-panel card">
          <p>还没有打开任何资料。</p>
          <button class="btn-dark" type="button" @click="store.goTo(0)">去上传</button>
        </div>
        <p v-else-if="!visibleQuestions.length" class="empty-panel muted">
          {{ store.currentSet.ocr?.status === 'processing' ? 'OCR 还在逐页识别，识别出的题会出现在这里。' : '这个筛选下没有题目。' }}
        </p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.page-head__left { display: grid; gap: 2px; }
.back-pill { justify-self: start; color: var(--muted); font-size: 14px; font-weight: 400; text-decoration: none; }
.back-pill:hover { color: var(--ink); }
.page-head:not(.bank-head) .page-head__actions { gap: 8px 10px; }
.page-head:not(.bank-head) .page-head__actions :is(.btn-outline, .menu-wrap > .btn-outline, .icon-btn--flat),
.bank-page .banner__actions .btn-outline,
.bank-page .banners .btn-outline {
  height: 36px;
  padding: 0 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  background: var(--float);
  color: var(--ink);
  font-size: 13.5px;
  font-weight: 500;
  text-decoration: none;
}
.page-head:not(.bank-head) .page-head__actions .icon-btn--flat { width: 36px; padding: 0; }
.page-head:not(.bank-head) .page-head__actions :is(.btn-outline, .menu-wrap > .btn-outline, .icon-btn--flat):not(:disabled):hover,
.bank-page .banner__actions .btn-outline:not(:disabled):hover,
.bank-page .banners .btn-outline:not(:disabled):hover {
  border-color: var(--ink);
  background: var(--wash);
}
.bank-page .banners .banner--triage {
  padding: 12px 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--float);
}
.bank-page .banners .banner--triage strong { color: var(--ink); }
.bank-page .banner__actions { gap: 8px 10px; }
.bank-page .banner__actions .btn-ghost {
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  color: var(--muted);
  font-size: 13px;
  text-decoration: none;
}
.bank-page .banner__actions .btn-ghost:not(:disabled):hover { border-color: var(--line-strong); color: var(--ink); background: var(--wash); text-decoration: none; }
.source-section-filter { display: flex; flex-wrap: wrap; align-items: center; gap: 0 20px; border-bottom: 1px solid var(--line); }
.source-section-filter :is(.source-section-filter__label, .source-section-filter__count) { color: var(--faint); font-size: 13px; }
.source-section-filter button { position: relative; min-height: 42px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; }
.source-section-filter button:is(:hover, [aria-pressed='true']) { color: var(--ink); }
.source-section-filter button[aria-pressed='true'] { font-weight: 600; }
.source-section-filter button[aria-pressed='true']::after { content: ''; position: absolute; right: 0; bottom: 0; left: 0; height: var(--stroke); background: var(--ink); }
.question-jump-bar { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 24px; border-bottom: 1px solid var(--line); color: var(--muted); font-size: 14px; font-variant-numeric: tabular-nums; }
.question-jump-bar__meta { display: inline-flex; gap: 12px; white-space: nowrap; }
.question-jump-bar__counter { color: var(--ink); }
.question-jump-bar__track { display: flex; gap: 18px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.question-jump-bar__track::-webkit-scrollbar { display: none; }
.question-jump-bar__item { position: relative; flex: none; min-width: 22px; height: 44px; padding: 0; border: 0; background: none; color: var(--muted); }
.question-jump-bar__item:is(:hover, .active) { color: var(--ink); }
.question-jump-bar__item.active { font-weight: 600; }
.question-jump-bar__item.active::after { content: ''; position: absolute; right: 0; bottom: 0; left: 0; height: var(--stroke); background: var(--ink); }
.question-jump-bar__item:focus-visible { outline-offset: -3px; }
.question-jump-bar__controls { display: inline-flex; align-items: center; gap: 4px; }
.question-jump-bar__step { display: grid; place-items: center; width: 32px; height: 32px; padding: 0 0 2px; border: 0; border-radius: 50%; background: none; font-size: 20px; line-height: 1; }
.question-jump-bar__step:not(:disabled):hover { background: var(--wash); color: var(--ink); }
.question-jump-bar__direct input { width: 52px; min-height: 32px; font-size: 14px; text-align: center; }
.formula-report-list ul { margin: 6px 0 0; padding-left: 18px; }
.confirm-plate { margin-bottom: 28px; }
.confirm-plate .plate__title.plate__title { margin-top: 0; }
@media (max-width: 760px) {
  .bank-page { padding-block: 14px 32px; }
  .bank-page > .page-head { gap: 12px; margin-bottom: 14px; }
  .bank-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; }
  .bank-head > .menu-wrap { margin: -5px -10px 0 0; }
  .bank-head > .bank-actions { grid-column: 1 / -1; }
  .bank-notices { margin: -4px 0 12px; }
  .bank-page > .page-head h1 { display: -webkit-box; overflow: hidden; font-size: 22px; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
  .bank-page > .page-head p { margin-top: 2px; font-size: 13px; }
  .bank-actions { flex-wrap: nowrap; gap: 4px 18px; width: 100%; }
  .bank-actions > .btn-dark { flex: 1; height: 46px; }
  .bank-head :deep(.menu .knowledge-start) { justify-content: flex-start; width: 100%; min-height: 44px; padding: 8px 16px; font-weight: 400; text-align: left; text-decoration: none; }
  .confirm-plate { margin-bottom: 14px; }
  .confirm-plate .plate__actions { padding-top: 14px; }
  .banners { margin-bottom: 4px; }
  .bank-toolbar { flex-wrap: nowrap; gap: 20px; overflow-x: auto; scrollbar-width: none; }
  .bank-toolbar > * { flex: none; }
  .bank-toolbar .segmented { overflow: visible; }
  .bank-toolbar__page { margin-left: auto; }
  .bank-toolbar__page[aria-expanded='true'] svg { rotate: 180deg; }
  .bank-page--ocr .bank-body { gap: 16px; padding-top: 0; }
  .question-editor-row :deep(.question-editor) { padding: 12px 14px 16px; }
  .question-editor-row :deep(.question-editor)::before, .question-editor-row :deep(:is(.confidence, .engine-meta)) { display: none; }
  .question-editor-row { scroll-margin-top: var(--header-height); }
}
</style>
