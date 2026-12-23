<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { readLocal, writeLocal } from '../services/db/browserStorage'

const props = defineProps<{ variant: 'sidebar' | 'drawer' }>()
const emit = defineEmits<{ close: [] }>()
const storageKey = 'review.tutor-width'
const minWidth = 310
const panel = ref<HTMLElement>()
const frameWidth = ref(window.innerWidth)
/** The last third of the page: the question keeps its place when the panel opens (styles/base.css: --gutter, --anchor). */
const lastThird = () => {
  const gutter = Math.min(56, Math.max(24, (frameWidth.value + 76) * 0.032))
  return (frameWidth.value + gutter) / 3 - 24
}
const width = ref(Number(readLocal(storageKey)) || 0)
const maxWidth = computed(() => Math.max(minWidth, Math.min(680, frameWidth.value - 400)))
const clamp = (value: number) => Math.round(Math.min(maxWidth.value, Math.max(minWidth, value)))
const visibleWidth = computed(() => clamp(width.value || lastThird()))
const compact = ref(false)
const floating = computed(() => compact.value || props.variant === 'drawer')
const viewport = ref<{ top: string; height: string }>()
const style = computed(() => ({
  ...(floating.value ? viewport.value : {}),
  width: compact.value ? '100%' : visibleWidth.value + 'px',
}))

// An embedded document's visualViewport does not shrink with the host keyboard.
// Intersect the same-origin host's visible area with the iframe's own bounds.
const frame = window.frameElement
const host = frame ? window.parent : window
function measure() {
  frameWidth.value = window.innerWidth
  const visual = host.visualViewport
  const offset = frame?.getBoundingClientRect().top ?? 0
  const top = Math.max(0, (visual?.offsetTop ?? 0) - offset)
  const bottom = Math.min(window.innerHeight, (visual?.offsetTop ?? 0) + (visual?.height ?? host.innerHeight) - offset)
  const height = Math.max(0, bottom - top)
  compact.value = frameWidth.value < 850 || height < 380
  viewport.value = { top: top + 'px', height: height + 'px' }
}

let drag: { startX: number; width: number } | undefined
function begin(event: PointerEvent) {
  if (event.button !== 0) return
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  drag = { startX: event.clientX, width: visibleWidth.value }
}
function move(event: PointerEvent) {
  if (drag) width.value = clamp(drag.width + drag.startX - event.clientX)
}
function end() {
  if (!drag) return
  drag = undefined
  writeLocal(storageKey, String(width.value))
}
function resize(event: KeyboardEvent) {
  const next = { ArrowLeft: visibleWidth.value + 20, ArrowRight: visibleWidth.value - 20,
    Home: minWidth, End: maxWidth.value }[event.key]
  if (next === undefined) return
  event.preventDefault()
  width.value = clamp(next)
  writeLocal(storageKey, String(width.value))
}

measure()
onMounted(() => {
  window.addEventListener('resize', measure)
  host.visualViewport?.addEventListener('resize', measure)
  host.visualViewport?.addEventListener('scroll', measure)
  host.addEventListener('scroll', measure)
})
onBeforeUnmount(() => {
  window.removeEventListener('resize', measure)
  host.visualViewport?.removeEventListener('resize', measure)
  host.visualViewport?.removeEventListener('scroll', measure)
  host.removeEventListener('scroll', measure)
})
watch([panel, floating], ([element, modal], _, cleanup) => {
  if (!element || !modal) return
  const app = document.getElementById('app')
  const previous = document.activeElement
  const inert = app?.inert
  if (app) app.inert = true
  if (!element.contains(previous)) element.focus({ preventScroll: true })
  cleanup(() => {
    if (app) app.inert = Boolean(inert)
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
  })
}, { flush: 'post' })
</script>

<template>
  <Teleport to="body" :disabled="!floating">
    <div v-if="floating && !compact" class="tutor-backdrop" @click="emit('close')" />
    <aside ref="panel" class="question-tutor" :class="[`question-tutor--${variant}`,
      { 'question-tutor--floating': floating, 'question-tutor--fullscreen': compact }]"
      :style="style" :role="floating ? 'dialog' : undefined" :aria-modal="floating || undefined"
      aria-label="AI 答疑" tabindex="-1" @keydown.stop @keydown.esc="!$event.isComposing && emit('close')">
      <div v-if="!compact" class="tutor-resize" role="separator" tabindex="0" aria-orientation="vertical"
        aria-label="调整答疑栏宽度" title="拖动或按左右方向键调整宽度"
        :aria-valuenow="visibleWidth" :aria-valuemin="minWidth" :aria-valuemax="maxWidth"
        @pointerdown="begin" @pointermove="move" @lostpointercapture="end" @keydown="resize" />
      <slot />
    </aside>
  </Teleport>
</template>

<style scoped>
/* A column at the right edge behind one line. Too narrow for that, it is a sheet over the page. */
.question-tutor { position: relative; display: flex; flex-direction: column; gap: 10px; min-width: 0; min-height: 0; padding: 14px 20px max(14px, env(safe-area-inset-bottom)); border-left: 1px solid var(--line); background: var(--paper); color: var(--ink); }
.question-tutor--sidebar { grid-row: 2 / -1; grid-column: 2; padding-right: var(--gutter); }
.question-tutor--floating { position: fixed; z-index: 61; right: 0; padding-top: max(14px, env(safe-area-inset-top)); padding-inline: max(20px, env(safe-area-inset-left)) max(20px, env(safe-area-inset-right)); border-left: 0; background: var(--float); box-shadow: var(--shadow-float); }
.question-tutor--fullscreen { box-shadow: none; }
.tutor-backdrop { position: fixed; z-index: 60; inset: 0; background: var(--scrim); }
.tutor-resize { position: absolute; z-index: 1; top: 0; bottom: 0; left: -8px; width: 15px; cursor: col-resize; touch-action: none; user-select: none; }
.tutor-resize::after { content: ''; position: absolute; inset: 0 auto 0 7px; width: 1px; }
.tutor-resize:is(:hover, :focus-visible, :active)::after { width: var(--stroke); margin-left: -1px; background: var(--signal-ink); }
</style>
