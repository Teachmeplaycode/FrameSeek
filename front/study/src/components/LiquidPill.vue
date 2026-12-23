<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'

const props = withDefaults(defineProps<{
  watch: string | number | boolean | undefined
  selector?: string
  blur?: number
  radius?: string
}>(), {
  selector: '[aria-selected="true"], [aria-checked="true"], [aria-pressed="true"], .active',
  blur: 4,
})

const filterId = `study-goo-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
const anchor = ref<SVGSVGElement>()
const visible = ref(false)
const ready = ref(false)
const box = ref({ x: 0, y: 0, w: 0, h: 0 })

let observer: ResizeObserver | null = null
let raf = 0

function measure() {
  const parent = anchor.value?.parentElement
  if (!parent) return
  const active = parent.querySelector<HTMLElement>(props.selector)
  if (!active || !active.offsetWidth || !active.offsetHeight) {
    visible.value = false
    ready.value = false
    return
  }
  const next = {
    x: active.offsetLeft,
    y: active.offsetTop,
    w: active.offsetWidth,
    h: active.offsetHeight,
  }
  if (!visible.value || box.value.x !== next.x || box.value.y !== next.y || box.value.w !== next.w || box.value.h !== next.h) {
    box.value = next
    if (!visible.value) {
      visible.value = true
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => { ready.value = true })
    }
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
  <svg ref="anchor" class="study-liquid__defs" aria-hidden="true" focusable="false">
    <defs>
      <filter :id="filterId" x="-35%" y="-65%" width="170%" height="230%">
        <feGaussianBlur in="SourceGraphic" :stdDeviation="blur" result="blur" />
        <feColorMatrix in="blur" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 22 -9" result="goo" />
      </filter>
    </defs>
  </svg>
  <div
    v-if="visible"
    class="study-liquid"
    aria-hidden="true"
    :data-ready="ready || undefined"
    :style="{
      '--liq-x': `${box.x}px`,
      '--liq-y': `${box.y}px`,
      '--liq-w': `${box.w}px`,
      '--liq-h': `${box.h}px`,
      '--study-liquid-radius': radius || undefined,
      filter: `url(#${filterId})`,
    }"
  >
    <span class="study-liquid__blob study-liquid__blob--trail" />
    <span class="study-liquid__blob study-liquid__blob--mid" />
    <span class="study-liquid__blob study-liquid__blob--lead" />
  </div>
</template>
