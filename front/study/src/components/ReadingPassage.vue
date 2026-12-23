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
.reading-passage {
  display: grid;
  gap: 8px;
  margin-block: 0 20px;
  padding: clamp(14px, 2.5vw, 22px);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--paper);
}

.reading-passage strong {
  color: var(--muted);
  font-size: 13px;
}

.reading-passage p {
  max-width: 72ch;
  margin: 0;
  font-size: 16px;
  line-height: 1.75;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
