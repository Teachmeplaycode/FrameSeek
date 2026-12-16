<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { readLocal, writeLocal } from '../services/db/browserStorage'

const props = defineProps<{ variant: 'sidebar' | 'drawer' }>()
const emit = defineEmits<{ close: [] }>()
const storageKey = 'review.tutor-width'
const minWidth = 310
const panel = ref<HTMLElement>()
const width = ref(Number(readLocal(storageKey)) || 390)
const frameWidth = ref(window.innerWidth)
const maxWidth = computed(() => Math.max(minWidth, Math.min(680, frameWidth.value - 400)))
const clamp = (value: number) => Math.round(Math.min(maxWidth.value, Math.max(minWidth, value)))
const visibleWidth = computed(() => clamp(width.value))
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
.question-tutor {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  gap: .6rem;
  background: var(--panel-solid, #fff);
  color: var(--ink);
  padding: .9rem 1rem;
  border-left: 1px solid var(--line);
  padding-bottom: max(.9rem, env(safe-area-inset-bottom));
}
.question-tutor--sidebar {
  grid-row: 2 / -1;
  grid-column: 2;
}
.question-tutor--floating {
  position: fixed;
  z-index: 61;
  right: 0;
  padding-top: max(.9rem, env(safe-area-inset-top));
  padding-inline: max(1rem, env(safe-area-inset-left)) max(1rem, env(safe-area-inset-right));
  box-shadow: -12px 0 36px rgb(16 18 23 / 14%);
}
.question-tutor--fullscreen { border: 0; }
.tutor-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgb(16 18 23 / 18%);
}
.tutor-resize {
  position: absolute;
  z-index: 1;
  top: 0;
  bottom: 0;
  left: -7px;
  width: 15px;
  display: grid;
  place-items: center;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
}
.tutor-resize::after {
  content: '';
  width: 4px;
  height: 40px;
  border-radius: 4px;
  background: var(--line-strong);
}
.tutor-resize:is(:hover, :focus-visible, :active)::after { background: var(--ink); }
</style>
