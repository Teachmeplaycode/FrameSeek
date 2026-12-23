<script setup lang="ts">
import { computed } from 'vue'
import { photoOffset, PHOTO_LINE } from '../../services/editor/answerBlocks'
import MathText from '../MathText.vue'
import { allBlocks, practiceParts, type Workbench } from '../../services/workbench/spec'

const props = defineProps<{ sheet: Workbench; value?: string | string[] }>()
const parts = computed(() => practiceParts(props.sheet, props.value))
const sections = computed(() => {
  let rest = parts.value.text
  const rows: { text: string; image?: string; label?: string }[] = []
  for (const { block, image } of parts.value.images) {
    const label = allBlocks(props.sheet)[block]!.label
    const heading = rest.indexOf('【' + label + '】\n')
    const marker = heading < 0 ? -1 : photoOffset(rest.slice(heading))
    const end = marker < 0 ? rest.length : heading + marker
    rows.push({ text: rest.slice(0, end), image, label })
    rest = rest.slice(end + PHOTO_LINE.length)
  }
  if (rest.trim() || !rows.length) rows.push({ text: rest || '未作答' })
  return rows
})
</script>

<template>
  <div class="practice-submission">
    <template v-for="(part, i) in sections" :key="i">
      <div v-if="part.text.trim()" class="submission-text"><MathText :text="part.text.trim()" :infer="false" /></div>
      <figure v-if="part.image"><img :src="part.image" :alt="part.label + '的作答图片'" /></figure>
    </template>
  </div>
</template>

<style scoped>
.practice-submission { min-width: 0; }
.submission-text { margin: 6px 0; font-size: 14px; line-height: 1.7; overflow-wrap: anywhere; white-space: pre-wrap; }
figure { margin: 12px 0 0; }
img { display: block; max-width: 100%; max-height: 480px; border-radius: var(--radius-xs); box-shadow: 0 0 0 1px var(--line); object-fit: contain; }
</style>
