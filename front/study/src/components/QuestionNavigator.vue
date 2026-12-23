<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Check, CheckCircle2, Circle, LayoutGrid, List, Search, X } from 'lucide-vue-next'
import { visualQuestionTypeLabel } from '../services/questions/visualQuestion'
import { matchesQuestionSearch } from '../services/quiz/questionSearch'
import type { QuizQuestion } from '../types'

type View = 'numbers' | 'list'
const props = defineProps<{
  questions: QuizQuestion[]
  active: number
  done: (index: number) => boolean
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

const rows = computed(() => props.questions.map((question, index) => ({
  index, type: visualQuestionTypeLabel(question), done: props.done(index),
  stem: question.stem.trim() || question.passage?.trim() || '图片题',
})))
const answered = computed(() => rows.value.filter(row => row.done).length)
const types = computed(() => [...new Set(rows.value.map(row => row.type))])
const visible = computed(() => rows.value.filter(row => {
  if (filter.value === '未答' ? row.done : filter.value && row.type !== filter.value) return false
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
        <span>未答 {{ rows.length - answered }}</span>
        <progress aria-label="作答进度" :max="rows.length || 1" :value="answered" />
      </div>
      <label>
        <Search :size="16" aria-hidden="true" />
        <input v-model="query" type="search" aria-label="搜索题目" placeholder="搜索题号、题干或题型"
          :autofocus="focusSearch" @keydown.enter="selectOnly" />
      </label>
      <div class="filters" role="group" aria-label="筛选题目">
        <button v-for="item in ['', '未答', ...types]" :key="item" type="button" class="chip"
          :aria-pressed="filter === item" @click="filter = item">{{ item || '全部' }}</button>
      </div>
      <div ref="results" class="rows" :class="activeView">
        <button v-for="row in visible" :key="row.index" type="button" :disabled="disabled"
          :class="{ done: row.done }" :aria-current="row.index === active ? 'true' : undefined"
          :aria-label="`第 ${row.index + 1} 题，${row.done ? '已作答' : '未答'}，${row.type}，${row.stem.slice(0, 70)}`"
          :title="activeView === 'numbers' ? row.stem.slice(0, 100) : undefined" @click="select(row.index)">
          <span class="num">{{ row.index + 1 }}</span>
          <template v-if="activeView === 'list'">
            <span class="summary"><small>{{ row.type }}</small><span>{{ row.stem }}</span></span>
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
/* A sheet that slides out at the left edge and stays the height of the window. */
.question-browser { width: min(24rem, 94vw); height: 100dvh; max-height: none; margin: 0; padding: 0; border-radius: 0 var(--radius-sheet) var(--radius-sheet) 0; }
.navigator-panel { display: flex; flex-direction: column; gap: 14px; height: 100%; padding: 22px max(24px, env(safe-area-inset-left)) max(20px, env(safe-area-inset-bottom)); }
.navigator-panel > :not(.rows) { flex-shrink: 0; }
header, .filters, .views { display: flex; align-items: center; }
header { gap: 4px; }
header strong { font-size: 21px; font-weight: 600; }
header > .quiz-tool { margin-right: -8px; }
.views { gap: 2px; margin-left: auto; padding-right: 10px; }
.progress { display: grid; grid-template-columns: 1fr auto; gap: 8px; color: var(--muted); font-size: 14px; font-variant-numeric: tabular-nums; }
.progress progress { grid-column: 1 / -1; }
label svg { display: none; }
.filters { flex-wrap: wrap; gap: 0 20px; max-height: 20dvh; overflow: auto; }
.filters .chip { font-size: 14px; }
.navigator-panel > :is(.btn-outline, .btn-ghost, .mini-command) { align-self: flex-start; }
.rows { flex: 1; min-height: 2.7rem; overflow: auto; overscroll-behavior: contain; }
.rows button { display: grid; align-items: center; width: 100%; border: 0; background: none; color: var(--ink); }
.rows button:focus-visible { outline-offset: -3px; }
.rows p { grid-column: 1 / -1; padding: 20px 0; color: var(--muted); font-size: 14px; }
/* Numbers: answered ones are ink with a stroke below, open ones pale, the current one a disc. */
.numbers { display: grid; grid-template-columns: repeat(auto-fill, minmax(2.7rem, 1fr)); align-content: start; gap: 4px; }
.numbers button { position: relative; height: 2.7rem; padding: 0; place-items: center; border-radius: 50%; color: var(--faint); font-size: 15px; font-variant-numeric: tabular-nums; }
.numbers button:not([aria-current]):hover { background: var(--wash); color: var(--ink); }
.numbers button.done { color: var(--ink); font-weight: 600; }
.numbers button svg { display: none; }
.numbers button.done::after { content: ''; position: absolute; bottom: 7px; left: 50%; width: 14px; height: 2px; background: currentColor; transform: translateX(-50%); }
.numbers button[aria-current] { justify-self: center; width: 2.7rem; background: var(--ink); color: var(--on-ink); font-weight: 600; }
.numbers button[aria-current]:focus-visible { outline-color: currentColor; }
.list button { grid-template-columns: 28px minmax(0, 1fr) 18px; gap: 10px; padding: 12px 0; border-bottom: 1px solid var(--line); text-align: left; }
.list button:hover { background: var(--wash); }
.list button { position: relative; }
.list button[aria-current]::after { content: ''; position: absolute; bottom: -1px; left: 0; width: 44px; height: var(--stroke); background: var(--ink); }
.list .num { color: var(--faint); font-variant-numeric: tabular-nums; }
.list button[aria-current] .num { color: var(--ink); font-weight: 600; }
.summary { display: grid; gap: 2px; font-size: 14px; line-height: 1.6; }
.summary > span { display: -webkit-box; overflow: hidden; overflow-wrap: anywhere; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.summary small { color: var(--faint); font-size: 13px; }
.list :deep(.lucide-circle) { color: var(--line-strong); }
@media (max-height: 500px) {
  .navigator-panel { gap: 6px; padding-block: 8px; }
  .filters { flex-wrap: nowrap; }
}
</style>
