<script setup lang="ts">
import { computed } from 'vue'
import type { MathQuestionType } from '../types'
import { isMathImage, mathResponse } from '../services/questions/mathResponse'

import { photoParts } from '../services/editor/answerBlocks'
import MathText from './MathText.vue'

const props = defineProps<{ type?: MathQuestionType; value?: string | string[] }>()

const response = computed(() => mathResponse(props.value, props.type ?? 'proof'))
const image = computed(() => isMathImage(response.value[2]) ? response.value[2] : '')
const text = computed(() => response.value[1])
const parts = computed(() => image.value ? photoParts(text.value) : [text.value])
const notesLabel = computed(() => props.type === 'calculation' ? '计算过程' : props.type === 'proof' ? '证明过程' : props.type === 'drawing' ? '作图说明' : '')
</script>

<template>
  <div class="math-answer-view">
    <component :is="type && text.trim() ? 'dl' : 'div'" class="answer-content">
      <dt v-if="type && text.trim()" class="notes-label">{{ notesLabel }}</dt>
      <component :is="type && text.trim() ? 'dd' : 'div'" class="answer-parts">
        <template v-for="(part, index) in parts" :key="index">
          <p v-if="part.trim()" class="math-answer-view__text"><MathText :text="part" :math-only="type === 'calculation'" :infer="!!type" /></p>
          <img v-if="index === 0 && image" :src="image" :alt="type === 'drawing' ? '提交的作图' : '提交的手写过程'" loading="lazy" />
        </template>
      </component>
    </component>
    <p v-if="!image && !text.trim()">未作答</p>
  </div>
</template>

<style scoped>
.math-answer-view { display: grid; gap: 12px; min-width: 0; }
.answer-content, .answer-parts { display: grid; gap: 6px; min-width: 0; margin: 0; }
.notes-label { color: var(--faint); font-size: 13px; }
.math-answer-view__text { overflow-wrap: anywhere; white-space: pre-wrap; }
.math-answer-view img { display: block; width: auto; max-width: 100%; max-height: 500px; border-radius: var(--radius-xs); background: #fff; box-shadow: 0 0 0 1px var(--line); object-fit: contain; }
</style>
