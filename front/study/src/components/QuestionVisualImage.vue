<script setup lang="ts">
import { computed } from 'vue'
import type { QuestionVisual } from '../types'

const props = defineProps<{
  visual: QuestionVisual
  assetUrl: string
}>()

const displayBox = computed(() => {
  const { box, figureBox: figure, structured, source } = props.visual
  if (structured && source === 'ocr' && figure && figure.width > 0 && figure.height > 0 &&
    figure.x >= box.x && figure.y >= box.y &&
    figure.x + figure.width <= box.x + box.width && figure.y + figure.height <= box.y + box.height) {
    return figure
  }
  return box
})

const cropStyle = computed(() => {
  const box = displayBox.value
  const aspect = Math.max(0.25, (box.width * props.visual.pageWidth) / Math.max(1, box.height * props.visual.pageHeight))

  return {
    aspectRatio: String(aspect),
    // A structured prompt also has a readable stem and selectable answers.
    // Avoid stretching its small source crop to the full worksheet width.
    maxWidth: props.visual.structured
      ? `max(18rem, min(${box.width * props.visual.pageWidth}px, ${aspect * 36}dvh))` : undefined,
  }
})

const imageStyle = computed(() => {
  const box = displayBox.value

  return {
    left: `${-(box.x / box.width) * 100}%`,
    top: `${-(box.y / box.height) * 100}%`,
    width: `${100 / box.width}%`,
    height: `${100 / box.height}%`,
  }
})
</script>

<template>
  <figure v-if="!visual.hidePreview" class="question-visual" :style="cropStyle">
    <img :src="assetUrl" alt="题目截图" :style="imageStyle" />
  </figure>
</template>
