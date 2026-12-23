<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowLeft, ArrowRight, Check, Eye, HelpCircle, Lightbulb, ListFilter, Loader2, RotateCcw, Sparkles, X } from 'lucide-vue-next'
import StudyFilter from '../components/StudyFilter.vue'
import MathText from '../components/MathText.vue'
import AnswerTextEditor from '../components/AnswerTextEditor.vue'
import { useReviewStore } from '../stores/review'
import { requestAssist } from '../services/assist/answerAssist'
import { previewIntervals } from '../services/knowledge/recall'
import {
  advanceSpiralDeck,
  buildSpiralClozeBlock,
  checkSpiralBlank,
  createSpiralDeck,
  currentSpiralItem,
  knowledgeRecallText,
  selectSpiralBlankTerms,
  spiralBlankHint,
  spiralCounts,
  type SpiralDeckState,
  type SpiralLineSegment,
} from '../services/knowledge/recitation'
import { MASTERY_LABELS } from '../services/knowledge/mastery'
import { modKeyLabel } from '../services/platform'
import type { RecallRating } from '../types'
import { readLocal, writeLocal } from '../services/db/browserStorage'
import type { PracticeItem } from '../services/workbench/history'

const RecallPractice = defineAsyncComponent(() => import('../components/workbench/RecallPractice.vue'))
const modKey = modKeyLabel()

type Mode = 'dynamic' | 'spiral' | 'flash' | 'write'
type Scope = 'due' | 'all'

const store = useReviewStore()
const preference = 'study.recite.mode'
const dynamicItem = ref<PracticeItem>()
const queueVersion = ref(0)
const ratingPending = ref(false)
const scope = ref<Scope>('due')
const scopeOptions = [
  { value: 'due', label: '待复习与新卡' },
  { value: 'all', label: '全部知识点' },
] as const

// Spiral deck state (Eudic-style: flashcard -> 2-3 cards later -> fill-in-the-blank)
const spiralDeck = ref<SpiralDeckState>(createSpiralDeck([]))
const blankInputs = ref<string[]>([])
const blankHintsShown = ref(false)
const clozeChecked = ref(false)
const clozeResults = ref<boolean[]>([])
const blankInputEls = ref<Record<number, HTMLInputElement | null>>({})

// Linear queue state for pure flash / write modes
const linearQueue = ref<string[]>([])
const linearIndex = ref(0)

const revealed = ref(false)
const written = ref('')
const coach = ref('')
const coachLevel = ref(0)
const coachBusy = ref(false)
const coachError = ref('')
const tally = ref<Record<RecallRating, number>>({ again: 0, hard: 0, good: 0, easy: 0 })
let controller: AbortController | undefined

const ratings: { id: RecallRating; label: string; key: string }[] = [
  { id: 'again', label: '忘了', key: '1' },
  { id: 'hard', label: '模糊', key: '2' },
  { id: 'good', label: '记得', key: '3' },
  { id: 'easy', label: '熟练', key: '4' },
]

const modes: { id: Mode; label: string; hint: string }[] = [
  { id: 'dynamic', label: '动态练习', hint: '让 AI 围绕当前知识点出题，作答后核对要点' },
  { id: 'spiral', label: '螺旋记忆', hint: '先认读闪卡，过 2~3 张后自动回环填空巩固' },
  { id: 'flash', label: '闪卡', hint: '看标题主动回忆，再翻面自评' },
  { id: 'write', label: '默写', hint: '完整默写要点，支持 AI 对照批改' },
]
const lastMode = readLocal(preference)
const mode = ref<Mode>(modes.find(entry => entry.id === lastMode)?.id ?? 'dynamic')

const activeSpiralItem = computed(() => (mode.value === 'spiral' ? currentSpiralItem(spiralDeck.value) : null))
const activePointId = computed(() => {
  if (mode.value === 'spiral') return activeSpiralItem.value?.id ?? ''
  return linearQueue.value[linearIndex.value] ?? ''
})
const point = computed(() => store.knowledgePoints.find((item) => item.id === activePointId.value) ?? null)
const mastery = computed(() => (point.value ? store.knowledgeMastery.get(point.value.id) : undefined))
const stat = computed(() => store.knowledgeStats.find((item) => item.knowledgeId === point.value?.id))
const intervals = computed(() => previewIntervals(stat.value))
const recallText = computed(() => (point.value ? knowledgeRecallText(point.value) : ''))
const canCoach = computed(() => store.assist.enabled)

const spiralStats = computed(() => spiralCounts(spiralDeck.value))
const done = computed(() => {
  if (mode.value === 'spiral') {
    return spiralDeck.value.total > 0 && activeSpiralItem.value === null
  }
  return linearQueue.value.length > 0 && linearIndex.value >= linearQueue.value.length
})

const progressMasteredPct = computed(() => {
  if (mode.value === 'spiral') {
    return spiralStats.value.total ? (spiralStats.value.mastered / spiralStats.value.total) * 100 : 0
  }
  return linearQueue.value.length ? (Math.min(linearIndex.value, linearQueue.value.length) / linearQueue.value.length) * 100 : 0
})

const progressLearningPct = computed(() => {
  if (mode.value !== 'spiral' || !spiralStats.value.total) return 0
  return ((spiralStats.value.mastered + spiralStats.value.pendingCloze) / spiralStats.value.total) * 100
})

const clozeBlock = computed(() => (point.value ? buildSpiralClozeBlock(point.value, 3) : { summary: [], bullets: [], answers: [] }))
const highlightTerms = computed(() => (point.value ? selectSpiralBlankTerms(point.value, 3) : []))
const clozeAllCorrect = computed(() => clozeChecked.value && clozeResults.value.length > 0 && clozeResults.value.every(Boolean))

function highlightSegments(line: string): { text: string; key: boolean }[] {
  const terms = highlightTerms.value
  if (!line || !terms.length) return [{ text: line, key: false }]
  const sorted = [...terms].sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const re = new RegExp(`(${sorted.join('|')})`, 'g')
  return line
    .split(re)
    .filter(Boolean)
    .map((part) => ({ text: part, key: terms.includes(part) }))
}

function setBlankRef(idx: number, el: unknown) {
  blankInputEls.value[idx] = el instanceof HTMLInputElement ? el : null
}

async function focusFirstBlank() {
  await nextTick()
  if (mode.value === 'spiral' && activeSpiralItem.value?.stage === 'cloze' && !clozeChecked.value) {
    blankInputEls.value[0]?.focus()
  }
}

const hasMoreDueInCurrentBank = computed(() =>
  Boolean(
    store.dailyTaskQueue?.mode === 'recite'
    && store.currentSet
    && store.dailyTaskQueue.bankIds[0] === store.currentSet.id
    && store.graphMetrics.due > 0,
  ),
)
const remainingDailyBanks = computed(() =>
  (store.dailyTaskQueue?.bankIds ?? []).filter((id) => id !== store.currentSet?.id).length,
)

async function continueDailyRecite() {
  if (hasMoreDueInCurrentBank.value && store.dailyTaskQueue) {
    if (store.graphMetrics.due <= 20) {
      store.dailyTaskQueue.bankIds.shift()
      if (!store.dailyTaskQueue.bankIds.length) store.clearDailyTask()
    }
    buildQueue()
    return
  }
  await store.advanceDailyTask()
}

function buildQueue() {
  // A fresh queue can start on the same point. Retire its pending generation and review too.
  queueVersion.value++
  dynamicItem.value = undefined
  const ordered = store.recitationQueue
  const focus = store.focusKnowledgeId
  let ids = ordered
    .filter((item) => scope.value === 'all' || store.knowledgeMastery.get(item.id)?.due || !store.knowledgeStats.some((s) => s.knowledgeId === item.id))
    .map((item) => item.id)
  if (!ids.length) ids = ordered.map((item) => item.id)
  if (focus) ids = [focus, ...ids.filter((id) => id !== focus)]
  const selected = ids.slice(0, 20)
  spiralDeck.value = createSpiralDeck(selected)
  linearQueue.value = selected
  linearIndex.value = 0
  tally.value = { again: 0, hard: 0, good: 0, easy: 0 }
  resetCard()
}

function resetCard() {
  controller?.abort()
  revealed.value = false
  written.value = ''
  coach.value = ''
  coachLevel.value = 0
  coachError.value = ''
  coachBusy.value = false
  blankHintsShown.value = false
  clozeChecked.value = false
  clozeResults.value = []
  blankInputEls.value = {}
  const count = clozeBlock.value.answers.length
  blankInputs.value = Array.from({ length: count }, () => '')
  void focusFirstBlank()
}

function switchMode(nextMode: Mode) {
  if (mode.value === nextMode || ratingPending.value) return
  mode.value = nextMode
  writeLocal(preference, nextMode)
  resetCard()
  if (nextMode === 'dynamic' && dynamicItem.value?.review) revealed.value = true
}

function reveal() {
  revealed.value = true
}

/** What the closed card asks for. Nothing once it is open, or where the answer is written out instead. */
const prompt = computed(() => {
  if (revealed.value) return ''
  if (mode.value === 'flash') return '先回忆它的定义、适用条件与核心要点，想好后再翻面'
  return mode.value === 'spiral' && activeSpiralItem.value?.stage === 'learn' ? '先在脑中回想该知识点的核心定义、结构与关键表达' : ''
})

// ---------- Spiral Stage 1: Flashcard Recognition ----------
async function onSpiralForgot() {
  if (!point.value) return
  tally.value.again += 1
  await store.rateRecall(point.value.id, 'again')
  spiralDeck.value = advanceSpiralDeck(spiralDeck.value, 'forgot')
  resetCard()
}

function onSpiralRecognized() {
  if (!point.value) return
  // If card somehow has 0 extractable blanks, master it directly; otherwise schedule cloze 3 cards ahead
  if (clozeBlock.value.answers.length === 0) {
    void onSpiralMasterNow('good')
    return
  }
  spiralDeck.value = advanceSpiralDeck(spiralDeck.value, 'recognized', 3)
  resetCard()
}

async function onSpiralMasterNow(rating: RecallRating = 'easy') {
  if (!point.value) return
  tally.value[rating] += 1
  await store.rateRecall(point.value.id, rating)
  spiralDeck.value = advanceSpiralDeck(spiralDeck.value, 'master_now')
  resetCard()
}

// ---------- Spiral Stage 2: Delayed Fill-in-the-Blank ----------
function setBlankValue(idx: number, event: Event) {
  const next = [...blankInputs.value]
  next[idx] = (event.target as HTMLInputElement).value
  blankInputs.value = next
}

function submitClozeCheck() {
  const expected = clozeBlock.value.answers
  if (!expected.length || clozeChecked.value) return
  clozeResults.value = expected.map((ans, i) => checkSpiralBlank(blankInputs.value[i] ?? '', ans))
  clozeChecked.value = true
}

function giveUpCloze() {
  const expected = clozeBlock.value.answers
  if (!expected.length) return
  clozeResults.value = expected.map((ans, i) => checkSpiralBlank(blankInputs.value[i] ?? '', ans))
  if (clozeResults.value.every(Boolean)) {
    // User actually typed them all right
    clozeChecked.value = true
    return
  }
  // Force fail state so expected answers display and card re-queues 2 cards later
  clozeResults.value = expected.map((ans, i) => checkSpiralBlank(blankInputs.value[i] ?? '', ans))
  clozeChecked.value = true
}

async function continueAfterCloze() {
  if (!point.value || !clozeChecked.value) return
  if (clozeAllCorrect.value) {
    const rating: RecallRating = blankHintsShown.value || (activeSpiralItem.value?.attempts ?? 1) > 1 ? 'hard' : 'good'
    tally.value[rating] += 1
    await store.rateRecall(point.value.id, rating)
    spiralDeck.value = advanceSpiralDeck(spiralDeck.value, 'cloze_passed')
  } else {
    tally.value.again += 1
    await store.rateRecall(point.value.id, 'again')
    spiralDeck.value = advanceSpiralDeck(spiralDeck.value, 'cloze_failed')
  }
  resetCard()
}

function onBlankKeydown(idx: number, event: KeyboardEvent) {
  if (event.key === 'Enter') {
    event.preventDefault()
    if (clozeChecked.value) {
      void continueAfterCloze()
      return
    }
    const total = clozeBlock.value.answers.length
    if (idx < total - 1 && !blankInputs.value[idx + 1]?.trim()) {
      blankInputEls.value[idx + 1]?.focus()
      return
    }
    submitClozeCheck()
  }
}

// ---------- Linear Modes (Pure Flash / Write) ----------
async function rateLinear(rating: RecallRating) {
  if (!point.value || !revealed.value || ratingPending.value) return
  ratingPending.value = true
  const id = point.value.id
  try {
    await store.rateRecall(id, rating)
    if (point.value?.id !== id) return
    tally.value[rating] += 1
    dynamicItem.value = undefined
    linearIndex.value += 1
    resetCard()
  } finally { ratingPending.value = false }
}

async function askCoach() {
  if (!point.value || coachBusy.value) return
  controller?.abort()
  controller = new AbortController()
  coachBusy.value = true
  coachError.value = ''
  try {
    const recall = mode.value === 'write' && written.value.trim()
    if (!recall) coachLevel.value = Math.min(3, coachLevel.value + 1)
    coach.value = await requestAssist({
      mode: recall ? 'recall' : 'hint',
      stem: recall ? point.value.title : `回忆知识点「${point.value.title}」的内容`,
      reference: recallText.value,
      userAnswer: written.value,
      level: coachLevel.value || 1,
      signal: controller.signal,
    })
  } catch (cause) {
    if ((cause as Error).name !== 'AbortError') coachError.value = cause instanceof Error ? cause.message : 'AI 辅助暂时不可用'
  } finally {
    coachBusy.value = false
  }
}

function blankWidthEm(seg: SpiralLineSegment): string {
  if (seg.kind !== 'blank') return '6em'
  const cjk = (seg.answer.match(/[\u4e00-\u9fff]/g) ?? []).length
  const rest = seg.answer.length - cjk
  const em = Math.max(4.5, Math.min(18, cjk * 1.15 + rest * 0.66 + 1.4))
  return `${em.toFixed(1)}em`
}

function onKey(event: KeyboardEvent) {
  if (mode.value === 'dynamic') return
  const target = event.target as HTMLElement | null
  if (!target) return
  const typing = target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.isContentEditable
  if (typing) {
    if (mode.value === 'write' && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      reveal()
    }
    return
  }
  if (target.closest?.('.answer-editor, .editor-menu-popover, .symbol-palette')) return
  if ((event.key === ' ' || event.key === 'Enter') && target.closest?.('button, a, [role="button"], [role="menuitem"], [role="tab"]')) {
    return
  }
  if (!point.value || done.value) return

  if (mode.value === 'spiral') {
    const stage = activeSpiralItem.value?.stage
    if (stage === 'learn') {
      if (event.key === ' ' && !revealed.value) {
        event.preventDefault()
        reveal()
        return
      }
      if (revealed.value) {
        if (event.key === '1') onSpiralForgot()
        else if (event.key === '2' || event.key === ' ') {
          event.preventDefault()
          onSpiralRecognized()
        } else if (event.key === '3') {
          void onSpiralMasterNow('easy')
        }
      }
    } else if (stage === 'cloze' && clozeChecked.value && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      void continueAfterCloze()
    }
    return
  }

  if (event.key === ' ' && !revealed.value) {
    event.preventDefault()
    reveal()
    return
  }
  const rating = ratings.find((item) => item.key === event.key)
  if (rating && revealed.value) void rateLinear(rating.id)
}

watch(scope, buildQueue)
watch(() => clozeBlock.value.answers.length, (len) => {
  if (blankInputs.value.length !== len) {
    blankInputs.value = Array.from({ length: len }, (_, i) => blankInputs.value[i] ?? '')
  }
})

onMounted(() => {
  buildQueue()
  window.addEventListener('keydown', onKey)
})

onBeforeUnmount(() => {
  controller?.abort()
  window.removeEventListener('keydown', onKey)
  store.focusKnowledgeId = null
})
</script>

<template>
  <section class="recite-studio" :class="{ 'recite-studio--dynamic': mode === 'dynamic', 'has-exercise': mode === 'dynamic' && dynamicItem && !done }">
    <header class="recite-topbar">
      <div class="recite-topbar__left">
        <button type="button" class="recite-back-btn" @click="store.openLibrary()">
          <ArrowLeft :size="14" /> 返回
        </button>

        <div v-if="mode === 'spiral' && spiralStats.total" class="recite-metrics" aria-label="本轮记忆进度">
          <span class="recite-metric">
            <em>待认读</em>
            <strong>{{ spiralStats.pendingLearn }}</strong>
          </span>
          <span class="recite-metric__dot" aria-hidden="true">·</span>
          <span class="recite-metric" :class="{ 'is-active': spiralStats.pendingCloze > 0 }">
            <em>待回环填空</em>
            <strong>{{ spiralStats.pendingCloze }}</strong>
          </span>
          <span class="recite-metric__dot" aria-hidden="true">·</span>
          <span class="recite-metric is-done">
            <em>已掌握</em>
            <strong>{{ spiralStats.mastered }}/{{ spiralStats.total }}</strong>
          </span>
        </div>
        <div v-else-if="linearQueue.length" class="recite-metrics">
          <span class="recite-metric is-done">
            <em>进度</em>
            <strong>{{ Math.min(linearIndex + 1, linearQueue.length) }} / {{ linearQueue.length }}</strong>
          </span>
        </div>
      </div>

      <div class="recite-topbar__right">
        <div class="recite-mode-tabs" role="group" aria-label="记忆模式">
          <button
            v-for="item in modes"
            :key="item.id"
            type="button"
            :class="{ active: mode === item.id }"
            :aria-pressed="mode === item.id"
            :disabled="ratingPending"
            :title="item.hint"
            @click="switchMode(item.id)"
          >
            {{ item.label }}
          </button>
        </div>
        <StudyFilter v-model="scope" label="背诵范围" :options="scopeOptions">
          <ListFilter :size="15" aria-hidden="true" />
        </StudyFilter>
      </div>
    </header>

    <div class="recite-progress-rail" aria-hidden="true">
      <i v-if="mode === 'spiral'" class="recite-progress-rail__learning" :style="{ width: `${progressLearningPct}%` }" />
      <i class="recite-progress-rail__mastered" :style="{ width: `${progressMasteredPct}%` }" />
    </div>

    <div v-if="hasMoreDueInCurrentBank || remainingDailyBanks" class="banner" role="status">
      <template v-if="hasMoreDueInCurrentBank">
        今日任务进行中：本库仍有 {{ store.graphMetrics.due }} 个到期知识点<template v-if="remainingDailyBanks">，以及其余 {{ remainingDailyBanks }} 个题库待复习</template>。
        <button class="btn-dark btn-sm" type="button" :disabled="store.submitting" @click="continueDailyRecite">继续下一批</button>
      </template>
      <template v-else>
        今日任务进行中：还有 {{ remainingDailyBanks }} 个题库待{{ store.dailyTaskQueue?.mode === 'recite' ? '背诵复习' : '巩固错题' }}。
        <button class="btn-dark btn-sm" type="button" :disabled="store.submitting" @click="continueDailyRecite">继续下一库</button>
      </template>
      <button class="btn-ghost btn-sm" type="button" @click="store.clearDailyTask()">结束任务</button>
    </div>

    <!-- Completed State -->
    <div v-if="done" class="recite-sheet recite-sheet--done plate ink">
      <div class="recite-done__head">
        <span class="plate__label pixel">{{ modes.find((item) => item.id === mode)?.label }}</span>
        <h2 class="plate__title pixel">本轮复习完成</h2>
        <p class="recite-done__desc">
          本轮复习 {{ mode === 'spiral' ? spiralStats.mastered : linearQueue.length }} 项，当前知识库整体掌握度
          <strong>{{ Math.round(store.graphMetrics.sync * 100) }}%</strong>，剩余 {{ store.graphMetrics.due }} 项待到期复习。
        </p>
      </div>

      <dl class="recite-tally">
        <div v-for="item in ratings" :key="item.id">
          <dt>{{ item.label }}</dt>
          <dd class="pixel">{{ tally[item.id] }}</dd>
        </div>
      </dl>

      <footer class="recite-sheet__foot">
        <button type="button" class="recite-btn recite-btn--primary" @click="buildQueue">
          <RotateCcw :size="14" /> 再练一轮
        </button>
        <button type="button" class="recite-btn" @click="store.openStation('graph')">
          查看知识图谱
        </button>
      </footer>
    </div>

    <!-- Active Memory Card -->
    <article v-else-if="point" :key="`${point.id}-${activeSpiralItem?.stage ?? mode}-${activeSpiralItem?.attempts ?? linearIndex}`" class="recite-sheet">
      <div class="recite-card plate ink" :class="{ 'is-closed': prompt }" @click="prompt && reveal()">
      <header class="recite-sheet__meta pixel">
        <div class="recite-sheet__tags">
          <span
            v-if="mode === 'spiral'"
            class="recite-stage-tag"
            :class="activeSpiralItem?.stage === 'cloze' ? 'is-cloze' : 'is-learn'"
          >
            {{ activeSpiralItem?.stage === 'cloze' ? '回环巩固 · 填空检测' : '第 1 步 · 闪卡认读' }}
          </span>
          <span v-else class="recite-stage-tag">
            {{ mode === 'dynamic' ? '动态练习' : mode === 'flash' ? '闪卡自测' : '全文默写' }}
          </span>
          <span class="recite-chapter">{{ point.chapter || '核心要点' }}</span>
        </div>

        <span class="recite-mastery" :class="`is-${mastery?.level ?? 'unseen'}`">
          {{ MASTERY_LABELS[mastery?.level ?? 'unseen'] }}
          <template v-if="mastery?.mastery !== null && mastery?.mastery !== undefined">
            · {{ Math.round(mastery.mastery * 100) }}%
          </template>
        </span>
      </header>

      <h2 class="recite-sheet__title pixel">
        <MathText :text="point.title" :infer="false" />
      </h2>
      <div v-if="prompt" class="recite-prompt-box">
        <p class="recite-prompt-box__main">{{ prompt }}</p>
        <span class="recite-prompt-box__sub">点击卡片或按 <kbd>Space</kbd> {{ mode === 'spiral' ? '展开核对 · 认识后将在 2~3 张卡后回环填空' : '翻开答案' }}</span>
      </div>
      </div>

      <RecallPractice v-if="mode === 'dynamic'" :key="queueVersion" v-model="dynamicItem" v-model:revealed="revealed"
        :point="point" :disabled="ratingPending">
        <div class="recite-content">
          <strong>知识点原文</strong>
          <p v-if="point.summary" class="recite-summary"><MathText :text="point.summary" :infer="false" /></p>
          <ul v-if="point.keyPoints.length" class="recite-points">
            <li v-for="(kp, kIdx) in point.keyPoints" :key="kIdx">
              <span class="recite-points__bullet" aria-hidden="true" />
              <div class="recite-points__text"><MathText :text="kp" :infer="false" /></div>
            </li>
          </ul>
        </div>
        <div class="recite-rating-grid" role="group" aria-label="掌握程度评分">
          <button v-for="item in ratings" :key="item.id" type="button" class="recite-choice-btn"
            :disabled="ratingPending" :class="{ 'is-retry': item.id === 'again' }" @click="rateLinear(item.id)">
            <strong>{{ item.label }}</strong>
            <small>{{ intervals[item.id] }}后再见</small>
          </button>
        </div>
      </RecallPractice>
      <!-- MODE 1A: SPIRAL STAGE 1 (FLASHCARD RECOGNITION) -->
      <template v-else-if="mode === 'spiral' && activeSpiralItem?.stage === 'learn'">
        <div v-if="revealed" class="recite-content">
          <p v-if="point.summary" class="recite-summary">
            <template v-for="(seg, sIdx) in highlightSegments(point.summary)" :key="sIdx">
              <mark v-if="seg.key" class="recite-key-term"><MathText :text="seg.text" :infer="false" /></mark>
              <MathText v-else :text="seg.text" :infer="false" />
            </template>
          </p>

          <ul v-if="point.keyPoints.length" class="recite-points">
            <li v-for="(kp, kIdx) in point.keyPoints" :key="kIdx">
              <span class="recite-points__bullet" aria-hidden="true" />
              <div class="recite-points__text">
                <template v-for="(seg, sIdx) in highlightSegments(kp)" :key="sIdx">
                  <mark v-if="seg.key" class="recite-key-term"><MathText :text="seg.text" :infer="false" /></mark>
                  <MathText v-else :text="seg.text" :infer="false" />
                </template>
              </div>
            </li>
          </ul>
        </div>
      </template>

      <!-- MODE 1B: SPIRAL STAGE 2 (DELAYED FILL-IN-THE-BLANK CONSOLIDATION) -->
      <template v-else-if="mode === 'spiral' && activeSpiralItem?.stage === 'cloze'">
        <div class="recite-content recite-content--cloze">
          <p v-if="clozeBlock.summary.length" class="recite-summary">
            <template v-for="(seg, sIdx) in clozeBlock.summary" :key="sIdx">
              <MathText v-if="seg.kind === 'text'" :text="seg.text" :infer="false" />
              <span v-else class="recite-blank-slot">
                <input
                  :ref="(el) => setBlankRef(seg.index, el)"
                  type="text"
                  class="recite-blank-input"
                  :class="{
                    'is-correct': clozeChecked && clozeResults[seg.index],
                    'is-wrong': clozeChecked && !clozeResults[seg.index],
                  }"
                  :style="{ width: blankWidthEm(seg) }"
                  :value="blankInputs[seg.index] ?? ''"
                  :readonly="clozeChecked"
                  :placeholder="blankHintsShown ? spiralBlankHint(seg.answer) : `填空 ${seg.index + 1}`"
                  :aria-label="`第 ${seg.index + 1} 空`"
                  autocomplete="off"
                  spellcheck="false"
                  @input="setBlankValue(seg.index, $event)"
                  @keydown="onBlankKeydown(seg.index, $event)"
                />
                <span v-if="clozeChecked && !clozeResults[seg.index]" class="recite-blank-correction">
                  {{ seg.answer }}
                </span>
              </span>
            </template>
          </p>

          <ul v-if="clozeBlock.bullets.length" class="recite-points">
            <li v-for="(lineSegs, bIdx) in clozeBlock.bullets" :key="bIdx">
              <span class="recite-points__bullet" aria-hidden="true" />
              <div class="recite-points__text">
                <template v-for="(seg, sIdx) in lineSegs" :key="sIdx">
                  <MathText v-if="seg.kind === 'text'" :text="seg.text" :infer="false" />
                  <span v-else class="recite-blank-slot">
                    <input
                      :ref="(el) => setBlankRef(seg.index, el)"
                      type="text"
                      class="recite-blank-input"
                      :class="{
                        'is-correct': clozeChecked && clozeResults[seg.index],
                        'is-wrong': clozeChecked && !clozeResults[seg.index],
                      }"
                      :style="{ width: blankWidthEm(seg) }"
                      :value="blankInputs[seg.index] ?? ''"
                      :readonly="clozeChecked"
                      :placeholder="blankHintsShown ? spiralBlankHint(seg.answer) : `填空 ${seg.index + 1}`"
                      :aria-label="`第 ${seg.index + 1} 空`"
                      autocomplete="off"
                      spellcheck="false"
                      @input="setBlankValue(seg.index, $event)"
                      @keydown="onBlankKeydown(seg.index, $event)"
                    />
                    <span v-if="clozeChecked && !clozeResults[seg.index]" class="recite-blank-correction">
                      {{ seg.answer }}
                    </span>
                  </span>
                </template>
              </div>
            </li>
          </ul>

          <div v-if="clozeChecked" class="recite-cloze-verdict" :class="clozeAllCorrect ? 'is-pass' : 'is-retry'" role="status">
            <Check v-if="clozeAllCorrect" :size="15" />
            <X v-else :size="15" />
            <span v-if="clozeAllCorrect">全部填对，本条知识点已完成巩固闭环。</span>
            <span v-else>存在未填对的关键词（已标出正解），将在 2 张卡后再次回环巩固。</span>
          </div>
        </div>
      </template>

      <!-- MODE 2: PURE FLASHCARD -->
      <template v-else-if="mode === 'flash'">
        <div v-if="revealed" class="recite-content">
          <p v-if="point.summary" class="recite-summary"><MathText :text="point.summary" :infer="false" /></p>
          <ul v-if="point.keyPoints.length" class="recite-points">
            <li v-for="(kp, kIdx) in point.keyPoints" :key="kIdx">
              <span class="recite-points__bullet" aria-hidden="true" />
              <div class="recite-points__text"><MathText :text="kp" :infer="false" /></div>
            </li>
          </ul>
        </div>
      </template>

      <!-- MODE 3: FULL WRITE / DICTATION -->
      <template v-else>
        <AnswerTextEditor
          v-model="written"
          label="默写内容"
          aria-label="默写内容"
          :rows="5"
          :readonly="revealed"
          placeholder="凭记忆默写核心定义、关键条件或表达句式…"
          :shortcut-hint="!revealed ? `${modKey}+Enter 核对原文` : ''"
          show-tools
          show-symbols
          show-preview
          show-expand
          @submit="reveal()"
        />
        <div v-if="revealed" class="recite-compare">
          <span class="recite-compare__label">标准原文核对</span>
          <p v-if="point.summary" class="recite-summary"><MathText :text="point.summary" :infer="false" /></p>
          <ul v-if="point.keyPoints.length" class="recite-points">
            <li v-for="(kp, kIdx) in point.keyPoints" :key="kIdx">
              <span class="recite-points__bullet" aria-hidden="true" />
              <div class="recite-points__text"><MathText :text="kp" :infer="false" /></div>
            </li>
          </ul>
        </div>
      </template>

      <!-- AI Coach Hint / Comparison -->
      <div v-if="coach || coachError || coachBusy" class="recite-coach" role="status">
        <p v-if="coachBusy" class="recite-coach__loading"><Loader2 :size="14" class="spin" /> 正在生成提示与比对…</p>
        <p v-else-if="coach">
          <strong>{{ mode === 'write' && written.trim() ? 'AI 比对' : `线索 ${coachLevel}/3` }}</strong>
          <span><MathText :text="coach" :infer="false" /></span>
        </p>
        <p v-if="coachError" class="recite-coach__err">{{ coachError }}</p>
      </div>

      <!-- Footer Controls -->
      <footer v-if="mode !== 'dynamic'" class="recite-sheet__foot">
        <!-- Spiral Stage 1 Actions -->
        <template v-if="mode === 'spiral' && activeSpiralItem?.stage === 'learn'">
          <template v-if="!revealed">
            <button type="button" class="recite-btn recite-btn--primary" @click="reveal">
              <Eye :size="15" /> 查看要点
            </button>
            <button
              v-if="canCoach"
              type="button"
              class="recite-btn"
              :disabled="coachBusy || coachLevel >= 3"
              @click="askCoach"
            >
              <Lightbulb :size="14" /> {{ coachLevel ? '再给条线索' : '提示线索' }}
            </button>
          </template>
          <div v-else class="recite-choice-grid" role="group" aria-label="认读反馈">
            <button type="button" class="recite-choice-btn is-retry" @click="onSpiralForgot">
              <div class="recite-choice-btn__top">
                <strong>不熟</strong>
                <kbd>1</kbd>
              </div>
              <small>隔 2 张卡重新认读</small>
            </button>
            <button type="button" class="recite-choice-btn is-primary" @click="onSpiralRecognized">
              <div class="recite-choice-btn__top">
                <strong>认识，进入填空</strong>
                <kbd>2</kbd>
              </div>
              <small>过 2~3 张卡后回环挖空检测</small>
            </button>
            <button type="button" class="recite-choice-btn" @click="onSpiralMasterNow('easy')">
              <div class="recite-choice-btn__top">
                <strong>太熟了，直接斩</strong>
                <kbd>3</kbd>
              </div>
              <small>{{ intervals.easy }}后再复习</small>
            </button>
          </div>
        </template>

        <!-- Spiral Stage 2 (Cloze) Actions -->
        <template v-else-if="mode === 'spiral' && activeSpiralItem?.stage === 'cloze'">
          <template v-if="!clozeChecked">
            <button type="button" class="recite-btn recite-btn--primary" @click="submitClozeCheck">
              <Check :size="15" /> 核对填空
            </button>
            <button
              v-if="!blankHintsShown"
              type="button"
              class="recite-btn"
              @click="blankHintsShown = true; focusFirstBlank()"
            >
              <HelpCircle :size="14" /> 首字母提示
            </button>
            <button type="button" class="recite-btn recite-btn--quiet" @click="giveUpCloze">
              想不起来，看答案
            </button>
          </template>
          <template v-else>
            <button type="button" class="recite-btn recite-btn--primary" @click="continueAfterCloze">
              {{ clozeAllCorrect ? '掌握，下一张' : '记住了，隔 2 张重填' }} <ArrowRight :size="14" />
            </button>
          </template>
        </template>

        <!-- Pure Flash / Write Actions -->
        <template v-else>
          <template v-if="!revealed">
            <button type="button" class="recite-btn recite-btn--primary" @click="reveal">
              <Eye :size="15" /> {{ mode === 'flash' ? '翻开核对' : '核对原文' }}
            </button>
            <button
              v-if="canCoach"
              type="button"
              class="recite-btn"
              :disabled="coachBusy || (mode !== 'write' && coachLevel >= 3)"
              @click="askCoach"
            >
              <component :is="mode === 'write' && written.trim() ? Sparkles : Lightbulb" :size="14" />
              {{ mode === 'write' && written.trim() ? 'AI 比对默写' : coachLevel ? '再给条线索' : '提示线索' }}
            </button>
          </template>
          <div v-else class="recite-rating-grid" role="group" aria-label="掌握程度评分">
            <button v-for="item in ratings" :key="item.id" type="button" class="recite-choice-btn" :class="{ 'is-retry': item.id === 'again' }" @click="rateLinear(item.id)">
              <div class="recite-choice-btn__top">
                <strong>{{ item.label }}</strong>
                <kbd>{{ item.key }}</kbd>
              </div>
              <small>{{ intervals[item.id] }}后再见</small>
            </button>
          </div>
        </template>
      </footer>
    </article>

    <div v-else class="recite-sheet recite-sheet--empty plate ink">
      <h2 class="plate__title pixel">当前题库尚未归纳知识点</h2>
      <p class="recite-done__desc">先在题库或图文教程中归纳知识点，再选择动态练习、螺旋记忆、闪卡或默写。</p>
      <button type="button" class="recite-btn recite-btn--primary" @click="store.openLibrary()">返回题库</button>
    </div>

    <p v-if="point && !done && mode !== 'dynamic'" class="recite-shortcuts">
      <template v-if="mode === 'spiral' && activeSpiralItem?.stage === 'learn'">
        <template v-if="!revealed"><kbd>Space</kbd> 展开要点</template>
        <template v-else><kbd>1</kbd> 不熟 · <kbd>2</kbd> / <kbd>Space</kbd> 认识并排入回环填空 · <kbd>3</kbd> 直接斩</template>
      </template>
      <template v-else-if="mode === 'spiral' && activeSpiralItem?.stage === 'cloze'">
        <template v-if="!clozeChecked"><kbd>Enter</kbd> 下一空 / 核对填空</template>
        <template v-else><kbd>Enter</kbd> / <kbd>Space</kbd> 继续下一张</template>
      </template>
      <template v-else-if="!revealed">
        <template v-if="mode === 'write'"><kbd>{{ modKey }}</kbd><kbd>Enter</kbd> 核对原文</template>
        <template v-else><kbd>Space</kbd> 翻开答案</template>
      </template>
      <template v-else><kbd>1</kbd>–<kbd>4</kbd> 评分</template>
    </p>
  </section>
</template>

<style scoped>
/* A flash card: its face is ink, what it asks you to remember is written on the paper below. */
.recite-studio { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; }
.recite-topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0 32px; }
.recite-topbar__left, .recite-topbar__right { display: flex; flex-wrap: wrap; align-items: center; gap: 0 26px; min-width: 0; }
.recite-back-btn { display: inline-flex; align-items: center; gap: 6px; height: 42px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; }
.recite-back-btn:hover { color: var(--ink); }
.recite-metrics { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 0 18px; color: var(--faint); font-size: 14px; }
.recite-metric { display: inline-flex; align-items: baseline; gap: 6px; }
.recite-metric em { font-style: normal; }
.recite-metric strong { color: var(--ink); font-weight: 600; font-variant-numeric: tabular-nums; }
.recite-metric__dot { display: none; }
.recite-mode-tabs { display: inline-flex; flex-wrap: wrap; gap: 0 22px; max-width: 100%; }
.recite-mode-tabs button { position: relative; height: 42px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; white-space: nowrap; }
.recite-mode-tabs button:not(:disabled):hover { color: var(--ink); }
.recite-mode-tabs button.active { color: var(--ink); font-weight: 600; }
.recite-mode-tabs button.active::after { content: ''; position: absolute; right: 0; bottom: 6px; left: 0; height: 2px; background: currentColor; }
/* The line under the top row is how much of the round is known; the thinner stretch has been read once. */
.recite-progress-rail { position: relative; height: var(--stroke); background: linear-gradient(var(--line), var(--line)) bottom / 100% 1px no-repeat; }
.recite-progress-rail i { position: absolute; bottom: 0; left: 0; background: var(--ink); }
.recite-progress-rail__learning { height: 1px; }
.recite-progress-rail__mastered { height: var(--stroke); }
.recite-studio > .banner { padding: 14px 0; border-bottom: 1px solid var(--line); }
.recite-sheet { display: flex; flex-direction: column; min-width: 0; width: min(100%, max(var(--anchor), 660px)); max-width: 960px; margin-top: 24px; }
.has-exercise .recite-sheet { width: 100%; max-width: none; }
.recite-card { padding-block: 26px 30px; }
.recite-card.is-closed { display: flex; flex-direction: column; min-height: clamp(300px, 48vh, 460px); cursor: pointer; }
.has-exercise .recite-card { padding-block: 16px 18px; }
.recite-sheet__meta { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 2px 24px; color: var(--faint); }
.recite-sheet__tags { display: inline-flex; flex-wrap: wrap; gap: 2px 18px; }
.recite-stage-tag { color: var(--ink); }
.recite-mastery { font-variant-numeric: tabular-nums; }
.recite-sheet__title { margin-top: 10px; font-size: 33px; line-height: 45px; overflow-wrap: anywhere; }
.is-closed .recite-sheet__title { font-size: 44px; line-height: 60px; }
.has-exercise .recite-sheet__title { margin-top: 2px; font-size: 22px; line-height: 33px; }
.recite-prompt-box { display: grid; gap: 4px; margin-top: auto; padding-top: 32px; }
.recite-prompt-box__main { font-size: 17px; }
.is-closed:hover .recite-prompt-box__main { text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 6px; }
.recite-prompt-box__sub { color: var(--faint); font-size: 14px; }
.recite-content, .recite-compare { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; min-width: 0; margin-top: 26px; }
.recite-studio--dynamic .recite-content { margin-top: 0; padding-top: 20px; border-top: 1px solid var(--line); }
.recite-content > strong, .recite-compare__label { font-size: 14px; font-weight: 600; }
.recite-summary { max-width: 42em; font-size: 17px; line-height: 1.95; overflow-wrap: anywhere; }
.recite-points { display: grid; gap: 8px; max-width: 44em; margin: 0; padding: 0; list-style: none; }
.recite-points li { display: grid; grid-template-columns: 9px minmax(0, 1fr); align-items: start; gap: 14px; font-size: 16px; line-height: 1.85; }
.recite-points__bullet { width: 9px; height: 1px; margin-top: 0.92em; background: var(--ink); }
.recite-points__text { min-width: 0; overflow-wrap: anywhere; }
.recite-key-term { background: none; color: var(--ink); font-weight: 600; box-shadow: 0 2px 0 var(--ink); }
.recite-blank-slot { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; max-width: 100%; margin: 0 4px; }
.recite-blank-input.recite-blank-input { max-width: 100%; min-height: 1.8em; font-size: 0.95em; font-weight: 600; text-align: center; border-bottom-color: var(--ink); }
.recite-blank-input::placeholder { font-size: 0.86em; font-weight: 400; }
.recite-blank-input.is-wrong { border-bottom-color: var(--alert); color: var(--alert); text-decoration: line-through; }
.recite-blank-correction { font-size: 0.95em; font-weight: 600; }
.recite-cloze-verdict { display: flex; align-items: center; gap: 9px; font-size: 15px; font-weight: 600; }
.recite-cloze-verdict svg { flex: none; }
.recite-cloze-verdict.is-retry { color: var(--alert); font-weight: 400; }
.recite-sheet > .answer-editor { margin-top: 24px; }
.recite-coach { margin-top: 20px; padding-left: 16px; border-left: 1px solid var(--line-strong); font-size: 15px; line-height: 1.75; }
.recite-coach p { display: flex; align-items: baseline; gap: 12px; }
.recite-coach strong { flex: none; font-size: 14px; font-weight: 600; }
.recite-coach__loading { color: var(--muted); }
.recite-coach__err { color: var(--alert); }
.recite-sheet__foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 28px; margin-top: 28px; }
.recite-btn { display: inline-flex; align-items: center; gap: 7px; height: 42px; padding: 0; border: 0; background: none; color: var(--ink); font-size: 15px; font-weight: 500; text-decoration: underline; text-decoration-color: var(--line-strong); text-decoration-thickness: 1px; text-underline-offset: 5px; }
.recite-btn:not(:disabled):hover { text-decoration-color: currentColor; }
.recite-btn--primary { padding: 0 24px; border-radius: var(--pill); background: var(--ink); color: var(--on-ink); text-decoration: none; }
.recite-btn--primary:not(:disabled):hover { background: var(--ink-hover); }
.recite-btn--quiet { color: var(--muted); font-weight: 400; text-decoration: none; }
/* How well it went: columns that hang from a line of ink. */
.recite-choice-grid, .recite-rating-grid, .recite-tally { display: grid; width: 100%; margin: 0; gap: 0 28px; }
.recite-choice-grid { grid-template-columns: 1fr 1.35fr 1fr; }
.recite-rating-grid, .recite-tally { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.recite-rating-grid { margin-top: 24px; }
.recite-sheet__foot .recite-rating-grid { margin-top: 0; }
.recite-choice-btn { position: relative; display: grid; align-content: start; gap: 2px; padding: 14px 0 12px; border: 0; border-top: 1px solid var(--ink); background: none; text-align: left; }
.recite-choice-btn:not(:disabled):is(:hover, .is-primary)::before { content: ''; position: absolute; top: -2px; right: 0; left: 0; height: var(--stroke); background: var(--ink); }
.recite-choice-btn__top { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
.recite-choice-btn strong { font-size: 17px; font-weight: 600; }
.recite-choice-btn small { color: var(--muted); font-size: 13px; }
.recite-choice-btn.is-retry:not(:disabled):hover strong { color: var(--alert); }
.recite-done__head { display: grid; }
.recite-done__desc { max-width: 38em; color: var(--muted); }
.recite-tally { margin-top: 32px; }
.recite-tally div { padding-top: 12px; border-top: 1px solid var(--line-strong); }
.recite-tally dt { color: var(--muted); font-size: 14px; }
.recite-tally dd { margin: 10px 0 0 -6px; font-size: 66px; line-height: 60px; }
.recite-sheet--empty { align-items: flex-start; gap: 14px; }
.recite-shortcuts { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; margin-top: 24px; color: var(--faint); font-size: 13px; }
@media (max-width: 640px) {
  .is-closed .recite-sheet__title { font-size: 33px; line-height: 45px; }
  .recite-topbar__right { width: 100%; justify-content: space-between; gap: 0 14px; }
  .recite-mode-tabs { gap: 0 16px; }
  .recite-choice-grid, .recite-rating-grid, .recite-tally { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 22px; }
  .recite-choice-grid .is-primary { grid-column: span 2; order: -1; }
  .recite-choice-btn kbd, .recite-shortcuts { display: none; }
}
</style>
