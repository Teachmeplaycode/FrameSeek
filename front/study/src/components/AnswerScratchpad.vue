<script setup lang="ts">
import { computed, ref } from 'vue'
import { ChartGantt, PencilRuler, StickyNote, Table2 } from 'lucide-vue-next'
import { useReviewStore } from '../stores/review'
import type { AnswerWorkspace } from '../types'
import DrawingPad from './DrawingPad.vue'
import AnswerGrid from './AnswerGrid.vue'

const props = defineProps<{ questionId: string; defaultTool?: AnswerWorkspace['scratchTool'] }>()
const emit = defineEmits<{ busy: [value: boolean] }>()
const store = useReviewStore()
const workspace = computed(() => store.answerWorkspaces[props.questionId] ?? {})
const tools = {
  notes: { label: '便笺', icon: StickyNote },
  table: { label: '表格', icon: Table2 },
  timeline: { label: '时间轴', icon: ChartGantt },
  drawing: { label: '草图', icon: PencilRuler },
}
const selected = computed(() => workspace.value.scratchTool ?? props.defaultTool ?? 'notes')
const drawing = ref(false)

function save(patch: Partial<AnswerWorkspace>) { store.updateWorkspace(props.questionId, patch) }
function setBusy(busy: boolean) { drawing.value = busy; emit('busy', busy) }
</script>

<template>
  <div class="scratchpad">
    <div class="scratchpad__tools" role="group" aria-label="草稿工具">
      <button v-for="({ label, icon }, key) in tools" :key="key" type="button" class="quiz-tool"
        :aria-label="label" :title="label" :aria-pressed="selected === key"
        :disabled="drawing || store.submitting" @click="save({ scratchTool: key })">
        <component :is="icon" :size="17" aria-hidden="true" />
      </button>
    </div>
    <AnswerGrid v-if="selected === 'table'" label="草稿表格" :model-value="workspace.scratchTable"
      :disabled="store.submitting" @update:model-value="save({ scratchTable: $event })" />
    <AnswerGrid v-else-if="selected === 'timeline'" label="时间轴草稿" timeline :model-value="workspace.timeline"
      :disabled="store.submitting" @update:model-value="save({ timeline: $event })" />
    <DrawingPad v-else-if="selected === 'drawing'" :model-value="workspace.sketch || ''" :disabled="store.submitting"
      @update:model-value="save({ sketch: $event })" @busy="setBusy" />
    <textarea v-else rows="10" placeholder="随手记录思路…" aria-label="草稿便笺" :value="workspace.notes" :disabled="store.submitting"
      @input="save({ notes: ($event.target as HTMLTextAreaElement).value })" />
  </div>
</template>

<style scoped>
.scratchpad { display: flex; flex-direction: column; min-width: 0; height: 100%; }
.scratchpad__tools, .answer-grid { flex: none; }
.drawing-pad { flex: 1 1 auto; height: clamp(14rem, 51dvh, 34rem); grid-template-rows: auto minmax(0, 1fr); min-height: 12rem; }
.drawing-pad :deep(.drawing-pad__board) {
  container-type: size;
  background: transparent;
  border: 0;
}
.drawing-pad :deep(canvas) {
  width: min(100%, 150cqh);
  margin: auto;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
}
.scratchpad__tools { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-bottom: .5rem; }
.scratchpad > .answer-grid { margin-top: 0; }
textarea {
  display: block;
  width: 100%;
  flex: 1 1 auto;
  height: clamp(12rem, 40dvh, 32rem);
  min-height: 8rem;
  padding: 1rem;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  line-height: 1.75;
  resize: vertical;
}
</style>
