<script setup lang="ts">
import { computed } from 'vue'
import { practiceParts, type Workbench } from '../../services/workbench/spec'

const props = defineProps<{ sheet: Workbench; value?: string | string[] }>()
const parts = computed(() => practiceParts(props.sheet, props.value))
</script>

<template>
  <div class="practice-submission">
    <pre>{{ parts.text || (parts.images.length ? '' : '未作答') }}</pre>
    <figure v-for="{ block, image } in parts.images" :key="block">
      <figcaption>{{ sheet.blocks[block]!.label }}</figcaption>
      <img :src="image" :alt="sheet.blocks[block]!.label + '的作答图片'" />
    </figure>
  </div>
</template>

<style scoped>
.practice-submission { min-width: 0; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0; font-size: 13px; line-height: 1.65; }
figure { margin: 12px 0 0; }
figcaption { margin-bottom: 5px; color: var(--muted); font-size: 12px; }
img { display: block; max-width: 100%; max-height: 480px; object-fit: contain; border: 1px solid var(--line); border-radius: 8px; }
</style>
