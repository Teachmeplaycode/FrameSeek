<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Check, CheckCircle2, Circle, LayoutGrid, List, Search, X } from 'lucide-vue-next'
import { practiceSectionLabel } from '../services/quiz/session'
import { matchesQuestionSearch } from '../services/quiz/questionSearch'
import type { QuizQuestion } from '../types'

type View = 'numbers' | 'list'
const props = defineProps<{
  questions: QuizQuestion[]
  active: number
  done: (index: number) => boolean
  partial?: (index: number) => boolean
  marked?: string[]
  disabled: boolean
  view: View
}>()
const emit = defineEmits<{ jump: [index: number]; close: []; 'update:view': [view: View] }>()
const dialog = ref<HTMLDialogElement>()
const results = ref<HTMLElement>()
const focusSearch = !window.matchMedia?.('(pointer: coarse)').matches
const query = ref('')
const filter = ref('')
// Show the matching stems while searching without changing the round's preferred view.
const searchView = ref<View>()
const searching = computed(() => Boolean(query.value.trim()))
const activeView = computed(() => searching.value ? searchView.value ?? 'list' : props.view)
function switchView(view: View) {
  if (searching.value) searchView.value = view
  else emit('update:view', view)
}
watch(searching, () => { searchView.value = undefined })

const markedIds = computed(() => new Set(props.marked))
const rows = computed(() => props.questions.map((question, index) => ({
  index, type: practiceSectionLabel(question), done: props.done(index),
  marked: markedIds.value.has(question.id), partial: props.partial?.(index),
  stem: question.stem.trim() || question.passage?.trim() || '图片题',
})))
const answered = computed(() => rows.value.filter(row => row.done).length)
const partialCount = computed(() => rows.value.filter(row => row.partial).length)
const filters = computed(() => [
  '', '未答', ...(partialCount.value ? ['部分填写'] : []), ...(rows.value.some(row => row.marked) ? ['没把握'] : []),
  ...new Set(rows.value.map(row => row.type)),
])
const visible = computed(() => rows.value.filter(row => {
  const tab = filter.value
  if (tab === '未答' && (row.done || row.partial)) return false
  if (tab === '没把握' && !row.marked) return false
  if (tab === '部分填写' && !row.partial) return false
  if (tab && !['未答', '没把握', '部分填写'].includes(tab) && row.type !== tab) return false
  return matchesQuestionSearch(query.value, row.index + 1, row.stem, row.type)
}))

function revealCurrent() {
  results.value?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
}
onMounted(() => {
  dialog.value?.showModal()
  revealCurrent()
})
watch(activeView, revealCurrent, { flush: 'post' })
watch([query, filter], () => {
  if (results.value) results.value.scrollTop = 0
  if (!query.value && !filter.value) revealCurrent()
}, { flush: 'post' })

function select(index: number) {
  if (props.disabled) return
  dialog.value?.close()
  emit('jump', index)
}

function selectOnly(event: KeyboardEvent) {
  const [first, second] = visible.value
  if (event.isComposing || !first || second) return
  event.preventDefault()
  select(first.index)
}
</script>

<template>
  <dialog ref="dialog" class="question-browser" aria-label="题目列表"
    @keydown.stop @close="emit('close')" @click.self="dialog?.close()">
    <div class="navigator-panel">
      <header>
        <strong>选题</strong>
        <div class="views" role="group" aria-label="选题视图">
          <button type="button" class="quiz-tool" title="题号网格" aria-label="题号网格"
            :aria-pressed="activeView === 'numbers'" @click="switchView('numbers')">
            <LayoutGrid aria-hidden="true" />
          </button>
          <button type="button" class="quiz-tool" title="题目列表视图" aria-label="题目列表视图"
            :aria-pressed="activeView === 'list'" @click="switchView('list')">
            <List aria-hidden="true" />
          </button>
        </div>
        <button type="button" class="quiz-tool" title="关闭题目列表（Esc）" aria-label="关闭题目列表"
          @click="dialog?.close()"><X aria-hidden="true" /></button>
      </header>
      <div class="progress">
        <span>已答 {{ answered }} / {{ rows.length }}</span>
        <span v-if="partialCount">部分填写 {{ partialCount }}</span>
        <span>未答 {{ rows.length - answered - partialCount }}</span>
        <progress aria-label="作答进度" :max="rows.length || 1" :value="answered" />
      </div>
      <label>
        <Search :size="16" aria-hidden="true" />
        <input v-model="query" type="search" aria-label="搜索题目" placeholder="搜索题号、题干或题型"
          :autofocus="focusSearch" @keydown.enter="selectOnly" />
      </label>
      <div class="filters" role="group" aria-label="筛选题目">
        <button v-for="item in filters" :key="item" type="button" class="mini-command"
          :aria-pressed="filter === item" @click="filter = item">{{ item || '全部' }}</button>
      </div>
      <div ref="results" class="rows" :class="activeView">
        <button v-for="row in visible" :key="row.index" type="button" :disabled="disabled"
          :class="{ done: row.done, marked: row.marked, partial: row.partial }" :aria-current="row.index === active ? 'true' : undefined"
          :aria-label="`第 ${row.index + 1} 题，${row.done ? '已作答' : row.partial ? '部分填写' : '未答'}，${row.marked ? '没把握，' : ''}${row.type}，${row.stem.slice(0, 70)}`"
          :title="activeView === 'numbers' ? row.stem.slice(0, 100) : undefined" @click="select(row.index)">
          <span class="num">{{ row.index + 1 }}</span>
          <template v-if="activeView === 'list'">
            <span class="summary"><small>{{ row.type }}{{ row.partial ? ' · 部分填写' : '' }}{{ row.marked ? ' · 没把握' : '' }}</small><span>{{ row.stem }}</span></span>
            <CheckCircle2 v-if="row.done" aria-hidden="true" :size="16" />
            <Circle v-else aria-hidden="true" :size="14" />
          </template>
          <Check v-else-if="row.done" :size="11" :stroke-width="3" aria-hidden="true" />
        </button>
        <p v-if="!visible.length" role="status">没有符合条件的题目</p>
      </div>
      <slot />
    </div>
  </dialog>
</template>

<style scoped>
.question-browser {
  margin: 0; padding: 0; width: min(24rem, 94vw); max-width: none; height: 100dvh; max-height: none;
  border: 0; border-inline-end: 1px solid var(--line); background: var(--panel-solid); color: var(--ink);
}
.question-browser::backdrop { background: rgb(15 15 15 / 30%); }
.navigator-panel {
  display: flex; flex-direction: column; height: 100%; gap: .85rem;
  padding: 1rem max(1rem, env(safe-area-inset-left)) max(1rem, env(safe-area-inset-bottom));
}
.navigator-panel > :not(.rows) { flex-shrink: 0; }
header, label, .filters, .views { display: flex; align-items: center; gap: .6rem; }
header strong { font-size: 1.1rem; }
.views { margin-left: auto; gap: 2px; padding-right: .6rem; border-right: 1px solid var(--line); }
.progress { display: flex; flex-wrap: wrap; gap: .45rem; font-size: .85rem; font-variant-numeric: tabular-nums; }
.progress span + span { margin-left: auto; color: var(--muted); }
progress { width: 100%; height: 5px; border: 0; accent-color: var(--ink); }
progress::-webkit-progress-bar { background: var(--blue-wash); border-radius: 4px; }
progress::-webkit-progress-value { background: var(--ink); border-radius: 4px; }
label { position: relative; }
label svg { position: absolute; left: 12px; color: var(--muted); }
input { padding-left: 36px; width: 100%; }
.filters { flex-wrap: wrap; gap: .4rem; max-height: 20dvh; overflow: auto; }
.filters button { height: var(--quiz-tool-size); border-radius: 8px; }
.rows { flex: 1; min-height: 2.7rem; overflow: auto; overscroll-behavior: contain; }
.rows button {
  display: grid; align-items: center; width: 100%; color: var(--ink); background: transparent;
  border: 1px solid transparent; border-radius: 8px;
}
.rows button:hover { background: var(--soft); border-color: var(--line-strong); }
.rows button:focus-visible { outline-offset: -3px; }
.rows p { grid-column: 1 / -1; text-align: center; color: var(--muted); font-size: .9rem; }
.numbers { display: grid; grid-template-columns: repeat(auto-fill, minmax(2.7rem, 1fr)); gap: 8px; align-content: start; }
.numbers button {
  position: relative; height: 2.7rem; padding: 0; place-items: center;
  border-color: var(--line); font-size: .9rem; font-weight: 600;
}
.numbers button.done { background: var(--blue-wash); border-color: var(--blue-wash); }
.numbers button.marked::before { content: ''; position: absolute; top: 3px; left: 3px; width: 7px; height: 7px; border-radius: 50%; background: #c88a24; }
.numbers button.partial { border-style: dashed; border-color: var(--ink-soft); }
.numbers button svg { position: absolute; bottom: 2px; right: 2px; }
.numbers button[aria-current] { background: var(--study-accent, var(--ink)); color: var(--study-accent-ink, var(--panel-solid)); border-color: var(--ink); box-shadow: inset 0 0 0 1px var(--ink); }
.list button { grid-template-columns: 1.8rem minmax(0,1fr) 1.2rem; gap: .6rem; text-align: left; padding: .75rem .5rem; }
.list button[aria-current] { background: var(--blue-wash); }
.numbers button[aria-current]:focus-visible { outline-color: currentColor; }
.list .num { text-align: center; }
.summary { display: grid; gap: .25rem; font-size: .92rem; line-height: 1.5; }
.summary > span { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
small, .list .num, .list :deep(.lucide-circle) { color: var(--muted); }
@media (max-height: 500px) {
  .navigator-panel { padding-block: .5rem; gap: .4rem; }
  .filters { flex-wrap: nowrap; }
}
</style>
