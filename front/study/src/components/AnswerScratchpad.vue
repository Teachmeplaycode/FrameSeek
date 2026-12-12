<script setup lang="ts">
import { computed, ref } from 'vue'
import { useReviewStore } from '../stores/review'
import type { AnswerWorkspace } from '../types'
import DrawingPad from './DrawingPad.vue'
import AnswerGrid from './AnswerGrid.vue'

const props = defineProps<{ questionId: string; defaultTool?: AnswerWorkspace['scratchTool'] }>()
const emit = defineEmits<{ busy: [value: boolean] }>()
const store = useReviewStore()
const workspace = computed(() => store.answerWorkspaces[props.questionId] ?? {})
const tools = { notes: '便笺', table: '表格', timeline: '时间轴', drawing: '草图' }
const selected = computed(() => workspace.value.scratchTool ?? props.defaultTool ?? 'notes')
const drawing = ref(false)
const open = ref(false)

function save(patch: Partial<AnswerWorkspace>) { store.updateWorkspace(props.questionId, patch) }
function setBusy(busy: boolean) { drawing.value = busy; emit('busy', busy) }
</script>

<template>
  <details class="scratchpad" @toggle="open = ($event.target as HTMLDetailsElement).open">
    <summary>可选草稿 · 不交卷、不评分</summary>
    <template v-if="open || drawing">
      <div class="scratchpad__tools">
        <button v-for="(label, key) in tools" :key="key" type="button" class="mini-command"
          :aria-pressed="selected === key" :disabled="drawing || store.submitting" @click="save({ scratchTool: key })">{{ label }}</button>
      </div>
      <AnswerGrid v-if="selected === 'table'" label="草稿表格" :model-value="workspace.scratchTable"
        :disabled="store.submitting" @update:model-value="save({ scratchTable: $event })" />
      <AnswerGrid v-else-if="selected === 'timeline'" label="时间轴草稿" timeline :model-value="workspace.timeline"
        :disabled="store.submitting" @update:model-value="save({ timeline: $event })" />
      <DrawingPad v-else-if="selected === 'drawing'" :model-value="workspace.sketch || ''" :disabled="store.submitting"
        @update:model-value="save({ sketch: $event })" @busy="setBusy" />
      <textarea v-else rows="4" aria-label="草稿便笺" :value="workspace.notes" :disabled="store.submitting"
        @input="save({ notes: ($event.target as HTMLTextAreaElement).value })" />
    </template>
  </details>
</template>

<style scoped>
.scratchpad { margin-top: 1.2rem; border-top: 1px solid var(--line); padding-top: .8rem; min-width: 0; }
summary { color: var(--muted); font-size: .86rem; cursor: pointer; }
.scratchpad__tools { display: flex; gap: .5rem; flex-wrap: wrap; margin: .7rem 0; }
textarea { width: 100%; padding: .8rem; border: 1px solid var(--line); border-radius: var(--radius-sm); resize: vertical; }
</style>
