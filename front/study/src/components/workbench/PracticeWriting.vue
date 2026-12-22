<script setup lang="ts">
import AnswerTextEditor from '../AnswerTextEditor.vue'

const props = defineProps<{ label: string; placeholder: string; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]]; busy: [busy: boolean] }>()

function write(text: string, image = '') {
  if (!props.locked) emit('change', image ? [text, image] : text ? [text] : [])
}
</script>

<template>
  <div class="writing">
    <AnswerTextEditor :model-value="cells[0] ?? ''" :label="label" :placeholder="placeholder" :rows="4"
      :image="cells[1] ?? ''" :disabled="locked" :hard-limit="12000" :limit="12000"
      show-tools show-calculator show-symbols show-preview show-expand hide-title
      @update:model-value="write" @busy="emit('busy', $event)" />
  </div>
</template>

<style scoped>
.writing { padding: 0 17px 12px; min-width: 0; }
</style>
