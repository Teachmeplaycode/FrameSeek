<script setup lang="ts">
import { GripVertical } from 'lucide-vue-next'
import { ref } from 'vue'

const props = defineProps<{ modelValue: number }>()
const emit = defineEmits<{ 'update:modelValue': [value: number] }>()
const moving = ref(false)
const min = 32
const max = 60

function resize(value: number) {
  emit('update:modelValue', Math.max(min, Math.min(max, Math.round(value))))
}

function start(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0) return
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  moving.value = true
}

function move(event: PointerEvent) {
  const handle = event.currentTarget as HTMLElement
  if (!handle.hasPointerCapture(event.pointerId)) return
  const rect = handle.parentElement!.getBoundingClientRect()
  resize((event.clientX - rect.left - handle.offsetWidth / 2) * 100 / rect.width)
}

function keydown(event: KeyboardEvent) {
  const targets: Record<string, number> = {
    ArrowLeft: props.modelValue - 2, ArrowRight: props.modelValue + 2, Home: min, End: max, Enter: 44,
  }
  if (!Object.hasOwn(targets, event.key)) return
  event.preventDefault()
  resize(targets[event.key])
}
</script>

<template>
  <div class="workspace-divider" :class="{ moving }" role="separator" tabindex="0" aria-label="调整题目与作答区宽度"
    aria-orientation="vertical" :aria-valuemin="min" :aria-valuemax="max" :aria-valuenow="modelValue"
    :aria-valuetext="`题面占 ${modelValue}%`" title="拖动或用方向键调整宽度，双击或回车复位"
    @pointerdown="start" @pointermove="move" @lostpointercapture="moving = false"
    @dblclick="resize(44)" @keydown.stop="keydown">
    <GripVertical :size="14" aria-hidden="true" />
  </div>
</template>

<style scoped>
.workspace-divider { position: relative; display: grid; align-self: stretch; place-items: center; color: transparent; cursor: col-resize; touch-action: none; user-select: none; }
.workspace-divider::before { content: ''; position: absolute; inset: 0 0 0 auto; width: 1px; background: var(--line); }
.workspace-divider:is(:hover, :focus-visible, .moving)::before { width: var(--stroke); background: var(--ink); }
@container quiz-stage (max-width: 48rem) {
  .workspace-divider { display: none; }
}
</style>
