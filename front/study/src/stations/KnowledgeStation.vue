<script setup lang="ts">
import { publicStudyMode } from '../services/studyIdentity'
import { computed, ref, watch } from 'vue'
import { BrainCircuit, ChevronDown, ExternalLink, Globe, Layers, Loader2, Swords, X } from 'lucide-vue-next'
import KnowledgeGraph from '../components/KnowledgeGraph.vue'
import ImportNotices from '../components/ImportNotices.vue'
import LineChart from '../components/LineChart.vue'
import { dayLabel, memoryCurve } from '../services/knowledge/memoryCurve'
import StudyFilter from '../components/StudyFilter.vue'
import MathText from '../components/MathText.vue'
import { useReviewStore } from '../stores/review'
import { MASTERY_LABELS } from '../services/knowledge/mastery'
import type { MasteryLevel } from '../types'

defineProps<{ embedded?: boolean }>()
const store = useReviewStore()
const chapterFilter = ref('')
// On phones the overview starts collapsed so the graph itself stays visible.
const statsOpen = ref(typeof window === 'undefined' || window.innerWidth > 760)
const levels: MasteryLevel[] = ['mastered', 'solid', 'learning', 'weak', 'unseen']

const metrics = computed(() => store.graphMetrics)
const chapters = computed(() => [...new Set(store.knowledgePoints.map((point) => point.chapter || '未分章'))])
const chapterOptions = computed(() => [{ value: '', label: '全部章节' }, ...chapters.value.map((chapter) => ({ value: chapter, label: chapter }))])
const selected = computed(() => store.knowledgePoints.find((point) => point.id === store.focusKnowledgeId) ?? null)
const selectedMastery = computed(() => (selected.value ? store.knowledgeMastery.get(selected.value.id) : undefined))
const selectedStat = computed(() => store.knowledgeStats.find((stat) => stat.knowledgeId === selected.value?.id))
const linkedQuestions = computed(() => (selected.value ? store.questionsForKnowledge([selected.value.id]) : []))
const titleOf = (id: string) => store.knowledgePoints.find((point) => point.id === id)?.title ?? id
const dependents = computed(() => (selected.value ? store.knowledgePoints.filter((point) => point.prerequisites.includes(selected.value!.id)) : []))
const trend = computed(() => store.snapshots.map((snapshot) => ({ x: snapshot.at, y: snapshot.sync })))
const selectedCurve = computed(() => (selectedStat.value && selected.value ? memoryCurve([selectedStat.value], [selected.value]) : { series: [], markers: [] }))

function dateLabel(time: number) {
  const date = new Date(time)
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

const weakIds = computed(() => metrics.value.weakest.filter((item) => item.mastery < 0.65).map((item) => item.id))

function pct(value: number | null | undefined) {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`
}

function dueText(dueAt: number | undefined) {
  if (!dueAt) return '还没背过'
  const days = (dueAt - Date.now()) / 86_400_000
  if (days <= 0) return '现在'
  if (days < 1) return `${Math.max(1, Math.round(days * 24))} 小时后`
  return `${Math.round(days)} 天后`
}

const webReady = computed(() => Boolean(store.aiSettings?.provider === 'deepseek' && store.aiSettings.webSearch && store.aiSettings.hasApiKey))
const checking = ref(false)
const checkError = ref('')
const VERDICT_LABELS = { consistent: '与网上资料一致', partial: '大体正确，有待补充', conflict: '与网上资料有出入', unknown: '无法判断' } as const

watch(() => store.focusKnowledgeId, () => {
  checkError.value = ''
})

async function runCheck() {
  if (!selected.value || checking.value) return
  checking.value = true
  checkError.value = ''
  try {
    await store.verifyKnowledge(selected.value.id)
  } catch (cause) {
    checkError.value = cause instanceof Error ? cause.message : '联网查证失败'
  } finally {
    checking.value = false
  }
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

function checkedText(time: number) {
  const days = Math.floor((Date.now() - time) / 86_400_000)
  return days <= 0 ? '今天查证' : `${days} 天前查证`
}

function select(id: string | null) {
  store.focusKnowledgeId = id
}
</script>

<template>
  <section class="map-page" :class="{ 'has-detail': selected }">
    <KnowledgeGraph
      class="map-canvas"
      :points="store.knowledgePoints"
      :mastery="store.knowledgeMastery"
      :selected-id="store.focusKnowledgeId"
      :chapter-filter="chapterFilter"
      @select="select"
    />

    <aside class="map-overview card" aria-label="掌握情况">
      <h1 v-if="embedded" class="map-bank-title">{{ store.currentSet?.title }}</h1>
      <button type="button" class="map-overview__head" :aria-expanded="statsOpen" @click="statsOpen = !statsOpen">
        <span>
          <span class="metric-xl">{{ Math.round(metrics.sync * 100) }}<small>%</small></span>
          <span class="metric-caption">整体掌握度 · {{ metrics.explored }}/{{ metrics.total }} 个知识点已学过</span>
        </span>
        <ChevronDown :size="18" :class="{ flipped: statsOpen }" aria-hidden="true" />
      </button>
      <div class="level-bar" role="img" :aria-label="levels.map((level) => `${MASTERY_LABELS[level]} ${metrics.levels[level]}`).join('，')">
        <i v-for="level in levels" v-show="metrics.levels[level]" :key="level" :class="`level-${level}`" :style="{ flexGrow: metrics.levels[level] }" />
      </div>

      <ImportNotices
        :warnings="store.currentSet?.importWarnings"
        :label="store.currentSet?.questions.length ? `已保存 ${store.currentSet.questions.length} 道题 · 查看出题提示` : '已保存知识点 · 查看出题提示'"
      />

      <template v-if="statsOpen">
        <dl class="metric-row">
          <div :class="{ alert: metrics.due }"><dt>待复习</dt><dd>{{ metrics.due }}</dd></div>
          <div><dt>7 天后记得</dt><dd>{{ pct(metrics.retention7d) }}</dd></div>
          <div :class="{ alert: metrics.prerequisiteGaps }" title="已经在学、但前置知识还很薄弱的知识点"><dt>前置缺口</dt><dd>{{ metrics.prerequisiteGaps }}</dd></div>
        </dl>

        <div v-if="metrics.weakest.length" class="weak-list">
          <p class="section-label">最需要加强</p>
          <button v-for="item in metrics.weakest" :key="item.id" type="button" @click="select(item.id)">
            <span>{{ item.title }}</span>
            <span class="mini-bar"><i :style="{ width: `${Math.round(item.mastery * 100)}%` }" /></span>
            <span class="num">{{ pct(item.mastery) }}</span>
          </button>
        </div>
        <p v-else class="muted small">还没有作答或背诵记录。背一轮或做几道题，图谱就会亮起来。</p>

        <div v-if="trend.length >= 2" class="overview-trend">
          <p class="section-label">掌握度走势 · {{ trend.length }} 次记录</p>
          <LineChart :series="trend" :x-format="dateLabel" :height="110" label="整体掌握度随时间的变化" />
        </div>
        <p v-else class="muted small">每做完一轮题或背一次，都会记录一次掌握度，这里会画出走势。</p>

        <div class="map-overview__actions">
          <button type="button" class="btn-dark" @click="store.openStation('recite')">
            <BrainCircuit :size="16" /> 开始背诵<span v-if="metrics.due" class="badge badge--light">{{ metrics.due }}</span>
          </button>
          <button type="button" class="btn-outline" :disabled="!weakIds.length" @click="store.practiceKnowledge(weakIds)"><Swords :size="16" /> 练薄弱点</button>
        </div>
        <p v-if="store.error" class="error-line" role="alert">{{ store.error }}</p>
      </template>
    </aside>

    <div class="map-toolbar ink">
      <StudyFilter v-model="chapterFilter" label="按章节筛选" :options="chapterOptions"><Layers :size="16" aria-hidden="true" /></StudyFilter>
    </div>

    <ul class="map-legend ink" aria-label="图例">
      <li v-for="level in levels" :key="level"><i :class="`swatch level-${level}`" />{{ MASTERY_LABELS[level] }}</li>
      <li><i class="swatch swatch-edge" />前置</li>
      <li><i class="swatch swatch-edge dashed" />相关</li>
    </ul>

    <aside v-if="selected" :key="selected.id" class="map-detail card" aria-live="polite">
      <header>
        <div>
          <p class="muted small">{{ selected.chapter || '未分章' }}</p>
          <h2><MathText :text="selected.title" :infer="false" /></h2>
        </div>
        <button type="button" class="icon-btn" aria-label="关闭详情" @click="select(null)"><X :size="18" /></button>
      </header>

      <div class="detail-score">
        <span class="metric-lg">{{ pct(selectedMastery?.mastery) }}</span>
        <span class="level-tag" :class="`level-${selectedMastery?.level ?? 'unseen'}`">{{ MASTERY_LABELS[selectedMastery?.level ?? 'unseen'] }}</span>
        <span v-if="selected.importance === 3" class="level-tag">核心</span>
      </div>
      <dl class="detail-split">
        <div><dt>做题</dt><dd><span class="mini-bar"><i :style="{ width: `${Math.round((selectedMastery?.quiz ?? 0) * 100)}%` }" /></span>{{ pct(selectedMastery?.quiz) }}</dd></div>
        <div><dt>记忆</dt><dd><span class="mini-bar"><i :style="{ width: `${Math.round((selectedMastery?.recall ?? 0) * 100)}%` }" /></span>{{ pct(selectedMastery?.recall) }}</dd></div>
      </dl>
      <p class="muted small">已做 {{ selectedMastery?.attempted ?? 0 }}/{{ linkedQuestions.length }} 道相关题 · 下次背诵 {{ dueText(selectedStat?.dueAt) }}</p>

      <div v-if="selectedCurve.series.length" class="detail-curve">
        <p class="section-label">记忆曲线 · 未来 30 天</p>
        <LineChart
          :series="selectedCurve.series"
          :markers="selectedCurve.markers"
          :threshold="{ y: 0.9, label: '复习线' }"
          :x-format="dayLabel"
          :height="130"
          :label="`${selected.title} 的预计记忆保持率`"
        />
      </div>

      <p class="detail-summary"><MathText :text="selected.summary" :infer="false" /></p>
      <ul v-if="selected.keyPoints.length" class="detail-points">
        <li v-for="item in selected.keyPoints" :key="item"><MathText :text="item" :infer="false" /></li>
      </ul>

      <div v-if="selected.prerequisites.length || dependents.length || selected.related.length" class="detail-links">
        <div v-if="selected.prerequisites.length">
          <p class="section-label">先学</p>
          <button v-for="id in selected.prerequisites" :key="`p${id}`" type="button" class="chip" @click="select(id)">{{ titleOf(id) }}</button>
        </div>
        <div v-if="dependents.length">
          <p class="section-label">接着学</p>
          <button v-for="point in dependents" :key="`d${point.id}`" type="button" class="chip" @click="select(point.id)">{{ point.title }}</button>
        </div>
        <div v-if="selected.related.length">
          <p class="section-label">相关</p>
          <button v-for="id in selected.related" :key="`r${id}`" type="button" class="chip" @click="select(id)">{{ titleOf(id) }}</button>
        </div>
      </div>

      <section v-if="!publicStudyMode()" class="web-check">
        <div class="web-check__head">
          <p class="section-label"><Globe :size="13" /> 联网查证</p>
          <button v-if="webReady" type="button" class="btn-ghost btn-sm" :disabled="checking" @click="runCheck">
            <Loader2 v-if="checking" :size="14" class="spin" />{{ checking ? '查证中…' : selected.web ? '重新查证' : '搜索并核对' }}
          </button>
          <button v-else type="button" class="btn-ghost btn-sm" @click="store.openSettings('api')">去设置开启</button>
        </div>
        <p v-if="checkError" class="error-line" role="alert">{{ checkError }}</p>
        <template v-if="selected.web">
          <p class="web-check__verdict">
            <span class="verdict" :class="`verdict--${selected.web.verdict}`">{{ VERDICT_LABELS[selected.web.verdict] }}</span>
            <span class="muted small">{{ checkedText(selected.web.checkedAt) }}</span>
          </p>
          <p class="web-check__note">{{ selected.web.note }}</p>
          <ul v-if="selected.web.corrections.length" class="web-check__fixes">
            <li v-for="fix in selected.web.corrections" :key="fix">{{ fix }}</li>
          </ul>
          <ol v-if="selected.web.sources.length" class="web-check__sources">
            <li v-for="source in selected.web.sources" :key="source.url" :class="{ cited: selected.web.citations.includes(source.index) }">
              <a :href="source.url" target="_blank" rel="noopener noreferrer">
                <span class="source-index">{{ source.index }}</span>
                <span class="source-text"><span>{{ source.title }}</span><small>{{ source.site || hostOf(source.url) }}<template v-if="source.date"> · {{ source.date.slice(0, 10) }}</template></small></span>
                <ExternalLink :size="13" aria-hidden="true" />
              </a>
            </li>
          </ol>
        </template>
        <p v-else-if="!webReady" class="muted small">用 DeepSeek 搜索网页，核对这个知识点并给出出处。需要在设置里配置 DeepSeek 并打开「联网查证知识点」。</p>
        <p v-else-if="!checking" class="muted small">AI 整理的知识点可能有偏差，可以搜索网页核对一下。</p>
      </section>

      <footer>
        <button type="button" class="btn-dark" @click="store.openStation('recite', selected.id)"><BrainCircuit :size="16" /> 背这个</button>
        <button type="button" class="btn-outline" :disabled="!linkedQuestions.length" @click="store.practiceKnowledge([selected.id])"><Swords :size="16" /> 做 {{ linkedQuestions.length }} 道题</button>
      </footer>
    </aside>
  </section>
</template>
