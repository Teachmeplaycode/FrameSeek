<script setup lang="ts">
import BackupBank from '../components/BackupBank.vue'
import NoteSourceLink from '../components/NoteSourceLink.vue'
import ReviewLearning from '../components/ReviewLearning.vue'
import { buildLearningAttempt } from '../services/learning/trace'
import { localStudy } from '../services/learning/recommendations'
import { hasShortDrawing } from '../services/quiz/answerLayout'
import { computed, nextTick, ref, watch } from 'vue'
import { Check, ChevronDown, MessageCircleQuestion, RotateCcw, Swords, Trash2, Undo2 } from 'lucide-vue-next'
import { useNarrow } from '../services/narrow'
import { useOneOpen } from '../services/oneOpen'
import { useReviewStore } from '../stores/review'
import QuestionReferenceLink from '../components/QuestionReferenceLink.vue'
import QuestionVisualImage from '../components/QuestionVisualImage.vue'
import QuestionFigures from '../components/QuestionFigures.vue'
import MathText from '../components/MathText.vue'
import MathAnswerView from '../components/MathAnswerView.vue'
import AnswerTextEditor from '../components/AnswerTextEditor.vue'
import QuestionTutor from '../components/QuestionTutor.vue'
import QuestionActionMenu from '../components/QuestionActionMenu.vue'
import QuestionLine from '../components/QuestionLine.vue'
import LiquidPill from '../components/LiquidPill.vue'
import QuestionPixels from '../components/QuestionPixels.vue'
import type { TutorMessage } from '../services/assist/questionTutor'
import { MISTAKE_REASONS, RESOLVE_STREAK } from '../services/mistakes/mistakeBook'
import { isChoiceQuestion, isVisualOnlyQuestion, visualQuestionTypeLabel } from '../services/questions/visualQuestion'
import { orderedChoice, orderedAnswerText } from '../services/questions/orderedChoice'
import { isMathQuestionType } from '../services/questions/mathResponse'
import type { MathQuestionType, MistakeEntry, MistakeReason, ParsedQuestion, QuestionType } from '../types'

type StatusFilter = 'open' | 'resolved' | 'all'

const store = useReviewStore()
const narrow = useNarrow()
const filtering = ref(false)
const status = ref<StatusFilter>('open')
const reason = ref<MistakeReason | 'none' | ''>('')
const type = ref<QuestionType | ''>('')
const KNOWLEDGE_PREVIEW_LIMIT = 6
const knowledge = ref('')
const showAllKnowledge = ref(false)
const notes = ref<Record<string, string>>({})
const noteState = ref<Record<string, 'saving' | 'saved'>>({})
const activeTutorQuestionId = ref<string | null>(null)
const tutorHistoryById = ref<Record<string, TutorMessage[]>>({})
const activeTutorEntry = computed(() => entries.value.find((item) => item.questionId === activeTutorQuestionId.value))
let noteTimers: Record<string, ReturnType<typeof setTimeout>> = {}
let noteSavedTimers: Record<string, ReturnType<typeof setTimeout>> = {}

const questionById = computed(() => {
  const map = new Map<string, ParsedQuestion>()
  for (const question of store.currentSet?.archivedQuestions ?? []) map.set(question.id, question)
  for (const question of store.currentSet?.questions ?? []) map.set(question.id, question)
  return map
})
const entries = computed(() => store.mistakes
  .filter((entry) => questionById.value.has(entry.questionId))
  .sort((a, b) => Number(a.resolved) - Number(b.resolved) || b.wrongCount - a.wrongCount || b.lastWrongAt - a.lastWrongAt))
const byStatus = computed(() => entries.value.filter((entry) => status.value === 'all' || (status.value === 'open') !== entry.resolved))
const visible = computed(() => byStatus.value.filter((entry) => {
  const question = questionById.value.get(entry.questionId)!
  if (reason.value === 'none' ? entry.reason : reason.value && entry.reason !== reason.value) return false
  if (type.value && question.type !== type.value) return false
  if (knowledge.value && !question.knowledgeIds?.includes(knowledge.value)) return false
  return true
}))
const { open, seen, show, toggle } = useOneOpen((id) => 'mistake-' + id, () => visible.value.map((entry) => entry.questionId))
const enabledIds = computed(() => new Set(store.enabledQuestions.map((question) => question.id)))
const backupError = ref('')
const backupIds = computed(() => visible.value.map(entry => entry.questionId).filter(id => enabledIds.value.has(id)))
const practiceIds = computed(() => visible.value.filter((entry) => !entry.resolved && enabledIds.value.has(entry.questionId)).map((entry) => entry.questionId))
const openCount = computed(() => entries.value.filter((entry) => !entry.resolved).length)
const resolvedCount = computed(() => entries.value.length - openCount.value)

watch(
  [() => store.focusMistakeQuestionId, entries],
  ([targetId, list]) => {
    if (!targetId) return
    const match = list.find((entry) => entry.questionId === targetId)
    if (!match) return
    reason.value = ''
    type.value = ''
    knowledge.value = ''
    if (match.resolved && status.value === 'open') {
      status.value = 'all'
    } else if (!match.resolved && status.value === 'resolved') {
      status.value = 'open'
    }
    store.focusMistakeQuestionId = null
    if (narrow.value) void show(targetId)
    else void nextTick(() => document.getElementById('mistake-' + targetId)?.scrollIntoView?.({ block: 'center' }))
  },
  { immediate: true },
)

function countBy<T extends string>(pick: (entry: MistakeEntry, question: ParsedQuestion) => T[] | T | undefined) {
  const counts = new Map<T, number>()
  for (const entry of byStatus.value) {
    const value = pick(entry, questionById.value.get(entry.questionId)!)
    for (const key of Array.isArray(value) ? value : value ? [value] : []) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}
const reasonCounts = computed(() => countBy((entry) => entry.reason ?? ('none' as const)))
const typeCounts = computed(() => countBy((_, question) => question.type))
const knowledgeCounts = computed(() => countBy((_, question) => question.knowledgeIds ?? []))
const knowledgeOptions = computed(() => store.knowledgePoints.filter((point) => knowledgeCounts.value.has(point.id))
  .sort((a, b) => (knowledgeCounts.value.get(b.id) ?? 0) - (knowledgeCounts.value.get(a.id) ?? 0)))
const visibleKnowledgeOptions = computed(() => {
  if (showAllKnowledge.value || knowledgeOptions.value.length <= KNOWLEDGE_PREVIEW_LIMIT) {
    return knowledgeOptions.value
  }
  const head = knowledgeOptions.value.slice(0, KNOWLEDGE_PREVIEW_LIMIT)
  if (!knowledge.value || head.some((item) => item.id === knowledge.value)) return head
  const selected = knowledgeOptions.value.find((item) => item.id === knowledge.value)
  return selected ? [...head.slice(0, KNOWLEDGE_PREVIEW_LIMIT - 1), selected] : head
})
const reasonBars = computed(() => {
  const rows = [...MISTAKE_REASONS.map((item) => ({ id: item.id as string, label: item.label })), { id: 'none', label: '还没标注' }]
    .map((row) => ({ ...row, count: reasonCounts.value.get(row.id as MistakeReason) ?? 0 }))
  const max = Math.max(1, ...rows.map((row) => row.count))
  return rows.map((row) => ({ ...row, share: row.count / max }))
})
const typeOptions = computed(() => [...typeCounts.value].map(([value, count]) => ({ value, count, label: visualQuestionTypeLabel({ type: value }) })))

function question(entry: MistakeEntry) {
  return questionById.value.get(entry.questionId)!
}

const variantsByParent = computed(() => {
  const map = new Map<string, ParsedQuestion[]>()
  for (const q of store.enabledQuestions) {
    if (!q.derivedFrom || q.originKind !== 'source_variant') continue
    const list = map.get(q.derivedFrom) ?? []
    list.push(q)
    map.set(q.derivedFrom, list)
  }
  return map
})

const canVary = (entry: MistakeEntry) => Boolean(variantsByParent.value.get(entry.questionId)?.length || (localStudy() && !question(entry).archived))
function practiceVariant(entry: MistakeEntry) {
  const attached = variantsByParent.value.get(entry.questionId)
  if (attached?.length) {
    store.practiceMistakes([attached[attached.length - 1].id])
    return
  }
  const set = store.currentSet
  const item = question(entry)
  if (!set || !localStudy()) return
  if (window.parent !== window) {
    window.parent.postMessage({
      channel: 'frameseek-study',
      type: 'request-practice',
      freshPractice: true,
      variantOf: { setId: set.id, questionId: item.id },
      questionCount: 1,
      practiceTopic: item.stem.slice(0, 80),
      sourceMaterialText: [
        item.passage ? `原文材料：${item.passage}` : '',
        item.stem,
        ...item.options.map((o) => `${o.label}. ${o.text}`),
        item.answer ? `参考答案：${item.answer}` : '',
      ].filter(Boolean).join('\n'),
      instruction: `请围绕这道错题的核心考点出一道同类型变式练习，更换数值或场景条件，并附逐步解析。`,
    }, window.location.origin)
  }
}

const learning = computed(() => new Map(localStudy() ? entries.value.map(entry => {
  const item = question(entry)
  const attempt = buildLearningAttempt({
    question: { ...item, sourceType: item.type }, userAnswer: entry.lastAnswer,
    status: entry.lastStatus, score: entry.lastScore, detail: '', expectedAnswer: '',
  })
  return [entry.questionId, attempt] as const
}) : []))

function assetUrl(entry: MistakeEntry) {
  const visual = question(entry).visual
  return visual ? store.assetUrls[visual.assetId] : undefined
}

function titleOf(id: string) {
  return store.knowledgePoints.find((point) => point.id === id)?.title ?? ''
}

function answerText(value: string | string[] | undefined, item: ParsedQuestion) {
  const ordered = orderedChoice(item)
  if (ordered) return orderedAnswerText(ordered.markers, value)
  const text = Array.isArray(value) ? value.filter(Boolean).join('；') : value ?? ''
  if (!text.trim()) return '未作答'
  if (item.type === 'true_false') return text === '√' ? '正确' : text === '×' ? '错误' : text
  if (isChoiceQuestion(item)) {
    return text.split('').map((label) => {
      const option = item.options.find((candidate) => candidate.label === label)
      return option ? `${label}. ${option.text}` : label
    }).join('；')
  }
  return text
}

function correctText(item: ParsedQuestion) {
  if (item.blankAnswers?.length) return item.blankAnswers.map((group) => group.join(' / ')).join('；')
  return answerText(item.answer, item)
}

function optionState(entry: MistakeEntry, label: string) {
  if (orderedChoice(question(entry))) return { correct: false, picked: false }
  const picked = Array.isArray(entry.lastAnswer) ? entry.lastAnswer.join('') : entry.lastAnswer
  const correct = question(entry).answer.includes(label)
  return { correct, picked: picked.includes(label) }
}

function ago(time: number) {
  const days = Math.floor((Date.now() - time) / 86_400_000)
  return days <= 0 ? '今天' : days === 1 ? '昨天' : `${days} 天前`
}

function noteValue(entry: MistakeEntry) {
  return notes.value[entry.questionId] ?? entry.note
}

function noteStatusText(entry: MistakeEntry) {
  const state = noteState.value[entry.questionId]
  if (state === 'saving') return '保存中…'
  if (state === 'saved') return '已保存'
  return ''
}

async function commitNote(questionId: string, value: string) {
  await store.updateMistake(questionId, { note: value })
  noteState.value[questionId] = 'saved'
  clearTimeout(noteSavedTimers[questionId])
  noteSavedTimers[questionId] = setTimeout(() => {
    if (noteState.value[questionId] === 'saved') delete noteState.value[questionId]
  }, 2000)
}

function onNote(entry: MistakeEntry, value: string) {
  notes.value[entry.questionId] = value
  noteState.value[entry.questionId] = 'saving'
  clearTimeout(noteTimers[entry.questionId])
  noteTimers[entry.questionId] = setTimeout(() => { void commitNote(entry.questionId, value) }, 500)
}

function flushNote(entry: MistakeEntry) {
  clearTimeout(noteTimers[entry.questionId])
  void commitNote(entry.questionId, noteValue(entry))
}

function toggleReason(entry: MistakeEntry, value: MistakeReason) {
  void store.updateMistake(entry.questionId, { reason: entry.reason === value ? undefined : value })
}

function resetFilters() {
  reason.value = ''
  type.value = ''
  knowledge.value = ''
}
</script>

<template>
  <section class="mistakes-page">
    <header class="page-head">
      <div>
        <h1>错题本</h1>
        <p class="muted">{{ store.currentSet?.title }}</p>
      </div>
      <div v-if="!narrow" class="page-head__actions">
        <BackupBank v-if="store.currentSet" :set="store.currentSet" :mistake-ids="backupIds" @error="backupError = $event" />
      </div>
    </header>
    <section v-if="narrow && practiceIds.length" class="mistakes-plate ink" aria-label="巩固错题">
      <h2 class="pixel">{{ openCount }} 道待巩固</h2>
      <button type="button" class="btn-dark" @click="store.practiceMistakes(practiceIds)">重练{{ reason || type || knowledge ? '筛选出的' : '' }} {{ practiceIds.length }} 道</button>
    </section>
    <section v-else-if="!narrow" class="plate plate--wide ink" aria-label="巩固错题">
      <div class="plate__main">
        <p class="plate__label pixel">巩固错题</p>
        <h2 class="plate__title pixel">{{ openCount }} 道待巩固 · {{ resolvedCount }} 道已掌握</h2>
        <p class="muted small">连续答对 {{ RESOLVE_STREAK }} 次会自动移到「已掌握」</p>
        <div class="plate__actions">
          <button type="button" class="btn-dark" :disabled="!practiceIds.length" @click="store.practiceMistakes(practiceIds)">
            <Swords :size="16" /> 重练{{ reason || type || knowledge ? '筛选出的' : '' }} {{ practiceIds.length }} 道
          </button>
        </div>
      </div>
      <div class="plate__sum pixel">
        <p class="plate__figure"><strong>{{ openCount + resolvedCount }}</strong><span>道错题</span></p>
        <QuestionPixels :cells="[{ tone: 'lit', count: resolvedCount }, { tone: 'wrong', count: openCount }]" :width="360" :height="86" :largest="36"
          :label="`${openCount + resolvedCount} 道错题，${resolvedCount} 道已掌握`" />
      </div>
    </section>
    <p v-if="backupError" class="banner banner--error" role="alert">{{ backupError }}</p>
    <p v-if="store.error" class="banner banner--error" role="alert">{{ store.error }}</p>

    <div class="mistakes-layout">
      <aside class="mistakes-filters card" aria-label="筛选错题">
        <div class="segmented segmented--wide" role="radiogroup" aria-label="状态">
          <LiquidPill :watch="`${status}:${openCount}:${resolvedCount}`" />
          <button type="button" role="radio" :aria-checked="status === 'open'" :class="{ active: status === 'open' }" @click="status = 'open'">待巩固 {{ openCount }}</button>
          <button type="button" role="radio" :aria-checked="status === 'resolved'" :class="{ active: status === 'resolved' }" @click="status = 'resolved'">已掌握 {{ resolvedCount }}</button>
          <button type="button" role="radio" :aria-checked="status === 'all'" :class="{ active: status === 'all' }" @click="status = 'all'">全部</button>
          <button v-if="narrow && entries.length > 1" type="button" class="mistakes-filters__more" :aria-expanded="filtering" @click="filtering = !filtering">{{ reason || type || knowledge ? '已筛选' : '筛选' }}<ChevronDown :size="15" aria-hidden="true" /></button>
        </div>
        <template v-if="!narrow || filtering">

        <div class="filter-block">
          <p class="section-label">错因分布</p>
          <ul class="reason-bars" aria-label="按错因统计">
            <li v-for="bar in reasonBars" :key="bar.id">
              <button type="button" :aria-pressed="reason === bar.id" :disabled="!bar.count" @click="reason = reason === bar.id ? '' : (bar.id as MistakeReason | 'none')">
                <span class="reason-bars__label">{{ bar.label }}</span>
                <span class="reason-bars__track"><i :style="{ width: `${bar.share * 100}%` }" /></span>
                <span class="reason-bars__value">{{ bar.count }}</span>
              </button>
            </li>
          </ul>
        </div>

        <div v-if="typeOptions.length > 1" class="filter-block">
          <p class="section-label">题型</p>
          <div class="filter-grid">
            <button v-for="option in typeOptions" :key="option.value" type="button" class="filter-tile" :aria-pressed="type === option.value" @click="type = type === option.value ? '' : option.value">
              <span class="filter-tile__label">{{ option.label }}</span>
              <span class="filter-tile__count">{{ option.count }}</span>
            </button>
          </div>
        </div>

        <div v-if="knowledgeOptions.length" class="filter-block">
          <p class="section-label">知识点</p>
          <ul class="filter-list">
            <li v-for="(point, index) in visibleKnowledgeOptions" :key="point.id"
              :class="{ 'filter-extra': index >= KNOWLEDGE_PREVIEW_LIMIT }">
              <button type="button" class="filter-list__item" :aria-pressed="knowledge === point.id" :title="point.title" @click="knowledge = knowledge === point.id ? '' : point.id">
                <span class="filter-list__label">{{ point.title }}</span>
                <span class="filter-list__count">{{ knowledgeCounts.get(point.id) }}</span>
              </button>
            </li>
          </ul>
          <button v-if="knowledgeOptions.length > KNOWLEDGE_PREVIEW_LIMIT" type="button" class="filter-list__more" :aria-expanded="showAllKnowledge" @click="showAllKnowledge = !showAllKnowledge">
            {{ showAllKnowledge ? '收起部分知识点' : `展开其余 ${knowledgeOptions.length - visibleKnowledgeOptions.length} 项` }}
          </button>
        </div>

        <button v-if="reason || type || knowledge" type="button" class="btn-ghost" @click="resetFilters"><RotateCcw :size="14" /> 清除筛选</button>
        </template>
      </aside>

      <div class="mistakes-list">
        <article v-for="(entry, index) in visible" :key="entry.id" :id="'mistake-' + entry.questionId" class="mistake-card card" :class="{ resolved: entry.resolved }">
          <QuestionLine v-if="narrow" :number="index + 1" :text="question(entry).stem || visualQuestionTypeLabel(question(entry))" :note="`错 ${entry.wrongCount} 次`"
            :open="open === entry.questionId" @toggle="toggle(entry.questionId)" />
          <div v-if="!narrow || seen.has(entry.questionId)" v-show="!narrow || open === entry.questionId">
          <header class="mistake-card__meta">
            <span class="type-pill">{{ visualQuestionTypeLabel(question(entry)) }}</span>
            <span v-for="id in question(entry).knowledgeIds ?? []" :key="id" class="chip chip--static">{{ titleOf(id) }}</span>
            <span v-if="question(entry).archived" class="level-tag">已归档</span>
            <span v-if="entry.answerCorrected" class="level-tag level-learning">答案已更正 · 建议复查</span>
            <span v-if="entry.variantAttempts" class="level-tag">变式通过 {{ entry.variantPassed ?? 0 }}/{{ entry.variantAttempts }}</span>
            <span class="mistake-card__count">错 {{ entry.wrongCount }} 次 · {{ ago(entry.lastWrongAt) }}</span>
            <span v-if="entry.resolved" class="level-tag level-mastered"><Check :size="12" /> 已掌握</span>
            <span v-else-if="entry.correctStreak" class="level-tag level-learning">已连对 {{ entry.correctStreak }} 次</span>
          </header>

          <div class="question-stem-block">
            <h3 class="mistake-card__stem">
              <template v-if="question(entry).type === 'code'">{{ question(entry).stem }}</template>
              <MathText v-else :text="question(entry).stem" :infer="isMathQuestionType(question(entry).type)" />
            </h3>
            <QuestionFigures :asset-ids="question(entry).figureAssetIds" :asset-urls="store.assetUrls" />
          </div>

          <QuestionVisualImage
            v-if="question(entry).visual && assetUrl(entry)"
            :visual="question(entry).visual!"
            :asset-url="assetUrl(entry)!"
          />
          <ul v-if="!isVisualOnlyQuestion(question(entry)) && isChoiceQuestion(question(entry)) && question(entry).options.length" class="mistake-options">
            <li v-for="option in question(entry).options" :key="option.label" :class="{ correct: optionState(entry, option.label).correct, picked: optionState(entry, option.label).picked && !optionState(entry, option.label).correct }">
              <span class="mistake-options__label">{{ option.label }}</span><MathText :text="option.text" :infer="false" />
              <span v-if="optionState(entry, option.label).picked" class="mistake-options__tag">你的选择</span>
              <span v-if="optionState(entry, option.label).correct" class="mistake-options__tag">正确答案</span>
            </li>
          </ul>
          <div v-if="isVisualOnlyQuestion(question(entry)) || !isChoiceQuestion(question(entry)) || !question(entry).options.length || orderedChoice(question(entry))" class="mistake-compare">
            <div class="mistake-compare__mine">
              <p class="section-label">你上次的答案</p>
              <MathAnswerView v-if="isMathQuestionType(question(entry).type)" :type="question(entry).type as MathQuestionType" :value="entry.lastAnswer" />
              <MathAnswerView v-else-if="isVisualOnlyQuestion(question(entry)) || hasShortDrawing(question(entry), entry.lastAnswer)" :value="entry.lastAnswer" />
              <pre v-else-if="question(entry).type === 'code'" class="code-answer ink pixel">{{ answerText(entry.lastAnswer, question(entry)) }}</pre>
              <p v-else><MathText :text="answerText(entry.lastAnswer, question(entry))" :infer="false" /></p>
            </div>
            <div class="mistake-compare__right">
              <p class="section-label">参考答案</p>
              <pre v-if="question(entry).type === 'code'" class="code-answer ink pixel">{{ correctText(question(entry)) || '（暂无）' }}</pre>
              <p v-else><MathText :text="correctText(question(entry)) || '（暂无）'" :infer="isMathQuestionType(question(entry).type)" :math-only="question(entry).type === 'calculation'" /></p>
            </div>
          </div>

          <details v-if="question(entry).explanation || question(entry).explanationFigureAssetIds?.length" class="mistake-card__explain">
            <summary>解析 <ChevronDown :size="14" /></summary>
            <p v-if="question(entry).explanation"><MathText :text="question(entry).explanation ?? ''" :infer="isMathQuestionType(question(entry).type)" /></p>
            <QuestionFigures :asset-ids="question(entry).explanationFigureAssetIds" :asset-urls="store.assetUrls" label="解析图" />
          </details>
          <QuestionReferenceLink v-if="question(entry).reference" :source="question(entry).reference!" />
          <ReviewLearning v-if="learning.get(entry.questionId)" :key="entry.id + entry.lastWrongAt"
            :question="question(entry)" :attempt="learning.get(entry.questionId)!" />

          <component :is="narrow ? 'details' : 'div'">
          <summary v-if="narrow" class="mistake-card__own">错因与笔记<ChevronDown :size="14" aria-hidden="true" /></summary>
          <div class="mistake-card__reason">
            <span class="section-label">错因</span>
            <div class="chips">
              <button v-for="item in MISTAKE_REASONS" :key="item.id" type="button" class="chip" :aria-pressed="entry.reason === item.id" @click="toggleReason(entry, item.id)">{{ item.label }}</button>
            </div>
          </div>
          <AnswerTextEditor
            class="mistake-card__note"
            :model-value="noteValue(entry)"
            label="错题复盘笔记"
            aria-label="错题笔记"
            :rows="3"
            compact
            show-tools
            show-symbols
            :status-text="noteStatusText(entry)"
            placeholder="写下当时怎么想的、正确思路是什么，下次复习时最有用"
            @update:model-value="onNote(entry, $event)"
            @submit="flushNote(entry)"
          />
          </component>

          <footer class="mistake-card__actions">
            <NoteSourceLink :source="question(entry).noteSource" :question-id="entry.questionId" />
            <button type="button" class="btn-outline btn-sm" :disabled="!enabledIds.has(entry.questionId)" @click="store.practiceMistakes([entry.questionId])"><Swords :size="14" /> 单独重练</button>
            <button
              v-if="!narrow && canVary(entry)"
              type="button"
              class="btn-outline btn-sm"
              @click="practiceVariant(entry)"
            ><RotateCcw :size="14" /> {{ variantsByParent.get(entry.questionId)?.length ? '重练变式' : '练变式题' }}</button>
            <button type="button" class="btn-outline btn-sm" @click="activeTutorQuestionId = activeTutorQuestionId === entry.questionId ? null : entry.questionId">
              <MessageCircleQuestion :size="14" /> {{ activeTutorQuestionId === entry.questionId ? '收起答疑' : '问 AI 答疑' }}
            </button>
            <button v-if="!entry.resolved" type="button" class="btn-ghost" @click="store.updateMistake(entry.questionId, { resolved: true })"><Check :size="14" /> 标记已掌握</button>
            <button v-else type="button" class="btn-ghost" @click="store.updateMistake(entry.questionId, { resolved: false })"><Undo2 :size="14" /> 放回待巩固</button>
            <button v-if="!narrow" type="button" class="btn-ghost danger" @click="store.removeMistake(entry.questionId)"><Trash2 :size="14" /> 移出错题本</button>
            <QuestionActionMenu :question="question(entry)" allow-rewrite compact>
              <template v-if="narrow" #default>
                <button v-if="canVary(entry)" type="button" @click="practiceVariant(entry)"><RotateCcw :size="14" aria-hidden="true" />{{ variantsByParent.get(entry.questionId)?.length ? '重练变式' : '练变式题' }}</button>
                <button type="button" class="text-alert" @click="store.removeMistake(entry.questionId)"><Trash2 :size="14" aria-hidden="true" />移出错题本</button>
              </template>
            </QuestionActionMenu>
          </footer>
          </div>
        </article>

        <div v-if="!visible.length" class="empty-panel card">
          <template v-if="!entries.length">
            <p><strong>还没有错题</strong></p>
            <p class="muted">做错或只对一部分的题会自动收进来，记录你的答案和错的次数。</p>
            <button type="button" class="btn-dark" @click="store.openPractice()"><Swords :size="16" /> 去练习</button>
          </template>
          <p v-else class="muted">{{ narrow && status === 'resolved' && !resolvedCount ? `连续答对 ${RESOLVE_STREAK} 次的题会移到这里。` : '这个筛选下没有错题。' }}</p>
        </div>
      </div>
    </div>
    <BackupBank v-if="narrow && store.currentSet" class="mistakes-backup" :set="store.currentSet" :mistake-ids="backupIds" @error="backupError = $event" />

    <QuestionTutor
      v-if="activeTutorEntry"
      variant="drawer"
      :show-stem-preview="true"
      :question="question(activeTutorEntry)"
      :asset-urls="store.assetUrls"
      :user-answer="activeTutorEntry.lastAnswer"
      :expected-answer="correctText(question(activeTutorEntry))"
      :explanation="question(activeTutorEntry).explanation"
      status="wrong"
      :reveal-answer="true"
      :open="true"
      :messages="tutorHistoryById[activeTutorEntry.questionId] ?? []"
      @update:open="activeTutorQuestionId = $event ? activeTutorQuestionId : null"
      @update:messages="tutorHistoryById = { ...tutorHistoryById, [activeTutorEntry.questionId]: $event }"
    />
  </section>
</template>

<style scoped>
@media (max-width: 760px) {
  .mistakes-page { padding-block: 14px 32px; }
  .mistakes-page > .page-head { margin-bottom: 12px; }
  .mistakes-page > .page-head h1 { font-size: 22px; }
  .mistakes-page > .page-head p { margin-top: 2px; font-size: 13px; }
  .mistakes-plate { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 8px; padding: 10px 10px 10px 16px; }
  .mistakes-plate h2 { overflow: hidden; font: 400 16.5px/27px var(--pixel); text-overflow: ellipsis; white-space: nowrap; }
  .mistakes-plate .btn-dark { flex: none; height: 44px; }
  .mistakes-layout, .mistakes-filters { gap: 0; }
  .mistakes-filters .filter-block { padding-top: 14px; }
  .mistakes-filters > .btn-ghost { height: 44px; }
  .mistakes-filters__more { display: inline-flex; align-items: center; gap: 4px; margin-left: auto; }
  .mistakes-filters__more[aria-expanded='true'] svg { rotate: 180deg; }
  .mistakes-list { border-top: 0; }
  .mistake-card { padding: 0; border-bottom: 0; scroll-margin-top: 0; }
  .mistake-card > div { padding: 4px 0 16px; border-bottom: 1px solid var(--line); }
  .mistake-card__own { display: inline-flex; align-items: center; gap: 5px; min-height: 44px; color: var(--muted); font-size: 14px; list-style: none; }
  .mistake-card__own::-webkit-details-marker { display: none; }
  details[open] > .mistake-card__own svg { rotate: 180deg; }
  .mistake-card__reason { margin-top: 0; }
  .mistake-card__actions { gap: 0 16px; }
  .mistake-card__actions > button { height: 44px; }
  .mistake-card__actions > .question-action-menu { margin-left: auto; }
  .mistakes-backup { height: 44px; margin-top: 16px; color: var(--muted); font-size: 14px; font-weight: 400; text-decoration: none; }
}
</style>
