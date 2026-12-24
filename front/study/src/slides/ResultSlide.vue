<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Eye, EyeOff, RotateCw, RotateCcw, Shuffle } from 'lucide-vue-next'
import QuestionLine from '../components/QuestionLine.vue'
import ResultReview from '../components/ResultReview.vue'
import RoundSummary from '../components/RoundSummary.vue'
import LiquidPill from '../components/LiquidPill.vue'
import QuestionPixels, { type PixelTone } from '../components/QuestionPixels.vue'
import { useNarrow } from '../services/narrow'
import { useOneOpen } from '../services/oneOpen'
import { useReviewStore } from '../stores/review'
import type { GradedQuestion, ResultFilter } from '../types'
import { isRoundMistake, isScoreIncluded, isUnansweredResult } from '../services/grading/grader'
import { needsLanguageReview } from '../services/judge/languageReview'
import { explanationComplete } from '../services/questions/choiceReasons'
import { applyQuestionExplanation } from '../services/questions/questionExplanation'

const store = useReviewStore()
const narrow = useNarrow()
const verdictKey = (result: GradedQuestion) => isUnansweredResult(result) ? 'unanswered' : result.status
const verdict = (result: GradedQuestion) => statusParts.value.find((part) => part.key === verdictKey(result))?.label ?? ''
const resultList = ref<HTMLElement | null>(null)
const wrongJumpIndex = ref(0)

const filterOptions: { label: string; value: ResultFilter }[] = [
  { label: '全部', value: 'all' },
  { label: '错题', value: 'wrong' },
  { label: '未答', value: 'unanswered' },
  { label: '待评分', value: 'review' },
  { label: '正确', value: 'correct' },
]

// A phone lists only the kinds there are.
const shownFilters = computed(() => narrow.value
  ? filterOptions.filter(({ value }) => value === 'all' || value === store.resultFilter
    || statusParts.value.some(({ key }) => key === value || key === 'partial' && value === 'wrong'))
  : filterOptions)
const displayedResults = computed(() => {
  const currentQuestions = new Map(store.currentSet?.questions.map((question) => [question.id, question]))
  return store.filteredResults.map((result) => {
    const current = currentQuestions.get(result.question.id)
    if (!current || explanationComplete(result.question)) return result
    const question = { ...result.question }
    return applyQuestionExplanation(question, current) ? { ...result, question } : result
  })
})
const { open, seen, toggle } = useOneOpen((id) => 'review-' + id, () => displayedResults.value.map((result) => result.question.id))

const roundWrongResults = computed(() => store.results.filter((result) => (result.status === 'wrong' || result.status === 'partial') && !isUnansweredResult(result)))
const correctionIds = computed(() => {
  const enabled = new Set(store.enabledQuestions.map((question) => question.id))
  return store.results.filter((result) => isRoundMistake(result) && enabled.has(result.question.id)).map((result) => result.question.id)
})
const wrongCount = computed(() => roundWrongResults.value.length)
const autoGradedCount = computed(() => store.results.filter(isScoreIncluded).length)
const reviewFailed = computed(() => store.results.some((result) => needsLanguageReview(result) && result.detail.startsWith('AI 判题未完成')))
const reviewNeedsReload = computed(() => store.results.some((result) => result.detail.includes('请刷新页面')))
const reloadStudyPage = () => window.location.reload()
const statusParts = computed(() => {
  const correct = store.results.filter((result) => result.status === 'correct').length
  const partial = store.results.filter((result) => result.status === 'partial' && !isUnansweredResult(result)).length
  const wrong = store.results.filter((result) => result.status === 'wrong' && !isUnansweredResult(result)).length
  const unanswered = store.results.filter((result) => isUnansweredResult(result)).length
  const review = store.results.filter((result) => result.status === 'review' && !isUnansweredResult(result)).length
  return [
    { key: 'correct', label: '答对', count: correct },
    { key: 'partial', label: '部分对', count: partial },
    { key: 'wrong', label: '答错', count: wrong },
    { key: 'unanswered', label: '未答', count: unanswered },
    { key: 'review', label: '待评分', count: review },
  ].filter((part) => part.count)
})

/** One pixel per question, in the order they were asked. */
const questionCells = computed(() => store.results.map((result) => {
  const tone: PixelTone = isUnansweredResult(result) ? 'dark' : result.status === 'correct' ? 'lit' : result.status === 'review' ? 'open' : result.status === 'partial' ? 'half' : 'wrong'
  return { tone, count: 1 }
}))

function retryMistakes() {
  if (!correctionIds.value.length) return
  store.practiceMistakes(correctionIds.value)
}

const hintedCount = computed(() => store.results.filter((result) => result.hintsUsed).length)
const knowledgeById = computed(() => new Map(store.knowledgePoints.map((point) => [point.id, point.title])))

function knowledgeTagsFor(ids?: string[]) {
  return (ids ?? [])
    .map((id) => ({ id, title: knowledgeById.value.get(id) ?? '' }))
    .filter((item) => Boolean(item.title))
}

watch(
  () => [store.resultFilter, store.results.length],
  () => {
    wrongJumpIndex.value = 0
  },
)

async function jumpToWrong() {
  if (!wrongCount.value) return

  if (store.resultFilter !== 'wrong') {
    store.resultFilter = 'wrong'
    wrongJumpIndex.value = 0
  }

  await nextTick()
  const cards = Array.from(resultList.value?.querySelectorAll<HTMLElement>('.result-review') ?? [])
  if (!cards.length) return

  const targetIndex = wrongJumpIndex.value % cards.length
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  cards[targetIndex].scrollIntoView({ behavior: reduced ? 'instant' : 'smooth', block: 'start' })
  wrongJumpIndex.value = (targetIndex + 1) % cards.length
}
</script>

<template>
  <section class="result-page">
    <div v-if="store.dailyTaskQueue?.bankIds.length" class="banner" role="status">
      今日任务进行中：还有 {{ store.dailyTaskQueue.bankIds.length }} 个题库待{{ store.dailyTaskQueue.mode === 'mistakes' ? '巩固错题' : '背诵复习' }}。
      <button class="btn-dark btn-sm" type="button" :disabled="store.submitting" @click="store.advanceDailyTask()">继续下一库</button>
      <button class="btn-ghost btn-sm" type="button" @click="store.clearDailyTask()">结束任务</button>
    </div>
    <p v-if="store.answerReviewProgress" class="banner" role="status">
      正在补判本轮作答 · {{ store.answerReviewProgress.completed }} / {{ store.answerReviewProgress.total }}
    </p>
    <div v-else-if="reviewFailed" class="banner">
      {{ reviewNeedsReload ? '页面资源已更新，部分 AI 判题未能加载，请刷新后重试。' : '部分题目的 AI 判题未完成。' }}
      <button v-if="reviewNeedsReload" class="btn-dark btn-sm" type="button" @click="reloadStudyPage">刷新工作台</button>
      <button v-else class="btn-outline btn-sm" type="button" :disabled="store.submitting" @click="store.openReview(true)">重试 AI 判题</button>
    </div>
    <p v-if="store.error" class="banner banner--error" role="alert">{{ store.error }}</p>
    <div class="result-top">
      <header class="result-hero plate ink">
        <div class="result-hero__score plate__figure pixel">
          <span class="metric-xxl">{{ autoGradedCount ? store.score : '—' }}</span>
          <span class="result-hero__unit">{{ autoGradedCount ? '分' : '' }}</span>
        </div>
        <p class="muted">{{ autoGradedCount ? `${autoGradedCount} 题自动判分` : '本轮暂无可计入的分数' }}<template v-if="hintedCount"> · {{ hintedCount }} 题用过提示，已按比例折算</template></p>
        <QuestionPixels :cells="questionCells" :width="700" :height="112" :largest="56" :label="statusParts.map((part) => `${part.label} ${part.count}`).join('，')" />
        <dl class="status-legend pixel">
          <div v-for="part in statusParts" :key="part.key"><dt><i :class="`status-${part.key}`" />{{ part.label }}</dt><dd>{{ part.count }}</dd></div>
        </dl>
        <footer class="plate__actions">
          <button v-if="correctionIds.length" class="btn-dark" type="button" @click="retryMistakes"><RotateCcw :size="16" /> 本轮订正 {{ correctionIds.length }} 题</button>
          <button class="btn-outline" type="button" @click="store.restartRandom"><Shuffle :size="16" /> 再来一轮</button>
          <button class="btn-ghost" type="button" @click="store.goTo(2)">调整设置</button>
        </footer>
      </header>

      <RoundSummary />
    </div>

    <div class="result-toolbar">
      <div class="segmented" aria-label="筛选结果">
        <LiquidPill :watch="store.resultFilter" />
        <button v-for="option in shownFilters" :key="option.value" type="button" :class="{ active: store.resultFilter === option.value }" :aria-pressed="store.resultFilter === option.value" @click="store.resultFilter = option.value">
          {{ option.label }}
        </button>
      </div>
      <div class="result-toolbar__actions">
        <button v-if="!narrow" class="btn-ghost" type="button" :disabled="!wrongCount" @click="jumpToWrong"><RotateCw :size="14" /> 下一道错题</button>
        <button class="btn-ghost" type="button" @click="store.showStandardAnswers = !store.showStandardAnswers">
          <EyeOff v-if="store.showStandardAnswers" :size="14" /><Eye v-else :size="14" />
          {{ store.showStandardAnswers ? '隐藏答案' : '显示答案' }}
        </button>
      </div>
    </div>

    <div ref="resultList" class="result-list-v2">
      <div v-for="(result, index) in displayedResults" :id="'review-' + result.question.id" :key="store.attemptId + ':' + result.question.id" class="result-row">
      <QuestionLine v-if="narrow" :number="index + 1" :text="result.question.stem" :note="verdict(result)" :alert="['wrong', 'partial'].includes(verdictKey(result))"
        :open="open === result.question.id" @toggle="toggle(result.question.id)" />
      <ResultReview
        v-if="!narrow || seen.has(result.question.id)"
        v-show="!narrow || open === result.question.id"
        :result="result"
        :index="index"
        :show-answer="store.showStandardAnswers"
        :assessment-pending="store.submitting"
        :ai-review-busy="Boolean(store.checkingQuestions[result.question.id])"
        :asset-url="result.question.visual ? store.assetUrls[result.question.visual.assetId] : undefined"
        :figure-urls="store.assetUrls"
        :knowledge-tags="knowledgeTagsFor(result.question.knowledgeIds)"
        @self-assess="store.selfAssessResult"
        @request-ai-review="store.requestReviewForResult"
        @open-knowledge="store.openStation('graph', $event)"
      />
      </div>
      <p v-if="!store.filteredResults.length" class="empty-panel muted">这个筛选下没有题目。</p>
    </div>
  </section>
</template>

<style scoped>
@media (max-width: 760px) {
  .result-page { padding-block: 14px 32px; }
  .result-top { gap: 20px; }
  .result-hero { padding: 16px 18px 10px; }
  .result-hero__score > .metric-xxl { margin: 0 0 0 -8px; font-size: 88px; line-height: 72px; }
  .result-hero__unit { font-size: 22px; }
  .result-hero > .muted { margin: 10px 0 14px; font-size: 13px; }
  .result-hero > .status-legend { gap: 0 20px; margin-top: 12px; }
  .result-hero > .plate__actions { gap: 0 24px; padding-top: 14px; width: 100%; }
  .result-hero > .plate__actions > .btn-dark { flex: 1 0 100%; height: 46px; }
  .result-hero > .plate__actions > :not(.btn-dark) { height: 44px; }
  .result-toolbar { flex-wrap: nowrap; gap: 16px; margin-top: 20px; }
  .result-toolbar .segmented { flex: 1; min-width: 0; }
  .result-toolbar__actions { flex: none; }
  .result-row { scroll-margin-top: var(--header-height); }
  .result-row > :deep(.result-review) { padding: 4px 0 18px; }
}
</style>
