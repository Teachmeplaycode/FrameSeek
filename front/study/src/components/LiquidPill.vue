<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

/** The stretch of ink under the chosen word of a row; it slides when the choice changes. */
const props = withDefaults(defineProps<{
  watch: string | number | boolean | undefined
  selector?: string
}>(), {
  selector: '[aria-selected="true"], [aria-checked="true"], [aria-pressed="true"], .active',
})

const anchor = ref<HTMLElement>()
const ready = ref(false)
const box = ref<{ x: number; y: number; w: number; h: number } | null>(null)

let observer: ResizeObserver | null = null
let raf = 0

function measure() {
  const active = anchor.value?.parentElement?.querySelector<HTMLElement>(props.selector)
  if (!active || !active.offsetWidth || !active.offsetHeight) {
    box.value = null
    ready.value = false
    return
  }
  const next = { x: active.offsetLeft, y: active.offsetTop, w: active.offsetWidth, h: active.offsetHeight }
  const current = box.value
  if (current && current.x === next.x && current.y === next.y && current.w === next.w && current.h === next.h) return
  box.value = next
  // The first position is taken at once; only later changes slide.
  if (!current) {
    cancelAnimationFrame(raf)
    raf = requestAnimationFrame(() => { ready.value = true })
  }
}

onMounted(() => {
  measure()
  const parent = anchor.value?.parentElement
  if (parent && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(measure)
    observer.observe(parent)
  }
  window.addEventListener('resize', measure)
})

watch(() => props.watch, () => { void nextTick(measure) }, { flush: 'post' })

onBeforeUnmount(() => {
  cancelAnimationFrame(raf)
  observer?.disconnect()
  window.removeEventListener('resize', measure)
})
</script>

<template>
  <i
    ref="anchor"
    class="study-liquid"
    aria-hidden="true"
    :data-ready="ready || undefined"
    :style="box ? { '--liq-x': `${box.x}px`, '--liq-y': `${box.y}px`, '--liq-w': `${box.w}px`, '--liq-h': `${box.h}px` } : undefined"
  />
</template>
