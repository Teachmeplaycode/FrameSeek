<script setup lang="ts">
import { ArrowRight, Check, CircleCheck, ClipboardList, History, Layers, ListChecks, ListOrdered, Shuffle } from 'lucide-vue-next'
import { computed } from 'vue'
import QuestionTypePicker from '../components/QuestionTypePicker.vue'
import { useReviewStore } from '../stores/review'
import { PRACTICE_QUESTION_TYPES, type ReviewMode } from '../types'
import { suspectJudgment } from '../services/questions/questionTypes'
import { isVisualOnlyQuestion } from '../services/questions/visualQuestion'
import { filterQuestionPool, practiceSectionLabel } from '../services/quiz/session'
import { hasQuestionAnswer } from '../stores/reviewHelpers'
import { roundTitle, freshRound } from '../services/quiz/rounds'

const store = useReviewStore()
const modes = [
  { value: 'instant', name: '逐题练习', help: '答完看解析，手动下一题', icon: CircleCheck },
  { value: 'submit', name: '整套自测', help: '交卷后统一判分', icon: ClipboardList },
] as const
const ranges: { value: ReviewMode; label: string }[] = [
  { value: 'random', label: '全部' }, { value: 'unseen', label: '未做' },
  { value: 'mistakes_only', label: '历史错题' }, { value: 'marked', label: '没把握' },
]
const counts = computed(() => ranges.map(option => ({ ...option, count: filterQuestionPool(
  store.enabledQuestions, { ...store.quizConfig, reviewMode: option.value }, store.reviewStats, store.markedIds,
).length })))
const grading = computed(() => store.quizConfig.grading ?? store.uiPrefs.gradingMode)
const available = computed(() => store.availableQuizQuestions.length)
const count = computed(() => Math.min(store.quizConfig.count, available.value))
const presets = computed(() => [10, 20, 50].filter(n => n < available.value))
const suspects = computed(() => store.currentSet?.questions.filter(suspectJudgment).length ?? 0)
const visual = computed(() => store.availableQuizQuestions.some(isVisualOnlyQuestion))
const hasShort = computed(() => store.availableQuizQuestions.some(q => q.type === 'short' && !isVisualOnlyQuestion(q)))
const sections = computed(() => {
  const stats = new Map(store.reviewStats.map(s => [s.questionId, s]))
  const groups = new Map<string, { value: string; label: string; count: number; done: number; wrong: number; group: string }>()
  for (const q of store.enabledQuestions) {
    const label = practiceSectionLabel(q)
    const entry = groups.get(label) ?? { value: label, label, count: 0, done: 0, wrong: 0, group: '题库题型' }
    const stat = stats.get(q.id)
    entry.count++
    if (stat) entry.done++
    if (stat?.lastStatus === 'wrong' || stat?.lastStatus === 'partial') entry.wrong++
    groups.set(label, entry)
  }
  return [...groups.values()]
})
const selected = computed(() => store.quizConfig.sourceSections ?? [...new Set(filterQuestionPool(
  store.enabledQuestions, { ...store.quizConfig, reviewMode: 'random' },
).map(practiceSectionLabel))])
const all = computed(() => sections.value.every(row => selected.value.includes(row.label)))
const paused = computed(() => store.savedPractice ?? store.currentDraft())
const resumedCount = computed(() => paused.value?.questions.filter(q => hasQuestionAnswer(q, paused.value?.answers[q.id])).length ?? 0)

function choose(labels: string[]) {
  store.setQuizTypes([...PRACTICE_QUESTION_TYPES])
  if (labels.length !== sections.value.length) store.setQuizSourceSections(labels)
  store.quizConfig.count = Math.max(1, available.value)
}

function range(value: ReviewMode) {
  store.setReviewMode(value)
  store.quizConfig.count = Math.max(1, available.value)
}

function resume() {
  if (store.savedPractice) store.resumePractice(store.savedPractice)
  else store.unlockTo(3)
}
</script>

<template>
  <section class="setup-page">
    <div class="practice-wrap">
      <header class="practice-head">
        <div><h1>开始一轮练习</h1><p>{{ store.currentSet?.title }}</p></div>
        <button v-if="store.latestAttempt && !paused" class="btn-outline btn-sm" @click="store.openReview()"><History :size="15" /> 上次复盘</button>
      </header>
      <div v-if="paused" class="resume-line">
        <div><strong>{{ roundTitle(paused.round ?? freshRound(), (paused.round?.grading ?? store.uiPrefs.gradingMode) === 'instant') }} · 已答 {{ resumedCount }} / {{ paused.questions.length }}</strong>
          <p>上次停在第 {{ paused.activeQuestionIndex + 1 }} 题{{ paused.deferred?.length ? '，另存 ' + paused.deferred.length + ' 题' : '' }}</p></div>
        <button class="btn-dark" @click="resume">继续作答 <ArrowRight :size="16" /></button>
      </div>
      <div class="practice-sheet">
        <section class="section-list" aria-label="按题型练习">
          <div class="row-head">
            <h2>选择题型</h2>
            <QuestionTypePicker v-if="sections.length > 1" class="multi" :model-value="selected" :options="sections"
              heading="练习题型" trigger-label="多选题型" required @update:model-value="choose" />
          </div>
          <button v-if="sections.length > 1" class="bank-row" :aria-pressed="all" @click="choose(sections.map(s => s.label))">
            <Layers :size="18" /><span>全部题型</span><b>{{ store.enabledQuestions.length }} 题</b><Check :size="16" />
          </button>
          <button v-for="row in sections" :key="row.label" class="bank-row"
            :aria-pressed="(!all || sections.length === 1) && selected.includes(row.label)" @click="choose([row.label])">
            <ListChecks :size="18" />
            <span>{{ row.label }}<small>已做 {{ row.done }} / {{ row.count }}<template v-if="row.wrong"> · 待订正 {{ row.wrong }}</template></small></span>
            <b>{{ row.count }} 题</b><Check :size="16" />
          </button>
          <p v-if="store.currentSet && store.currentSet.questions.length > store.enabledQuestions.length" class="footnote">
            {{ store.currentSet.questions.length - store.enabledQuestions.length }} 题暂不可练习
            <button @click="store.goTo(1)">去核对</button>
          </p>
          <p v-if="suspects" class="footnote">其中 {{ suspects }} 道判断题的答案是长文本，请在核对页点「按原件复查」确认题型。</p>
          <p v-if="visual" class="footnote">图片题保留原图，交卷时可结合题图和作答评分。</p>
        </section>
        <section class="parameters" aria-label="练习设置">
          <h2>练习方式</h2>
          <div class="mode-pair">
            <button v-for="mode in modes" :key="mode.value" :aria-pressed="grading === mode.value" @click="store.quizConfig.grading = mode.value">
              <strong><component :is="mode.icon" :size="16" />{{ mode.name }}</strong><small>{{ mode.help }}</small>
            </button>
          </div>
          <div class="row-head"><h2>范围</h2>
            <button class="order" @click="store.quizConfig.order = store.quizConfig.order === 'shuffle' ? 'original' : 'shuffle'">
              <Shuffle v-if="store.quizConfig.order === 'shuffle'" :size="14" /><ListOrdered v-else :size="14" />
              {{ store.quizConfig.order === 'shuffle' ? '随机顺序' : '原文顺序' }}
            </button>
          </div>
          <div class="range-pair" role="group" aria-label="练习范围">
            <button v-for="item in counts" :key="item.value" :aria-label="'范围 · ' + item.label + ' ' + item.count" :aria-pressed="store.quizConfig.reviewMode === item.value || (item.value === 'random' && store.quizConfig.reviewMode === 'mistakes_first')"
              @click="range(item.value)">{{ item.label }} <span>{{ item.count }}</span></button>
          </div>
          <div v-if="available" class="quantity">
            <div class="row-head"><h2>题量</h2><output>{{ count }} <small>/ {{ available }}</small></output></div>
            <input type="range" aria-label="题量" min="1" :max="available" v-model.number="store.quizConfig.count" />
            <div class="presets"><button v-for="n in presets" :key="n" :aria-pressed="count === n" @click="store.quizConfig.count = n">{{ n }}</button>
              <button :aria-pressed="count === available" @click="store.quizConfig.count = available">全部 {{ available }}</button></div>
          </div>
          <p v-else class="footnote" role="status">{{ store.quizConfig.reviewMode === 'marked' ? '答题时标记「没把握」，交卷后就能在这里重练。' : '当前范围没有可练习的题，试试其他题型或范围。' }}</p>
          <details v-if="hasShort || store.quizConfig.reviewMode === 'random' || store.quizConfig.reviewMode === 'mistakes_first'">
            <summary>更多设置{{ store.quizConfig.enableCloze && hasShort ? ' · 挖空默写' : '' }}{{ store.quizConfig.reviewMode === 'mistakes_first' ? ' · 错题优先' : '' }}</summary>
            <label v-if="store.quizConfig.reviewMode === 'random' || store.quizConfig.reviewMode === 'mistakes_first'">
              <input type="checkbox" :checked="store.quizConfig.reviewMode === 'mistakes_first'" @change="store.setReviewMode(store.quizConfig.reviewMode === 'random' ? 'mistakes_first' : 'random')" />错题优先
            </label>
            <label v-if="hasShort"><input v-model="store.quizConfig.enableCloze" type="checkbox" />简答题挖空默写</label>
            <label v-if="hasShort && store.quizConfig.enableCloze">挖空密度 <input type="range" min="0.2" max="0.35" step="0.01" v-model.number="store.quizConfig.clozeRatio" aria-label="挖空密度" />{{ Math.round(store.quizConfig.clozeRatio * 100) }}%</label>
          </details>
        </section>
        <div class="start-dock">
          <button class="btn-dark start" aria-label="开始作答" :disabled="!available" @click="store.startQuiz()">
            {{ paused ? '另开一轮' : '开始作答' }} · {{ selected.length === 1 ? selected[0] + ' ' : '' }}{{ count }} 题 <ArrowRight :size="17" />
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.practice-wrap { width: min(960px, 100%); margin: auto; font-variant-numeric: tabular-nums; }
.practice-head, .resume-line, .row-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.practice-head, .resume-line { flex-wrap: wrap; margin-bottom: 20px; }
h1, h2, p { margin: 0; }
h1 { font-size: clamp(23px, 3vw, 30px); letter-spacing: -.03em; }
h2 { font-size: 15px; font-weight: 650; }
p, small, summary, label { color: var(--muted); font-size: 13px; line-height: 1.6; }
p { margin-top: 5px; overflow-wrap: anywhere; }
button:where(:not(.btn-outline, .btn-dark)) { color: inherit; font: inherit; cursor: pointer; border: 0; background: none; }
button:disabled { cursor: default; }
button.btn-dark { color: var(--study-accent-ink, var(--panel-solid)); background: var(--study-accent, var(--ink)); }
.resume-line { padding: 14px 18px; border: 1px solid var(--line-strong); background: var(--soft); border-radius: 12px; }
.resume-line p { margin: 0; }
.practice-sheet { --space: clamp(18px, 2.6vw, 30px); display: grid; grid-template-columns: 46% 1fr; grid-template-rows: 1fr auto; background: var(--panel-solid); border: 1px solid var(--line); border-radius: 16px; overflow: clip; box-shadow: var(--shadow); }
.section-list, .parameters { padding: var(--space); min-width: 0; }
.section-list { grid-row: 1 / 3; background: color-mix(in srgb, var(--soft) 65%, var(--panel-solid)); border-right: 1px solid var(--line); }
.start-dock { padding: 12px var(--space) var(--space); }
.section-list .row-head { margin-bottom: 14px; }
.multi :deep(.type-picker-trigger) { border: none; padding: 3px 0 3px 8px; gap: 4px; width: auto; min-height: 26px; font-size: 13px; background: transparent; color: var(--muted); }
.multi :deep(.type-picker-trigger__summary) { display: none; }
.bank-row { display: grid; grid-template-columns: auto 1fr auto 16px; text-align: left; align-items: center; gap: 12px; width: 100%; padding: 14px; margin-block: 5px; font-size: 15px; border-radius: 10px; border: 1px solid transparent; }
.bank-row span { font-weight: 600; overflow-wrap: anywhere; }
.bank-row b { font-weight: 500; }
.bank-row small, .mode-pair small { display: block; font-size: 12px; margin-top: 4px; font-weight: 400; }
.bank-row[aria-pressed=false] svg:last-child { visibility: hidden; }
.bank-row:hover, .parameters button:not(.start):hover { background: var(--paper-deep); }
.bank-row[aria-pressed=true], .mode-pair button[aria-pressed=true] { border-color: var(--ink-soft); background: var(--panel-solid); box-shadow: var(--shadow); }
.footnote { font-size: 12px; margin: 12px 0 0; }
.footnote button { text-decoration: underline; text-underline-offset: 3px; }
.parameters { display: flex; flex-direction: column; gap: 12px; padding-bottom: 6px; }
.mode-pair, .range-pair, .presets { display: flex; gap: 7px; flex-wrap: wrap; }
.mode-pair { margin-bottom: 6px; }
.mode-pair button, .range-pair button, .presets button { padding: 8px; font-size: 13px; border-radius: 8px; border: 1px solid var(--line); flex: auto; }
.mode-pair button { padding: 13px; text-align: left; flex: 1 1 112px; }
.mode-pair button[aria-pressed=true] { background: var(--soft); }
.mode-pair strong, .order, label { display: flex; gap: 6px; align-items: center; }
.mode-pair strong { font-size: 15px; }
.range-pair span { opacity: .8; }
.range-pair button[aria-pressed=true], .presets button[aria-pressed=true] { background: var(--blue-wash); border-color: transparent; font-weight: 600; }
.order { padding: 4px; color: var(--muted); font-size: 13px; }
.quantity { display: grid; gap: 9px; margin: 5px 0 0; }
.quantity output { font-size: 21px; font-weight: 600; }
input { accent-color: var(--ink); }
input[type=range] { width: 100%; min-width: 0; margin: 3px 0; }
summary { cursor: pointer; }
label { margin-top: 7px; }
.start { width: 100%; margin-top: auto; min-height: 46px; font-size: 15px; font-weight: 600; }
@media(max-width: 740px) {
  .practice-sheet { grid-template-columns: 1fr; grid-template-rows: auto; }
  .section-list { grid-row: auto; border: 0; border-bottom: 1px solid var(--line); }
  .start-dock { position: sticky; bottom: 0; z-index: 1; padding-block: 10px; border-top: 1px solid var(--line); background: var(--panel-solid); }
  .parameters { padding-bottom: 14px; }
  .setup-page { padding-block: 16px 34px; }
  .bank-row { padding: 9px; gap: 8px; margin: 2px 0; }
  .section-list .row-head { margin-bottom: 5px; }
  .range-pair button { padding-inline: 5px; }
  .mode-pair button { padding: 10px; }
}
</style>
