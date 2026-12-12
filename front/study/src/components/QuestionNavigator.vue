<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { CheckCircle2, Circle, Search, X } from 'lucide-vue-next'
import { visualQuestionTypeLabel } from '../services/questions/visualQuestion'
import type { QuizQuestion } from '../types'

const props = defineProps<{ questions: QuizQuestion[]; active: number; done: (index: number) => boolean; disabled: boolean }>()
const emit = defineEmits<{ jump: [index: number]; close: [] }>()
const dialog = ref<HTMLDialogElement>()
const query = ref('')
const filter = ref('')
const rows = computed(() => props.questions.map((question, index) => ({
  index, type: visualQuestionTypeLabel(question), done: props.done(index),
  stem: question.stem.trim() || question.passage?.trim() || '图片题',
})))
const types = computed(() => [...new Set(rows.value.map(row => row.type))])
const visible = computed(() => {
  const search = query.value.trim().toLowerCase()
  return rows.value.filter(row => {
    if (filter.value === '未答' ? row.done : filter.value && row.type !== filter.value) return false
    if (/^#?\d+$/.test(search)) return row.index + 1 === Number(search.replace('#', ''))
    return !search || row.stem.toLowerCase().includes(search)
  })
})

onMounted(async () => {
  dialog.value?.showModal()
  await nextTick()
  dialog.value?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
})

function select(index: number) {
  if (props.disabled) return
  dialog.value?.close()
  emit('jump', index)
}
</script>

<template>
  <dialog ref="dialog" class="question-browser" aria-label="题目列表"
    @keydown.stop @close="emit('close')" @click.self="dialog?.close()">
    <div class="navigator-panel">
      <header>
        <strong>题目列表</strong>
        <span class="muted small">已答 {{ rows.filter(row => row.done).length }} / {{ questions.length }}</span>
        <button type="button" class="icon-btn" aria-label="关闭题目列表" @click="dialog?.close()"><X :size="17" /></button>
      </header>
      <label>
        <Search :size="16" aria-hidden="true" />
        <input v-model="query" type="search" aria-label="搜索题目" placeholder="输入题号或题干关键词" autofocus
          @keydown.enter.prevent="!$event.isComposing && visible.length === 1 && select(visible[0].index)" />
      </label>
      <div class="filters" role="group" aria-label="筛选题目">
        <button v-for="item in ['', '未答', ...types]" :key="item" type="button" class="mini-command"
          :aria-pressed="filter === item" @click="filter = item">{{ item || '全部' }}</button>
      </div>
      <div class="rows">
        <button v-for="row in visible" :key="row.index" type="button" :disabled="disabled"
          :aria-current="row.index === active ? 'true' : undefined" @click="select(row.index)">
          <span class="mono">{{ String(row.index + 1).padStart(2, '0') }}</span>
          <span class="summary"><small>{{ row.type }}</small><span>{{ row.stem }}</span></span>
          <CheckCircle2 v-if="row.done" aria-label="已作答" :size="16" />
          <Circle v-else aria-label="未答" :size="14" />
        </button>
        <p v-if="!visible.length" role="status">没有符合条件的题目</p>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.question-browser {
  margin: 0; padding: 0; width: min(24rem, 94vw); max-width: none; height: 100dvh; max-height: none;
  border: 0; border-inline-end: 1px solid var(--line); background: var(--panel-solid); color: var(--ink);
}
.question-browser::backdrop { background: rgb(15 15 15 / 30%); }
.navigator-panel { display: grid; grid-template-rows: auto auto auto minmax(0, 1fr); height: 100%; gap: .9rem; padding: 1.15rem; }
header, label, .filters { display: flex; align-items: center; gap: .65rem; }
header strong { font-size: 1.1rem; }
header button { margin-left: auto; }
label { position: relative; }
label svg { position: absolute; left: 12px; color: var(--muted); }
input { padding-left: 36px; width: 100%; }
.filters { flex-wrap: wrap; gap: .4rem; max-height: 23dvh; overflow: auto; }
.rows { overflow: auto; overscroll-behavior: contain; }
.rows button {
  display: grid; grid-template-columns: 2rem minmax(0,1fr) 1.2rem; align-items: center; gap: .6rem;
  padding: .8rem .6rem; width: 100%; text-align: left; color: var(--ink); background: transparent;
  border: 0; border-radius: var(--radius-sm);
}
.rows button:hover { background: var(--soft); }
.rows button[aria-current] { background: var(--blue-wash); }
.rows button:focus-visible { outline-offset: -2px; }
.summary { display: grid; gap: .25rem; font-size: .92rem; line-height: 1.5; }
.summary > span { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
small, .mono, .rows :deep(.lucide-circle) { color: var(--muted); }
</style>
