<script setup lang="ts">
import { ChevronDown } from 'lucide-vue-next'

/** One question of a list on a phone: a single line to press, and it opens in its place. */
defineProps<{ number: number; text: string; note?: string; alert?: boolean; open: boolean }>()
defineEmits<{ toggle: [] }>()
</script>

<template>
  <button type="button" class="question-line" :aria-expanded="open" :aria-label="open ? `收起第 ${number} 题` : undefined" @click="$emit('toggle')">
    <span v-if="open">收起</span>
    <template v-else><b>{{ number }}</b><span>{{ text.replace(/\s+/g, ' ').trim() }}</span><small v-if="note" :class="{ 'text-alert': alert }">{{ note }}</small></template>
    <ChevronDown :size="16" aria-hidden="true" />
  </button>
</template>

<style scoped>
.question-line { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 48px; padding: 0; border: 0; border-bottom: 1px solid var(--line); background: none; text-align: left; }
b { flex: none; min-width: 1.6em; color: var(--faint); font-weight: 500; font-variant-numeric: tabular-nums; }
span { flex: 1; min-width: 0; overflow: hidden; font-size: 15px; text-overflow: ellipsis; white-space: nowrap; }
small { flex: none; color: var(--muted); font-size: 13px; }
small.text-alert { color: var(--alert); }
svg { flex: none; color: var(--faint); transition: rotate 0.15s; }
[aria-expanded='true'] { border-bottom-color: transparent; }
[aria-expanded='true'] span { color: var(--muted); font-size: 13px; text-align: right; }
[aria-expanded='true'] svg { rotate: 180deg; }
</style>
