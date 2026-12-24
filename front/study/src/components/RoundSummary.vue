<script setup lang="ts">
import { computed } from 'vue'
import { ArrowDownRight, ArrowRight, ArrowUpRight, BookX, Network } from 'lucide-vue-next'
import LineChart from './LineChart.vue'
import KnowledgeAction from './KnowledgeAction.vue'
import { useNarrow } from '../services/narrow'
import { publicStudyMode } from '../services/studyIdentity'
import { useReviewStore } from '../stores/review'
import { dayLabel, memoryCurve } from '../services/knowledge/memoryCurve'
import type { RecallRating } from '../types'

const store = useReviewStore()
const narrow = useNarrow()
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
const openMistakes = computed(() => store.mistakes.filter((entry) => !entry.resolved).length)
const progressingMistakes = computed(() => store.mistakes.filter((entry) => !entry.resolved && entry.correctStreak > 0).length)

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
      <p v-if="narrow" class="muted small">归纳出知识点后，每轮都能看到掌握度和复习时间。</p>
      <p v-else>这份题库还没有知识图谱，所以没法追踪每个知识点的掌握度和记忆曲线。</p>
      <KnowledgeAction v-if="publicStudyMode()" label="从题库归纳知识点" />
      <button v-else type="button" class="btn-outline" :disabled="store.importing" @click="store.deriveKnowledge()">
        <Network :size="16" /> {{ store.importing ? (store.aiJob?.stage ?? '归纳中…') : '从题库归纳知识点' }}
      </button>
      <p v-if="!narrow" class="muted small">归纳之后，以后每做完一轮，这里都会显示知识点的变化和记忆曲线。</p>
    </div>

    <template v-else-if="rows.length">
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
    </template>
    <p v-else class="muted small">这一轮的题目还没有关联到知识点。</p>

    <footer class="round-summary__mistakes">
      <BookX :size="18" aria-hidden="true" />
      <span>
        <template v-if="summary?.mistakesAdded">新增 <strong>{{ summary.mistakesAdded }}</strong> 道错题</template>
        <template v-if="summary?.mistakesAdded && summary?.mistakesResolved"> · </template>
        <template v-if="summary?.mistakesResolved"><strong>{{ summary.mistakesResolved }}</strong> 道错题已掌握</template>
        <template v-if="!summary?.mistakesAdded && !summary?.mistakesResolved">这一轮没有新错题</template>
        <span class="muted"> · 错题本共 {{ openMistakes }} 道历史待巩固<template v-if="progressingMistakes">（其中 {{ progressingMistakes }} 道已订正 1 次）</template></span>
      </span>
      <button type="button" class="btn-ghost" @click="store.openStation('mistakes')">打开错题本 <ArrowRight :size="14" /></button>
    </footer>
  </section>
</template>
