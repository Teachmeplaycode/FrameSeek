<script setup lang="ts">
import type { QuizGradingMode } from '../services/db/uiPrefs'

const props = defineProps<{ mode: QuizGradingMode; disabled: boolean }>()
const emit = defineEmits<{ change: [mode: QuizGradingMode] }>()
const choices = [
  { mode: 'instant', label: '逐题判', hint: '答完一题立刻判分并查看解析' },
  { mode: 'submit', label: '交卷判', hint: '交卷后统一判分，作答时后台预判' },
] as const

function toggle(event: KeyboardEvent) {
  if (props.disabled || !['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
  event.preventDefault()
  const group = event.currentTarget as HTMLElement
  group.querySelector<HTMLButtonElement>('[aria-checked="false"]')?.focus()
  emit('change', props.mode === 'instant' ? 'submit' : 'instant')
}
</script>

<template>
  <div class="quiz-mode-switch" role="radiogroup" aria-label="判题方式" @keydown="toggle">
    <button v-for="item in choices" :key="item.mode" type="button" role="radio"
      :aria-checked="mode === item.mode" :tabindex="mode === item.mode ? 0 : -1"
      :disabled="disabled" :title="item.hint" @click="emit('change', item.mode)">
      {{ item.label }}
    </button>
  </div>
</template>

<style scoped>
.quiz-mode-switch { display: inline-flex; flex: none; gap: 18px; height: var(--quiz-tool-size); }
button { position: relative; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; white-space: nowrap; }
button:not(:disabled):hover { color: var(--ink); }
button[aria-checked=true] { color: var(--ink); font-weight: 600; }
button[aria-checked=true]::after { content: ''; position: absolute; right: 0; bottom: 2px; left: 0; height: 2px; background: var(--signal-ink); }
</style>
