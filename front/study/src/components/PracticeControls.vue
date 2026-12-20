<script setup lang="ts">
import { computed, ref } from 'vue'
import { Bookmark, ListFilter, Pause, X } from 'lucide-vue-next'
import { useReviewStore } from '../stores/review'
import { hasQuestionAnswer } from '../stores/reviewHelpers'
import { practiceSectionLabel } from '../services/quiz/session'
import { roundTitle } from '../services/quiz/rounds'

defineProps<{ locked: boolean }>()
const emit = defineEmits<{ interact: [] }>()
const store = useReviewStore()
const current = computed(() => store.quizQuestions[store.activeQuestionIndex])
const marked = computed(() => current.value && store.round.marked.includes(current.value.id))
const dialog = ref<HTMLDialogElement>()
const restart = ref<string | null>(null)
const sections = computed(() => {
  const groups = new Map<string, { label: string; done: number; count: number }>()
  for (const q of [...store.quizQuestions, ...store.deferred]) {
    const label = practiceSectionLabel(q)
    const group = groups.get(label) ?? { label, done: 0, count: 0 }
    group.count++
    if (hasQuestionAnswer(q, store.answers[q.id])) group.done++
    groups.set(label, group)
  }
  return [...groups.values()]
})
function focus(label: string, reset = false) {
  store.focusSection(label, reset)
  dialog.value?.close()
}
</script>

<template>
  <div v-if="current" class="practice-controls" @click.capture="emit('interact')">
    <span v-if="store.currentSet" class="bank-title" :title="store.currentSet.title">{{ store.currentSet.title }}</span>
    <span class="round-name">{{ roundTitle(store.round, store.gradingMode === 'instant') }}<span class="section"> · {{ practiceSectionLabel(current) }}</span></span>
    <span v-if="store.deferred.length" class="aside-count">另存 {{ store.deferred.length }} 题</span>
    <button v-if="store.round.stage === 'initial' && sections.length > 1" :disabled="locked" aria-haspopup="dialog" @click="dialog?.showModal()">
      <ListFilter :size="14" />切换题型
    </button>
    <button :disabled="locked" :aria-pressed="marked" @click="store.toggleMark(current.id)"><Bookmark :size="14" :fill="marked ? 'currentColor' : 'none'" />没把握</button>
    <button :disabled="locked" @click="store.pausePractice()"><Pause :size="14" />暂停</button>
    <dialog ref="dialog" aria-labelledby="practice-scope" @close="restart = null" @click.self="dialog?.close()">
      <section>
        <header><h3 id="practice-scope">切换题型</h3><button aria-label="关闭切换题型" @click="dialog?.close()"><X :size="17" /></button></header>
        <template v-if="restart === null">
          <p>从选中题型的第一道未答题继续，其他题的作答和草稿会保留。交卷时只判当前题型。</p>
          <div v-for="group in sections" :key="group.label" class="scope-row">
            <button :disabled="locked" @click="focus(group.label)"><strong>{{ group.label }}</strong>已答 {{ group.done }} / {{ group.count }}</button>
            <button v-if="group.done" :disabled="locked" @click="restart = group.label">重新做</button>
          </div>
          <button class="btn-outline" @click="focus('')">继续全部 {{ store.quizQuestions.length + store.deferred.length }} 题</button>
        </template>
        <template v-else>
          <p>重新做{{ restart }}会清空本轮该题型的作答和标记，其他题型和已交答卷会保留。</p>
          <button class="btn-outline" @click="restart = null">取消</button>
          <button class="btn-dark" :disabled="locked" @click="focus(restart, true)">确定重新做</button>
        </template>
      </section>
    </dialog>
  </div>
</template>

<style scoped>
.practice-controls, button, header, .scope-row { display: flex; align-items: center; gap: 6px; }
.practice-controls { padding: 4px var(--gutter); background: var(--panel-solid); border-bottom: 1px solid var(--line); font-size: 13px; font-variant-numeric: tabular-nums; color: var(--muted); }
.round-name, .bank-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.round-name { margin-right: auto; color: var(--ink); font-weight: 550; }
.bank-title { max-width: min(30%, 25rem); padding-right: 12px; margin-right: 6px; border-right: 1px solid var(--line-strong); }
@media (max-width: 840px) { .bank-title { display: none; } }
button:not(.btn-outline,.btn-dark) { padding: 7px 9px; flex: none; color: inherit; font: inherit; font-size: 13px; background: none; border: 0; border-radius: 7px; cursor: pointer; }
button:not(:disabled):hover, button[aria-pressed=true] { background: var(--blue-wash); color: var(--ink); }
button[aria-pressed=true] { font-weight: 600; }
dialog { color: var(--ink); background: var(--panel-solid); width: min(420px, calc(100% - 24px)); padding: 0; border: 1px solid var(--line); border-radius: 16px; box-shadow: var(--shadow-lg); }
dialog::backdrop { background: #14130f60; }
section { padding: 22px; }
header, .scope-row { justify-content: space-between; }
h3 { margin: 0; font-size: 19px; }
p { color: var(--muted); margin: 12px 0 16px; line-height: 1.7; }
.scope-row { border-top: 1px solid var(--line); padding-block: 6px; }
.scope-row button:first-child { flex: 1; justify-content: space-between; padding: 12px 10px; color: var(--muted); }
.scope-row strong { color: var(--ink); font-size: 15px; }
dialog .btn-outline, dialog .btn-dark { margin-top: 12px; width: 100%; }
@media(max-width: 580px) {
  .practice-controls { gap: 3px; padding-inline: 10px; font-size: 12px; }
  .practice-controls > button { font-size: 12px; padding-inline: 5px; gap: 3px; }
  .aside-count, .section { display: none; }
}
@media(max-width: 350px) { .practice-controls > button svg { display: none; } }
</style>
