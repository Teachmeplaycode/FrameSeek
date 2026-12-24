<script setup lang="ts">
import { Play, Upload } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import QuestionComposer from '../components/QuestionComposer.vue'
import QuestionTypePicker from '../components/QuestionTypePicker.vue'
import LiquidPill from '../components/LiquidPill.vue'
import QuestionPixels from '../components/QuestionPixels.vue'
import { useNarrow } from '../services/narrow'
import { useReviewStore } from '../stores/review'
import { PRACTICE_QUESTION_TYPES, type ParsedQuestion, type ReviewMode } from '../types'
import { isVisualOnlyQuestion } from '../services/questions/visualQuestion'
import { questionTypePickerOptions } from '../services/questions/typePickerOptions'
import { filterQuestionPool, practiceSectionLabel } from '../services/quiz/session'

const store = useReviewStore()
const narrow = useNarrow()
const composing = ref(!store.currentSet?.questions.length || store.composerRequested)
const hasBank = computed(() => !!store.currentSet?.questions.length)
watch(() => store.composerRequested, (wanted) => {
  if (wanted) {
    composing.value = true
    store.composerRequested = false
  }
}, { immediate: true })

const allTypeOptions = questionTypePickerOptions(PRACTICE_QUESTION_TYPES)

const reviewModeOptions: { label: string; description: string; value: ReviewMode }[] = [
  { label: '全题随机', description: '从当前启用题目中随机抽取', value: 'random' },
  { label: '错题优先', description: '先抽历史待巩固或最近答错的题', value: 'mistakes_first' },
  { label: '只练错题', description: '只抽历史待巩固或最近答错的题', value: 'mistakes_only' },
]

const groupBySource = computed(() => {
  const bank = store.currentSet
  return !!bank && /\.docx?$/i.test(bank.sourceFile) && bank.questions.some((question) => question.sourceSection?.trim())
})

function isUnfilteredVisual(question: ParsedQuestion) {
  return !groupBySource.value && isVisualOnlyQuestion(question)
}

const availableCount = computed(() => store.availableQuizQuestions.length)
const onlyVisualQuestions = computed(() => store.enabledQuestions.length > 0 && store.enabledQuestions.every(isUnfilteredVisual))
const hasVisualQuestions = computed(() => store.availableQuizQuestions.some(isUnfilteredVisual))
/** Read from a picture, but not clearly enough to be practised unseen. */
const leftOut = computed(() => store.currentSet?.questions.filter((question) => !question.ignored && question.ocrReviewState === 'needs_review').length ?? 0)
const maxCount = computed(() => Math.max(1, availableCount.value))
const currentCount = computed(() => Math.min(store.quizConfig.count, maxCount.value))

const activeMode = computed(() => reviewModeOptions.find((mode) => mode.value === store.quizConfig.reviewMode))
const activeModeDescription = computed(() => activeMode.value?.description ?? '')
const typeCounts = computed(() => {
  const counts = new Map<string, number>()
  const config = { ...store.quizConfig, types: [...PRACTICE_QUESTION_TYPES], sourceSections: undefined }
  const openMistakes = new Set(store.mistakes.filter((entry) => !entry.resolved).map((entry) => entry.questionId))
  for (const question of filterQuestionPool(store.enabledQuestions, config, store.reviewStats, openMistakes)) {
    if (isUnfilteredVisual(question)) continue
    const key = groupBySource.value ? practiceSectionLabel(question) : question.type
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
})
const typeOptions = computed(() => {
  if (groupBySource.value) {
    return [...typeCounts.value].map(([label, count]) => ({
      value: label,
      label,
      group: '原文题型',
      count,
      keywords: allTypeOptions.find((option) => option.label === label)?.keywords,
    }))
  }
  return allTypeOptions.flatMap((option) => {
    const count = typeCounts.value.get(option.value)
    return count ? [{ ...option, count }] : []
  })
})
const selectedTypes = computed(() => {
  if (!groupBySource.value) return store.quizConfig.types.filter((type) => typeCounts.value.has(type))
  if (store.quizConfig.sourceSections) return store.quizConfig.sourceSections
  return [...new Set(store.availableQuizQuestions.filter((question) => !isUnfilteredVisual(question)).map(practiceSectionLabel))]
})
const countPresets = computed(() => {
  const max = availableCount.value
  const presets = [10, 20, 50].filter((value) => value < max).map((value) => ({ label: String(value), value }))
  return [...presets, { label: `全部 ${max}`, value: max }]
})

const pickedTypes = computed(() => {
  const picked = new Set<string>(selectedTypes.value)
  return typeOptions.value.filter((option) => picked.has(option.value)).map((option) => option.label).join('、')
})

function openImport() {
  store.importMode = 'questions'
  store.openStation('import')
}

function setCount(value: number) {
  store.quizConfig.count = Math.max(1, Math.min(value, availableCount.value))
}

function updateCount(event: Event) {
  store.quizConfig.count = Number((event.target as HTMLInputElement).value)
}

function updateClozeRatio(event: Event) {
  store.quizConfig.clozeRatio = Number((event.target as HTMLInputElement).value)
}

function updateReviewMode(mode: ReviewMode) {
  store.setReviewMode(mode)
}

function updateTypes(types: string[]) {
  if (groupBySource.value) {
    const unavailable = (store.quizConfig.sourceSections ?? []).filter((section) => !typeCounts.value.has(section))
    store.setQuizSourceSections([...types, ...unavailable])
    return
  }
  const unavailable = store.quizConfig.types.filter((type) => !typeCounts.value.has(type))
  const selected = PRACTICE_QUESTION_TYPES.filter((type) => types.includes(type))
  store.setQuizTypes([...selected, ...unavailable])
}
</script>

<template>
  <section class="setup-page">
    <div v-if="composing" class="setup-card">
      <header class="setup-card__head page-head">
        <div>
          <h1>开始一轮练习</h1>
          <p v-if="!narrow" class="muted">描述你想练的内容，或粘贴一道原题。答题区会随题目调整。</p>
        </div>
        <div class="page-head__actions">
          <button v-if="!hasBank" class="btn-outline" type="button" @click="store.openLibrary()">从题库选题</button>
          <button class="btn-dark" type="button" :disabled="store.importing || store.submitting" @click="openImport"><Upload :size="16" aria-hidden="true" />导入文件</button>
        </div>
      </header>
      <QuestionComposer />
      <button v-if="hasBank" class="btn-ghost" type="button" @click="composing = false">返回当前题库选题</button>
    </div>
    <div v-else class="setup-card">
      <header class="setup-card__head">
        <h1>开始一轮练习</h1>
        <p v-if="narrow" class="muted setup-card__bank">{{ store.currentSet?.title }}</p>
        <p v-else class="muted">从「{{ store.currentSet?.title }}」里可用的 {{ availableCount }} 道题中抽取。</p>
        <p v-if="leftOut" class="muted small setup-card__left">有 {{ leftOut }} 道题识别得不够清楚，没有放进来。<button type="button" class="mini-command" @click="store.goTo(1)">去核对</button></p>
      </header>

      <div class="setup-body">
      <div class="setup-blocks">
      <div class="setup-block">
        <div class="setup-block__row">
          <span class="field-label">题量</span>
          <span class="count-display"><output>{{ availableCount ? currentCount : 0 }}</output><span class="muted"> / {{ availableCount }}</span></span>
        </div>
        <input type="range" min="1" :max="maxCount" :value="currentCount" :disabled="availableCount === 0" aria-label="题量" @input="updateCount" />
        <div class="chips">
          <button v-for="preset in countPresets" :key="preset.label" type="button" class="chip" :aria-pressed="currentCount === preset.value" :disabled="!availableCount" @click="setCount(preset.value)">{{ preset.label }}</button>
        </div>
      </div>

      <div class="setup-block">
        <span class="field-label">顺序</span>
        <div class="segmented segmented--wide" role="radiogroup" aria-label="抽题顺序">
          <LiquidPill :watch="store.quizConfig.reviewMode" />
          <button v-for="mode in reviewModeOptions" :key="mode.value" type="button" role="radio" :aria-checked="store.quizConfig.reviewMode === mode.value" :class="{ active: store.quizConfig.reviewMode === mode.value }" @click="updateReviewMode(mode.value)">{{ mode.label }}</button>
        </div>
        <p class="muted small">{{ activeModeDescription }}。目前有 {{ store.reviewQueueCount }} 道题待巩固。</p>
      </div>

      <div v-if="onlyVisualQuestions" class="setup-block">
        <span class="field-label">图片题</span>
        <p class="muted small">按题目截图作答。交卷后，视觉模型会结合题图和作答评分。</p>
      </div>
      <div v-else class="setup-block">
        <QuestionTypePicker
          v-if="typeOptions.length"
          :model-value="selectedTypes"
          :options="typeOptions"
          heading="练习题型"
          @update:model-value="updateTypes"
        />
        <p v-else class="muted small">当前范围内暂无可选题型。</p>
        <p v-if="hasVisualQuestions" class="muted small">图片框选题不受题型筛选影响。</p>
      </div>

      <div v-if="!onlyVisualQuestions" class="setup-block">
        <label class="switch-row">
          <span>
            <span class="field-label">AI 动态考法</span>
            <span class="muted small">内容与题库原题一致，由 AI 动态调整为最适合的交互界面（节点、配对、排序、参数、曲线、快捷键、时间轴等）</span>
          </span>
          <input v-model="store.quizConfig.enableDynamicUi" type="checkbox" class="switch-input" />
        </label>
      </div>

      <div v-if="!onlyVisualQuestions" class="setup-block">
        <label class="switch-row">
          <span>
            <span class="field-label">挖空默写</span>
            <span class="muted small">把部分简答题改成关键词填空，用来背定义</span>
          </span>
          <input v-model="store.quizConfig.enableCloze" type="checkbox" class="switch-input" />
        </label>
        <div v-if="store.quizConfig.enableCloze" class="setup-block__row">
          <span class="muted small">挖空密度</span>
          <input type="range" min="0.2" max="0.35" step="0.01" :value="store.quizConfig.clozeRatio" aria-label="挖空密度" @input="updateClozeRatio" />
          <span class="num">{{ Math.round(store.quizConfig.clozeRatio * 100) }}%</span>
        </div>
      </div>

      </div>
      <section class="setup-plate plate ink" aria-label="本轮练习">
        <p class="plate__label pixel">本轮练习</p>
        <p class="plate__figure pixel"><strong>{{ availableCount ? currentCount : 0 }}</strong><span>/ {{ availableCount }} 道题</span></p>
        <QuestionPixels v-if="availableCount" :cells="[{ tone: 'lit', count: currentCount }, { tone: 'dark', count: availableCount - currentCount }]"
          :width="330" :height="86" :largest="36" :label="`${availableCount} 道题里抽 ${currentCount} 道`" />
        <dl>
          <div><dt>顺序</dt><dd>{{ activeMode?.label }}</dd></div>
          <div v-if="pickedTypes"><dt>题型</dt><dd>{{ pickedTypes }}</dd></div>
          <div v-if="store.quizConfig.enableDynamicUi && !onlyVisualQuestions"><dt>考法</dt><dd>AI 动态界面</dd></div>
          <div v-if="store.quizConfig.enableCloze && !store.quizConfig.enableDynamicUi && !onlyVisualQuestions"><dt>挖空</dt><dd>密度 {{ Math.round(store.quizConfig.clozeRatio * 100) }}%</dd></div>
        </dl>
        <footer class="plate__actions">
          <button class="btn-dark btn-lg" type="button" :disabled="availableCount === 0" @click="store.startQuiz()">
            <Play :size="18" /> 开始作答
          </button>
          <button v-if="store.quizQuestions.length && !store.results.length" class="btn-outline" type="button" @click="store.unlockTo(3)">回到进行中的一轮</button>
          <button v-else-if="store.keptRound" class="btn-outline" type="button" @click="store.resumeRound()">回到没交卷的一轮</button>
          <button v-if="!store.quizQuestions.length || store.results.length" type="button" class="btn-ghost"
            @click="composing = true">按要求出题</button>
        </footer>
      </section>
      </div>
    </div>
  </section>
</template>

<style scoped>
.setup-card__left { display: flex; flex-wrap: wrap; align-items: center; gap: 0 12px; }
@media (max-width: 760px) {
  .setup-page { padding-block: 14px 32px; }
  .setup-card__head { margin-bottom: 14px; }
  .setup-card__head h1 { font-size: 22px; }
  .setup-card__head.page-head { gap: 10px; margin-bottom: 14px; }
  .setup-card__head .page-head__actions { flex-wrap: nowrap; gap: 20px; width: 100%; }
  .setup-card__head .page-head__actions > .btn-dark { flex: 1; order: -1; height: 46px; }
  .setup-card__head p { margin-top: 2px; font-size: 13px; }
  .setup-card__bank { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .setup-body { gap: 12px; }
  .setup-plate { gap: 14px; padding: 18px; }
  .setup-plate > .plate__label { display: none; }
  .setup-plate :deep(.plate__figure > :first-child) { margin-left: -4px; font-size: 55px; line-height: 45px; }
  .setup-plate .plate__actions { gap: 4px 28px; width: 100%; padding-top: 0; }
  .setup-plate .plate__actions > .btn-dark { flex: 1 0 100%; }
  .setup-blocks > .setup-block:first-child { border-top: 0; }
}
</style>
