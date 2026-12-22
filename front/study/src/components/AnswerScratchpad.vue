<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowUpRight, ChartGantt, PencilRuler, StickyNote, Table2 } from 'lucide-vue-next'
import { photoParts } from '../services/editor/answerBlocks'
import { useReviewStore } from '../stores/review'
import type { AnswerWorkspace } from '../types'
import AnswerTextEditor from './AnswerTextEditor.vue'
import DrawingPad from './DrawingPad.vue'
import AnswerGrid from './AnswerGrid.vue'
import LiquidPill from './LiquidPill.vue'

const props = defineProps<{
  questionId: string
  defaultTool?: AnswerWorkspace['scratchTool']
  canTransfer?: boolean
  canTransferImage?: boolean
}>()
const emit = defineEmits<{
  busy: [value: boolean]
  transfer: [text: string, image?: string]
}>()
const store = useReviewStore()
const workspace = computed(() => store.answerWorkspaces[props.questionId] ?? {})
const tools = {
  notes: { label: '便笺', icon: StickyNote },
  table: { label: '表格', icon: Table2 },
  timeline: { label: '时间轴', icon: ChartGantt },
  drawing: { label: '草图', icon: PencilRuler },
}
const selected = computed(() => workspace.value.scratchTool ?? props.defaultTool ?? 'notes')
const busy = ref(false)
const notesText = computed(() => workspace.value.notes ?? '')

function save(patch: Partial<AnswerWorkspace>) { store.updateWorkspace(props.questionId, patch) }
function setBusy(value: boolean) { busy.value = value; emit('busy', value) }
function saveNotes(notes: string, notesImage = '') { save({ notes, notesImage }) }
const textOnly = computed(() => !!workspace.value.notesImage && !props.canTransferImage)
const transferText = computed(() => textOnly.value ? photoParts(notesText.value).join('\n').trim() : notesText.value.trim())
function transferNotes() {
  const text = transferText.value
  if (!text || !props.canTransfer || store.submitting) return
  emit('transfer', text, props.canTransferImage ? workspace.value.notesImage : undefined)
}
</script>

<template>
  <div class="scratchpad">
    <div class="scratchpad__tools" role="group" aria-label="草稿工具">
      <LiquidPill :watch="selected" radius="8px" :blur="3.8" />
      <button v-for="({ label, icon }, key) in tools" :key="key" type="button" class="quiz-tool"
        :aria-label="label" :title="label" :aria-pressed="selected === key"
        :disabled="busy || store.submitting" @click="save({ scratchTool: key })">
        <component :is="icon" :size="17" aria-hidden="true" />
      </button>
    </div>
    <AnswerGrid v-if="selected === 'table'" label="草稿表格" :model-value="workspace.scratchTable"
      :disabled="store.submitting" @update:model-value="save({ scratchTable: $event })" />
    <AnswerGrid v-else-if="selected === 'timeline'" label="时间轴草稿" timeline :model-value="workspace.timeline"
      :disabled="store.submitting" @update:model-value="save({ timeline: $event })" />
    <DrawingPad v-else-if="selected === 'drawing'" :model-value="workspace.sketch || ''" :disabled="store.submitting"
      @update:model-value="save({ sketch: $event })" @busy="setBusy" />
    <AnswerTextEditor
      v-else
      :model-value="notesText"
      label="草稿便笺"
      aria-label="草稿便笺"
      placeholder="随手记录思路、中间公式或要点…"
      :rows="9"
      :disabled="store.submitting"
      show-tools
      show-calculator
      :image="workspace.notesImage ?? ''"
      @busy="setBusy"
      show-symbols
      show-preview
      show-expand
      @update:model-value="saveNotes"
    >
      <template #toolbar-extra>
        <button
          v-if="canTransfer && transferText && !store.submitting" :disabled="busy"
          type="button"
          class="scratchpad__transfer"
          :aria-label="textOnly ? '仅填入文字和代码' : '填入正式答案'"
          title="将草稿内容追加到正式答案并切回作答区"
          @mousedown.prevent
          @click="transferNotes"
        >
          <ArrowUpRight :size="14" aria-hidden="true" />
          <span>{{ textOnly ? '仅填入文字和代码' : '填入正式答案' }}</span>
        </button>
      </template>
    </AnswerTextEditor>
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
.scratchpad__tools {
  position: relative;
  display: inline-flex;
  align-self: flex-start;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  padding: 3px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--ink) 5%, transparent);
  margin-bottom: .5rem;
}
.scratchpad__tools > :deep(.study-liquid) {
  --study-liquid-bg: var(--ink);
  --study-liquid-radius: 8px;
}
.scratchpad__tools .quiz-tool {
  position: relative;
  z-index: 1;
  transition: color 160ms var(--study-ease), transform 150ms cubic-bezier(0.22, 1.2, 0.36, 1);
}
.scratchpad__tools .quiz-tool:not(:disabled):active { transform: scale(0.94); }
.scratchpad__tools:has(> .study-liquid) .quiz-tool[aria-pressed='true'] {
  background: transparent;
  border-color: transparent;
  color: var(--paper);
}
.scratchpad > .answer-grid { margin-top: 0; }
.scratchpad > :deep(.answer-editor) { flex: 1 1 auto; overflow-y: auto; }
.scratchpad :deep(.answer-editor__document) { flex: 1 1 auto; min-height: 148px; max-height: none; }
.scratchpad :deep(.answer-document) { min-height: 0; height: 100%; }
.scratchpad :deep(.answer-document .ProseMirror) { min-height: 100%; }
.scratchpad__transfer {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  background: var(--panel-solid);
  color: var(--ink);
  font: 600 12px/1 inherit;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.scratchpad__transfer:hover,
.scratchpad__transfer:focus-visible {
  background: var(--study-accent, var(--ink));
  border-color: var(--study-accent, var(--ink));
  color: var(--study-accent-ink, var(--paper));
  outline: none;
}
@container ae-toolbar (max-width: 490px) {
  .scratchpad__transfer { padding-inline: 6px; }
  .scratchpad__transfer span { display: none; }
}
</style>
