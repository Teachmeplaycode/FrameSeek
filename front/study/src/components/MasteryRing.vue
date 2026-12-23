<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(defineProps<{ value: number | null; size?: number; stroke?: number; label?: string }>(), { size: 64, stroke: 5, label: '掌握度' })
const radius = computed(() => (props.size - props.stroke) / 2)
const circumference = computed(() => 2 * Math.PI * radius.value)
const offset = computed(() => circumference.value * (1 - Math.min(1, Math.max(0, props.value ?? 0))))
</script>

<template>
  <div class="mastery-ring" :style="{ width: `${size}px`, height: `${size}px` }" role="img" :aria-label="`${label} ${value === null ? '暂无' : `${Math.round(value * 100)}%`}`">
    <svg :width="size" :height="size" :viewBox="`0 0 ${size} ${size}`" aria-hidden="true">
      <circle :cx="size / 2" :cy="size / 2" :r="radius" fill="none" stroke="var(--line)" :stroke-width="stroke" />
      <circle
        :cx="size / 2"
        :cy="size / 2"
        :r="radius"
        fill="none"
        stroke="var(--blue)"
        :stroke-width="stroke"
        stroke-linecap="round"
        :stroke-dasharray="circumference"
        :stroke-dashoffset="offset"
        :transform="`rotate(-90 ${size / 2} ${size / 2})`"
      />
    </svg>
    <span>{{ value === null ? '—' : Math.round(value * 100) }}<small v-if="value !== null">%</small></span>
  </div>
</template>
