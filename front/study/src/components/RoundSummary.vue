<script setup lang="ts">
import { computed } from 'vue'
import { ArrowDownRight, ArrowRight, ArrowUpRight, BookX, Network } from 'lucide-vue-next'
import LineChart from './LineChart.vue'
import KnowledgeAction from './KnowledgeAction.vue'
import { publicStudyMode } from '../services/studyIdentity'
import { useReviewStore } from '../stores/review'
import { dayLabel, memoryCurve } from '../services/knowledge/memoryCurve'
import { outcome } from '../services/quiz/rounds'
import type { RecallRating } from '../types'

const store = useReviewStore()
const summary = computed(() => store.roundSummary)
const RATING_LABELS: Record<RecallRating, string> = { again: '忘了', hard: '模糊', good: '记得', easy: '熟练' }

const rows = computed(() => {
  const value = summary.value
  if (!value) return []
  return value.knowledgeIds
    .map((id) => {
      const point = store.knowledgePoints.find((item) => item.id === id)
      const stat = store.knowledgeStats.find((item) => item.knowledgeId === id)
      const before = value.before[id]
      const after = value.after[id]
      return { id, title: point?.title ?? id, before, after, delta: (after ?? 0) - (before ?? 0), rating: value.ratings[id], dueAt: stat?.dueAt }
    })
    .sort((a, b) => (a.after ?? 0) - (b.after ?? 0))
})

const curve = computed(() => {
  const ids = new Set(summary.value?.knowledgeIds ?? [])
  return memoryCurve(store.knowledgeStats.filter((stat) => ids.has(stat.knowledgeId)), store.knowledgePoints)
})
const openMistakes = computed(() => store.mistakes.filter(entry => !entry.resolved && !entry.correctStreak).length)
const consolidate = computed(() => store.mistakes.filter(entry => !entry.resolved && entry.correctStreak).length)
// A historical attempt may predate the graph. Use the current links for
// navigation, without estimating before/after mastery from today's values.
const topics = computed(() => {
  const live = new Map(store.currentSet?.questions.map(q => [q.id, q.knowledgeIds]))
  const counts = new Map<string, number>()
  for (const result of store.results) {
    const state = outcome(result)
    if (state !== 'wrong' && state !== 'partial') continue
    for (const id of new Set(live.get(result.question.id) ?? result.question.knowledgeIds)) {
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  return store.knowledgePoints.filter(point => counts.has(point.id))
    .map(point => ({ id: point.id, title: point.title, count: counts.get(point.id)! }))
    .sort((a, b) => b.count - a.count).slice(0, 3)
})
const revisingWriting = computed(() => store.results.some(r => r.question.type === 'writing' && outcome(r) === 'partial'))

function pct(value: number | null | undefined) {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`
}

function dueText(dueAt?: number) {
  return dueAt ? dayLabel((dueAt - Date.now()) / 86_400_000) : ''
}
</script>

<template>
  <section class="round-summary card" aria-labelledby="round-summary-title">
    <header class="round-summary__head">
      <h2 id="round-summary-title">本轮总结</h2>
      <button v-if="store.hasKnowledge" type="button" class="btn-ghost" @click="store.openStation('graph')"><Network :size="15" /> 看图谱</button>
    </header>

    <div v-if="!store.hasKnowledge" class="round-summary__empty">
      <p>归纳知识点后，可以按考点查看错题和掌握度变化。</p>
      <KnowledgeAction v-if="publicStudyMode()" primary label="从题库归纳知识点" />
      <button v-else type="button" class="btn-dark" :disabled="store.importing" @click="store.deriveKnowledge()">
        <Network :size="16" /> {{ store.importing ? (store.aiJob?.stage ?? '归纳中…') : '从题库归纳知识点' }}
      </button>
    </div>

    <template v-else-if="topics.length">
      <p class="focus-caption">本轮最需要复习的知识点</p>
      <ul class="round-rows focus-list">
        <li v-for="topic in topics" :key="topic.id">
          <button type="button" @click="store.openStation('graph', topic.id)">
            <span class="round-rows__title" :title="topic.title">{{ topic.title }}</span>
            <span class="muted">{{ topic.count }} 题</span><ArrowRight :size="14" />
          </button>
        </li>
      </ul>
    </template>
    <p v-else-if="revisingWriting" class="focus-caption">点「修改」可在上次原文上继续写，随时对照批改建议。</p>
    <p v-else-if="store.results.length && store.results.every(r => outcome(r) === 'correct')" class="focus-caption">本轮已全部答对。曾经做错的题可以在错题本里再次巩固。</p>
    <p v-else class="focus-caption">本轮暂无可汇总的错题知识点。</p>

    <details v-if="rows.length" class="memory-detail">
      <summary>掌握度变化与记忆曲线 · {{ rows.length }} 个知识点</summary>
      <ul class="round-rows">
        <li v-for="row in rows" :key="row.id">
          <button type="button" @click="store.openStation('graph', row.id)">
            <span class="round-rows__title">{{ row.title }}</span>
            <span class="round-rows__change">
              <span class="muted">{{ pct(row.before) }}</span>
              <ArrowRight :size="13" aria-hidden="true" />
              <strong>{{ pct(row.after) }}</strong>
              <span v-if="Math.abs(row.delta) >= 0.01" class="delta" :class="row.delta > 0 ? 'up' : 'down'">
                <ArrowUpRight v-if="row.delta > 0" :size="13" /><ArrowDownRight v-else :size="13" />{{ Math.abs(Math.round(row.delta * 100)) }}
              </span>
            </span>
            <span class="round-rows__next">
              <span v-if="row.rating" class="rating-tag" :class="`rating-${row.rating}`">{{ RATING_LABELS[row.rating] }}</span>
              <span v-if="row.dueAt" class="muted small">{{ dueText(row.dueAt) }}复习</span>
            </span>
          </button>
        </li>
      </ul>

      <div v-if="curve.series.length" class="round-summary__curve">
        <p class="section-label">这些知识点未来 30 天还记得多少</p>
        <LineChart
          :series="curve.series"
          :markers="curve.markers"
          :threshold="{ y: 0.9, label: '低于 90% 就该复习' }"
          :x-format="dayLabel"
          :y-max="1"
          label="本轮涉及知识点的平均记忆保持率，未来 30 天"
        />
        <p class="muted small">圆点是每个知识点的下次复习时间，到时候它会出现在「背诵」的待复习里。</p>
      </div>
    </details>
    <footer class="round-summary__mistakes">
      <BookX :size="18" aria-hidden="true" />
      <span>
        <template v-if="summary?.mistakesAdded">新增 <strong>{{ summary.mistakesAdded }}</strong> 道错题</template>
        <template v-if="summary?.mistakesAdded && summary?.mistakesResolved"> · </template>
        <template v-if="summary?.mistakesResolved"><strong>{{ summary.mistakesResolved }}</strong> 道错题已掌握</template>
        <template v-if="summary && !summary.mistakesAdded && !summary.mistakesResolved">这一轮没有新错题</template>
        <span class="muted"> {{ summary ? '· ' : '' }}全库待订正 {{ openMistakes }} 道 · 已改对待巩固 {{ consolidate }} 道</span>
      </span>
      <button type="button" class="btn-ghost" @click="store.openStation('mistakes')">打开错题本 <ArrowRight :size="14" /></button>
    </footer>
  </section>
</template>

<style scoped>
.round-summary { border-radius: 16px; min-width: 0; grid-template-columns: minmax(0, 1fr); }
.memory-detail summary { cursor: pointer; font-size: 13px; color: var(--muted); padding-block: 4px; }
.memory-detail summary:hover { color: var(--ink); }
.memory-detail[open] summary { margin-bottom: 8px; }
.focus-caption { margin: 0; color: var(--muted); font-size: 13px; line-height: 1.65; }
.round-rows { max-height: 270px; overflow: auto; }
.focus-list button { padding: 15px 0; grid-template-columns: minmax(0, 1fr) auto auto; }
.round-summary__mistakes > span { line-height: 1.6; }
@media (max-width: 540px) {
  .round-summary { padding: 18px 20px; gap: 10px; }
  .focus-list button { padding: 10px 0; }
  .round-summary__mistakes > span { flex-basis: 70%; }
  .round-summary__mistakes button { margin-left: auto; }
}
</style>
