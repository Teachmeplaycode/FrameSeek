<script setup lang="ts">
import MathText from './MathText.vue'

defineProps<{ passage: string }>()
</script>

<template>
  <section class="reading-passage" aria-label="阅读原文">
    <strong>阅读原文</strong>
    <p lang="en"><MathText :text="passage" :infer="false" /></p>
  </section>
</template>

<style scoped>
.reading-passage { display: grid; gap: 8px; margin-bottom: 26px; padding-bottom: 24px; border-bottom: 1px solid var(--line); }
.reading-passage strong { color: var(--faint); font-size: 13px; font-weight: 400; }
.reading-passage p { max-width: 72ch; font-size: 17px; line-height: 1.85; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
