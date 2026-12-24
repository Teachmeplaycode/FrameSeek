<script setup lang="ts">
import { computed } from 'vue'
import type { QuestionReference } from '../types'

const props = defineProps<{ source: QuestionReference }>()

const url = computed(() => {
  try {
    const target = new URL(props.source.url)
    if ((target.protocol === 'https:' || target.protocol === 'http:') && !target.username && !target.password) return target
  } catch {
    return undefined
  }
})
</script>

<template>
  <p v-if="url" class="reference-link">
    <span class="muted">参考来源</span>
    <a :href="url.href" target="_blank" rel="noopener noreferrer">{{ source.title || url.hostname }}</a>
  </p>
</template>

<style scoped>
.reference-link { display: flex; flex-wrap: wrap; gap: 2px 10px; margin-top: 10px; font-size: 14px; overflow-wrap: anywhere; }
.reference-link a { color: var(--ink); text-decoration-color: var(--line-strong); text-decoration-thickness: 1px; text-underline-offset: 5px; }
.reference-link a:hover { text-decoration-color: currentColor; }
</style>
