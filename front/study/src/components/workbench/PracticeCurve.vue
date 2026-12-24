<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import type { Dot } from '../../services/workbench/curve'
import { addPoint, curveAt, curvePath, movePoint } from '../../services/workbench/curveEditor'
import { readPoints, writePoints, type CurveBlock } from '../../services/workbench/software'
import ToolFrame from './ToolFrame.vue'

const props = defineProps<{ block: CurveBlock; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]] }>()
const paint = useId()
const plot = ref<HTMLElement>()
const size = ref(360)
let observer: ResizeObserver | undefined
onMounted(() => {
  if (plot.value?.clientWidth) size.value = plot.value.clientWidth
  if (typeof ResizeObserver === 'undefined') return
  observer = new ResizeObserver(([entry]) => { size.value = entry!.contentRect.width })
  observer.observe(plot.value!)
})
onBeforeUnmount(() => { release(); observer?.disconnect() })

const points = computed<Dot[]>(() => props.cells.length ? readPoints(props.cells) : props.block.points)
const chosen = ref<number>()
watch(() => props.block, () => { chosen.value = undefined })
const inner = (i: number | undefined): i is number => i !== undefined && i > 0 && i < points.value.length - 1
const set = (next: Dot[]) => { if (!props.locked) emit('change', writePoints(next)) }

function at(e: PointerEvent): Dot {
  const rect = plot.value!.getBoundingClientRect()
  return [(e.clientX - rect.left) / rect.width, 1 - (e.clientY - rect.top) / rect.height]
}
let release = () => {}
function drag(e: PointerEvent, i: number) {
  release()
  chosen.value = i
  const move = (next: PointerEvent) => { if (next.pointerId === e.pointerId) set(movePoint(points.value, i, ...at(next))) }
  const end = (next: PointerEvent) => { if (next.pointerId === e.pointerId) release() }
  release = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', end)
    window.removeEventListener('pointercancel', end)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', end)
  window.addEventListener('pointercancel', end)
}
function press(e: PointerEvent) {
  if (!e.isPrimary || e.button !== 0 || props.locked) return
  const dot = (e.target as Element).closest<HTMLElement>('[data-dot]')
  if (dot) return drag(e, Number(dot.dataset.dot))
  const added = addPoint(points.value, ...at(e))
  if (!added) return
  set(added.points)
  drag(e, added.index)
  void nextTick(() => plot.value?.querySelectorAll<HTMLElement>('[data-dot]')[added.index]?.focus({ preventScroll: true }))
}
function remove(i = chosen.value) {
  if (!inner(i) || props.locked) return
  chosen.value = undefined
  set(points.value.filter((_, k) => k !== i))
}
function keys(e: KeyboardEvent, i: number) {
  if (e.ctrlKey || e.metaKey || e.altKey) return
  const by = e.shiftKey ? .1 : .01
  const [x, y] = points.value[i]!
  const step = { ArrowLeft: [-by, 0], ArrowRight: [by, 0], ArrowUp: [0, by], ArrowDown: [0, -by] }[e.key]
  if (step) set(movePoint(points.value, i, x + step[0]!, y + step[1]!))
  else if (e.key === 'Delete' || e.key === 'Backspace') remove(i)
  else return
  e.preventDefault()
  e.stopPropagation()
}
// Evenly spaced steps of the input and what the curve makes of them, as shades.
const STEPS = Array.from({ length: 24 }, (_, i) => i / 23)
const shades = computed(() => ([['原来', props.block.points], ['现在', points.value]] as const).map(([name, dots]) => ({
  name, cells: STEPS.map(x => `rgb(${Array(3).fill(Math.round(curveAt([...dots], x) * 255)).join(' ')})`),
})))
const status = computed(() => props.locked ? '' : inner(chosen.value) ? '拖动或按方向键微调，双击删除这个点' : '点曲线所在的位置添加控制点，拖动调整')
</script>

<template>
  <ToolFrame :status="status">
    <div class="curve">
      <figure>
        <span class="axis axis--y">{{ block.y }}</span>
        <div ref="plot" class="plot" :data-locked="locked || undefined" @pointerdown="press">
          <svg aria-hidden="true" width="100%" height="100%">
            <defs><linearGradient :id="paint" gradientUnits="userSpaceOnUse" x1="0" x2="100%"><stop stop-color="#CCF43F" /><stop offset=".55" stop-color="#6CE880" /><stop offset="1" stop-color="#2ED9A6" /></linearGradient></defs>
            <path v-if="cells.length" class="before" :d="curvePath(block.points, size, size)" />
            <path class="line" :d="curvePath(points, size, size)" :stroke="`url(#${paint})`" />
          </svg>
          <button v-for="([x, y], i) in points" :key="i" type="button" class="dot" :data-dot="i" :disabled="locked" :aria-pressed="chosen === i"
            :aria-label="`第 ${i + 1} 点，${block.x} ${x}，${block.y} ${y}`" :style="{ left: x * 100 + '%', bottom: y * 100 + '%' }"
            @focus="chosen = i" @dblclick="remove(i)" @keydown="keys($event, i)" />
        </div>
        <span class="axis">{{ block.x }}</span>
      </figure>
      <div class="figures">
      <div v-for="row in shades" :key="row.name" class="shades" aria-hidden="true"><span>{{ row.name }}</span><i v-for="(c, i) in row.cells" :key="i" :style="{ background: c }" /></div>
      <table :aria-label="block.label + '控制点'">
        <thead><tr><th scope="col">点</th><th scope="col">{{ block.x }}</th><th scope="col">{{ block.y }}</th></tr></thead>
        <tbody><tr v-for="([x, y], i) in points" :key="i" :data-on="chosen === i || undefined"><td>{{ String(i + 1).padStart(2, '0') }}</td><td>{{ x.toFixed(2) }}</td><td>{{ y.toFixed(2) }}</td></tr></tbody>
      </table>
      </div>
    </div>
    <template #actions>
      <button type="button" :disabled="locked || !inner(chosen)" @click="remove()">删除此点</button>
      <button type="button" :disabled="locked || !cells.length" @click="chosen = undefined; emit('change', [])">恢复原形</button>
    </template>
  </ToolFrame>
</template>

<style scoped>
/* The plot, its figures beside it. The shape it had at first stays behind as a dashed line. */
.curve { display: grid; grid-template-columns: minmax(0, 420px) minmax(200px, 1fr); gap: 30px 44px; padding: 22px; }
figure { display: grid; gap: 8px; min-width: 0; margin: 0; }
.axis { color: var(--faint); text-align: right; }
.axis--y { text-align: left; }
.plot { position: relative; aspect-ratio: 1; background:
  repeating-linear-gradient(90deg, var(--line) 0 1px, transparent 1px 25%) 0 0 / calc(100% - 1px) 100%,
  repeating-linear-gradient(var(--line) 0 1px, transparent 1px 25%) 0 0 / 100% calc(100% - 1px); box-shadow: inset 0 0 0 1px var(--line-strong); cursor: crosshair; touch-action: none; }
.plot[data-locked] { cursor: default; }
svg { position: absolute; inset: 0; overflow: visible; pointer-events: none; }
path { fill: none; stroke-width: 2.5; }
.before { stroke: var(--faint); stroke-width: 1.5; stroke-dasharray: 2 5; }
.dot { position: absolute; width: 40px; height: 40px; margin: 0 0 -20px -20px; padding: 0; border: 0; background: none; cursor: grab; touch-action: none; }
.dot:active { cursor: grabbing; }
.dot:disabled { opacity: 1; }
.dot::before { content: ''; position: absolute; inset: 14px; border-radius: 3px; background: var(--paper); box-shadow: inset 0 0 0 2px var(--signal-lit); transition: scale 0.16s var(--ease); }
.dot:not(:disabled):hover::before { scale: 1.25; }
.dot[aria-pressed=true]::before { background: var(--signal-lit); }
.dot:focus-visible { outline: none; }
.dot:focus-visible::before { outline: 2px solid var(--ink); outline-offset: 3px; }
.figures { display: grid; align-content: start; gap: 6px; max-width: 640px; }
.shades { display: flex; align-items: center; height: 40px; }
.shades span { flex: none; width: 52px; color: var(--faint); }
.shades i { flex: 1; height: 100%; }
table { width: 100%; margin-top: 16px; border-collapse: collapse; text-align: right; }
th, td { padding: 6px 0; border-bottom: 1px solid var(--line); font-weight: 400; }
th { color: var(--faint); }
:is(th, td):first-child { color: var(--faint); text-align: left; }
tr[data-on] td { color: var(--signal-lit); }
@media (max-width: 700px) { .curve { grid-template-columns: minmax(0, 1fr); padding: 16px; } }
</style>
