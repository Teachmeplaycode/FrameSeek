<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Eye, EyeOff, RotateCw, RotateCcw, Shuffle } from 'lucide-vue-next'
import ResultReview from '../components/ResultReview.vue'
import RoundSummary from '../components/RoundSummary.vue'
import { useReviewStore } from '../stores/review'
import { countsForScore, outcome, retryQuestions, roundTitle } from '../services/quiz/rounds'
import type { ResultFilter } from '../types'
import { isScoreIncluded } from '../services/grading/grader'
import { needsLanguageReview } from '../services/judge/languageReview'
import { explanationComplete } from '../services/questions/choiceReasons'
import { applyQuestionExplanation } from '../services/questions/questionExplanation'

const store = useReviewStore()
const resultList = ref<HTMLElement | null>(null)
const wrongJumpIndex = ref(0)

const filterOptions: { label: string; value: ResultFilter }[] = [
  { label: '全部', value: 'all' },
  { label: '错题', value: 'wrong' },
  { label: '部分正确', value: 'partial' },
  { label: '未答', value: 'unanswered' },
  { label: '待复核', value: 'review' },
  { label: '正确', value: 'correct' },
]

const displayedResults = computed(() => {
  const currentQuestions = new Map(store.currentSet?.questions.map((question) => [question.id, question]))
  return store.filteredResults.map((result) => {
    const current = currentQuestions.get(result.question.id)
    if (!current || explanationComplete(result.question)) return result
    const question = { ...result.question }
    return applyQuestionExplanation(question, current) ? { ...result, question } : result
  })
})

const progress = computed(() => store.practiceProgress)
const originalIndex = computed(() => new Map(store.results.map((r, i) => [r.question.id, i])))
const wrongCount = computed(() => store.results.filter(r => outcome(r) === 'wrong').length)
const autoGradedCount = computed(() => store.results.filter(r => store.latestAttempt?.round
  ? countsForScore(r, store.round) : isScoreIncluded(r) && outcome(r) !== 'unanswered' && outcome(r) !== 'review').length)
const scoreCaption = computed(() => {
  if (!autoGradedCount.value) return '本轮暂无可计入的分数'
  const answered = store.results.filter(r => outcome(r) !== 'unanswered').length
  if (!store.latestAttempt?.round) return '历史成绩 · 已答 ' + answered + ' 题'
  const skipped = store.results.filter(r => outcome(r) === 'unanswered' && countsForScore(r, store.round)).length
  return autoGradedCount.value + ' 题计分' + (skipped ? ' · ' + skipped + ' 题未答计零分' : '')
})
const completed = computed(() => Object.values(progress.value.pending).every(ids => !ids.length))
const tasks = computed(() => (['wrong', 'partial', 'unanswered', 'unsure'] as const).flatMap(group => {
  const ids = progress.value.pending[group]
  if (!ids.length) return []
  const pool = retryQuestions(store.currentSet, ids, store.results)
  const essay = pool.length && pool.every(q => q.type === 'writing')
  const prefix = { wrong: store.round.pass ? '继续订正' : '订正本轮', partial: essay ? '修改' : '修改部分正确的',
    unanswered: essay ? '继续写' : '补做', unsure: '重练没把握的' }[group]
  return [{ group, count: pool.length, label: prefix + ' ' + pool.length + (essay ? ' 篇' : ' 道'), blocked: ids.length - pool.length }]
}))
const blocked = computed(() => tasks.value.reduce((sum, item) => sum + item.blocked, 0))
watch([() => store.attemptId, () => store.slideIndex, () => store.submitting, () => progress.value.pending.wrong.slice(0, 3).join(',')], () => {
  if (store.slideIndex === 4 && !store.submitting && store.attemptId) store.prepareCorrections(progress.value.pending.wrong)
}, { immediate: true })
const reviewFailed = computed(() => store.results.some((result) => needsLanguageReview(result) && result.detail.startsWith('AI 判题未完成')))
const statusParts = computed(() => {
  const count = (status: string) => store.results.filter((result) => outcome(result) === status).length
  return [
    { key: 'correct', label: '答对', count: count('correct') },
    { key: 'partial', label: '部分对', count: count('partial') },
    { key: 'wrong', label: '答错', count: count('wrong') },
    { key: 'unanswered', label: '未答', count: count('unanswered') },
    { key: 'review', label: '待复核', count: count('review') },
  ].filter((part) => part.count)
})

const hintedCount = computed(() => store.results.filter((result) => result.hintsUsed).length)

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
  cards[targetIndex].scrollIntoView({ behavior: 'smooth', block: 'start' })
  wrongJumpIndex.value = (targetIndex + 1) % cards.length
}
</script>

<template>
  <section class="result-page">
    <p v-if="store.answerReviewProgress" class="banner" role="status">
      正在补判本轮作答 · {{ store.answerReviewProgress.completed }} / {{ store.answerReviewProgress.total }}
    </p>
    <div v-else-if="reviewFailed" class="banner">
      部分题目的 AI 判题未完成。
      <button class="btn-outline btn-sm" type="button" :disabled="store.submitting" @click="store.openReview(true)">重试 AI 判题</button>
    </div>
    <p v-if="store.error" class="banner banner--error" role="alert">{{ store.error }}</p>
    <div class="result-top">
      <header class="result-hero card">
        <div class="round-context">{{ roundTitle(store.round, store.gradingMode === 'instant') }} · {{ store.results.length }} 题
          <span v-if="store.round.previous">首次 {{ progress.initialScore }} 分 · 共 {{ progress.total }} 题</span>
        </div>
        <div class="result-hero__score">
          <span class="metric-xxl">{{ autoGradedCount ? store.score : '—' }}</span>
          <span class="result-hero__unit">{{ autoGradedCount ? '分' : '' }}</span>
        </div>
        <p class="muted">{{ scoreCaption }}<template v-if="hintedCount"> · {{ hintedCount }} 题用过提示，已按比例折算</template></p>
        <div class="status-split" role="img" :aria-label="statusParts.map((part) => `${part.label} ${part.count}`).join('，')">
          <i v-for="part in statusParts" :key="part.key" :class="`status-${part.key}`" :style="{ flexGrow: part.count }" />
        </div>
        <dl class="status-legend">
          <div v-for="part in statusParts" :key="part.key"><dt><i :class="`status-${part.key}`" />{{ part.label }}</dt><dd>{{ part.count }}</dd></div>
        </dl>
        <p v-if="completed" class="round-done" role="status">{{ progress.initialWrong ? '最初错的 ' + progress.initialWrong + ' 道都改对了。' : '全部答对。' }}本轮完成！</p>
        <p v-else-if="store.round.previous && progress.initialWrong && !progress.pending.wrong.length && progress.pending.unanswered.length && !progress.pending.partial.length && !progress.pending.review.length" class="round-note">
          错题已订正，还有 {{ progress.pending.unanswered.length }} 道未答。
        </p>
        <p v-else-if="store.round.previous && progress.initialWrong" class="round-note">首次答错 {{ progress.initialWrong }} 道 · 目前待订正 {{ progress.pending.wrong.length }} 道</p>
        <p v-if="progress.pending.review.length" class="round-note">还有 {{ progress.pending.review.length }} 道待复核，暂不计入错题。</p>
        <p v-if="blocked" class="round-note">{{ blocked }} 道题已停用或需要核对，暂时无法重练。</p>
        <footer class="result-hero__actions">
          <template v-for="(task, i) in tasks" :key="task.group">
            <button v-if="task.count" :class="i ? 'btn-outline' : 'btn-dark'" type="button" :disabled="store.submitting" @click="store.retryGroup(task.group)">
              <RotateCcw v-if="!i" :size="16" /> {{ task.label }}
            </button>
          </template>
          <button v-if="store.savedPractice" class="btn-outline" :disabled="store.submitting" @click="store.resumePractice(store.savedPractice)">继续暂存的 {{ store.savedPractice.questions.length }} 题</button>
          <button v-if="completed" class="btn-dark" type="button" @click="store.openStation('library')">结束练习</button>
        </footer>
        <div class="more-practice">
          <button class="btn-ghost" type="button" :disabled="store.submitting" @click="store.goTo(2)"><Shuffle :size="15" /> 重新选题</button>
          <span v-if="tasks.some(t => t.group === 'wrong')">订正时逐题看解析</span>
        </div>
      </header>

      <RoundSummary />
    </div>

    <div class="result-toolbar">
      <div class="segmented" aria-label="筛选结果">
        <button v-for="option in filterOptions" :key="option.value" type="button" :class="{ active: store.resultFilter === option.value }" :aria-pressed="store.resultFilter === option.value" @click="store.resultFilter = option.value">
          {{ option.label }} {{ option.value === 'all' ? store.results.length : statusParts.find(s => s.key === option.value)?.count ?? 0 }}
        </button>
      </div>
      <div class="result-toolbar__actions">
        <button class="btn-ghost" type="button" :disabled="!wrongCount" @click="jumpToWrong"><RotateCw :size="14" /> 下一道错题</button>
        <button class="btn-ghost" type="button" @click="store.showStandardAnswers = !store.showStandardAnswers">
          <EyeOff v-if="store.showStandardAnswers" :size="14" /><Eye v-else :size="14" />
          {{ store.showStandardAnswers ? '隐藏答案' : '显示答案' }}
        </button>
      </div>
    </div>

    <div ref="resultList" class="result-list-v2">
      <ResultReview
        v-for="(result, index) in displayedResults"
        :key="store.attemptId + ':' + result.question.id"
        :result="result"
        :index="originalIndex.get(result.question.id) ?? index"
        :show-answer="store.showStandardAnswers"
        :assessment-pending="store.submitting"
        :ai-review-busy="Boolean(store.checkingQuestions[result.question.id])"
        :asset-url="result.question.visual ? store.assetUrls[result.question.visual.assetId] : undefined"
        :figure-urls="store.assetUrls"
        @self-assess="store.selfAssessResult"
        @request-ai-review="store.requestReviewForResult"
      />
      <p v-if="!store.filteredResults.length" class="empty-panel muted">这个筛选下没有题目。</p>
    </div>
  </section>
</template>

<style scoped>
.round-context, .more-practice { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; justify-content: space-between; font-size: 13px; font-variant-numeric: tabular-nums; }
.round-context { font-weight: 600; }
.round-context span, .round-note, .more-practice { color: var(--muted); font-weight: 400; }
.more-practice button { padding-left: 0; }
.status-unanswered { background: var(--line-strong); }
.status-correct { background: #38836b; }
.status-wrong { background: #c8543d; }
.round-done { background: color-mix(in srgb, #38836b 11%, var(--panel-solid)); padding: 12px; border-radius: 9px; font-weight: 600; }
.round-note { font-size: 13px; }
.result-hero__actions:empty { display: none; }
.result-toolbar .segmented { flex-wrap: wrap; gap: 3px; }
.result-toolbar .segmented button { white-space: nowrap; }
.result-top .result-hero { border-radius: 16px; }
.result-top { grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); }
@media(max-width: 840px) { .result-top { grid-template-columns: minmax(0, 1fr); } }
@media(max-width: 580px) {
  .result-toolbar .segmented { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); width: 100%; border-radius: 12px; }
  .result-toolbar .segmented button { padding-inline: 3px; min-height: 35px; border-radius: 9px; }
}
</style>
