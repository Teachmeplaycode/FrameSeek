<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(defineProps<{ warnings?: string[]; label?: string }>(), { label: '查看出题提示' })
const notices = computed(() => props.warnings?.map((warning) => warning.replace(
  /^(\d+) (?:张原图需要在核对题目中手动关联。|张图片未自动关联题目，可在「核对题目」检查原图并添加。)$/,
  '$1 张原图未匹配到题目，已随题库保留。',
)))
</script>

<template>
  <details v-if="notices?.length" class="import-notices">
    <summary>{{ label }}</summary>
    <ul><li v-for="(warning, index) in notices" :key="index">{{ warning }}</li></ul>
  </details>
</template>

<style scoped>
.import-notices { color: var(--muted); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.import-notices summary { width: fit-content; text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 4px; }
.import-notices summary:hover { color: var(--ink); text-decoration-color: currentColor; }
.import-notices ul { display: grid; gap: 4px; margin: 6px 0 0; padding-inline-start: 18px; }
</style>
