<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { wirePath, type Point } from '../../services/workbench/graphEditor'
import type { MatchBlock } from '../../services/workbench/software'
import ToolFrame from './ToolFrame.vue'

const props = defineProps<{ block: MatchBlock; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]] }>()
type Side = 'left' | 'right'
const paint = useId()
const board = ref<HTMLElement>()
const held = ref<{ side: Side; i: number }>()
watch(() => [props.locked, props.block], () => { held.value = undefined })

const pairs = computed(() => props.block.left.flatMap((_, l) => props.cells[l] ? [{ l, r: Number(props.cells[l]) }] : []))
const partner = (side: Side, i: number) => side === 'left' ? pairs.value.find(p => p.l === i)?.r : pairs.value.find(p => p.r === i)?.l
function pick(side: Side, i: number) {
  if (props.locked) return
  const other = held.value
  if (!other || other.side === side) {
    held.value = other?.i === i && other.side === side ? undefined : { side, i }
    return
  }
  const l = side === 'left' ? i : other.i, r = side === 'right' ? i : other.i
  held.value = undefined
  // Joining a pair a second time takes it apart. An item has one partner, so an older pair gives way.
  const again = props.cells[l] === String(r)
  emit('change', props.block.left.map((_, k) => k === l ? (again ? '' : String(r)) : props.cells[k] === String(r) ? '' : props.cells[k] ?? ''))
}

// The items take the height their words need, so the wires are drawn to where they end up.
const ends = ref<{ left: Point[]; right: Point[] }>({ left: [], right: [] })
function measure() {
  const box = board.value?.getBoundingClientRect()
  if (!box) return
  const zoom = (board.value as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom ?? 1 // the preview is shown smaller
  const side = (name: Side) => [...board.value!.querySelectorAll(`[data-side=${name}]`)].map(el => {
    const r = el.getBoundingClientRect()
    return { x: ((name === 'left' ? r.right : r.left) - box.left) / zoom, y: (r.top + r.height / 2 - box.top) / zoom }
  })
  ends.value = { left: side('left'), right: side('right') }
}
let observer: ResizeObserver | undefined
onMounted(() => {
  measure()
  if (typeof ResizeObserver === 'undefined') return
  observer = new ResizeObserver(measure)
  observer.observe(board.value!)
})
onBeforeUnmount(() => observer?.disconnect())
watch(() => props.block, () => nextTick(measure))
const wires = computed(() => pairs.value.flatMap(({ l, r }) => {
  const a = ends.value.left[l], b = ends.value.right[r]
  return a && b ? [{ id: `${l}-${r}`, d: wirePath(a, b) }] : []
}))
const status = computed(() => held.value ? `「${props.block[held.value.side][held.value.i]}」和哪一项是一对？`
  : pairs.value.length === props.block.left.length ? '全部配好，点两端可以改' : '先点左边一项，再点右边和它对应的一项')
</script>

<template>
  <ToolFrame :status="status">
    <div ref="board" class="match" @keydown.esc.stop="held = undefined">
      <svg aria-hidden="true" width="100%" height="100%">
        <defs><linearGradient :id="paint" gradientUnits="userSpaceOnUse" x1="0" x2="100%"><stop stop-color="#CCF43F" /><stop offset=".55" stop-color="#6CE880" /><stop offset="1" stop-color="#2ED9A6" /></linearGradient></defs>
        <path v-for="w in wires" :key="w.id" pathLength="1" :d="w.d" :stroke="`url(#${paint})`" />
      </svg>
      <ul v-for="side in (['left', 'right'] as const)" :key="side">
        <li v-for="(item, i) in block[side]" :key="item">
          <button type="button" class="item" :data-side="side" :disabled="locked" :data-paired="partner(side, i) !== undefined || undefined"
            :aria-pressed="held?.side === side && held.i === i"
            :aria-label="item + (partner(side, i) !== undefined ? '，已配 ' + block[side === 'left' ? 'right' : 'left'][partner(side, i)!] : '')"
            @click="pick(side, i)">{{ item }}</button>
        </li>
      </ul>
    </div>
    <template #actions><button type="button" :disabled="locked || !pairs.length" @click="held = undefined; emit('change', [])">全部断开</button></template>
  </ToolFrame>
</template>

<style scoped>
/* Two lists with the space between them for the wires. */
.match { position: relative; display: grid; grid-template-columns: minmax(0, .8fr) minmax(0, 1.2fr); gap: clamp(44px, 14%, 150px); padding: 16px 22px; }
svg { position: absolute; inset: 0; overflow: visible; pointer-events: none; }
path { fill: none; stroke-width: 2; stroke-dasharray: 1; animation: draw 0.32s var(--ease) backwards; }
@keyframes draw { from { stroke-dashoffset: 1; } }
ul { display: grid; align-content: space-around; margin: 0; padding: 0; list-style: none; }
.item { position: relative; width: 100%; min-height: 44px; padding: 9px 18px 9px 0; border: 0; border-radius: 0; border-bottom: 1px solid var(--line); background: none; color: var(--muted); text-align: left; overflow-wrap: anywhere; }
.item[data-side=right] { padding: 9px 0 9px 18px; }
.item:disabled { opacity: 1; }
.item:is(:not(:disabled):hover, [data-paired], [aria-pressed=true]) { color: var(--ink); }
.item::after { content: ''; position: absolute; top: calc(50% - 5px); right: -5px; width: 10px; height: 10px; border-radius: 3px; background: var(--paper); box-shadow: inset 0 0 0 2px var(--faint); }
.item[data-side=right]::after { right: auto; left: -5px; }
.item:not(:disabled):hover::after { box-shadow: inset 0 0 0 2px var(--signal-lit); }
.item[data-paired]::after { background: var(--signal-lit); box-shadow: none; }
.item[aria-pressed=true]::after { background: var(--signal-lit); box-shadow: 0 0 0 4px color-mix(in srgb, var(--signal-lit) 26%, transparent); }
@media (max-width: 600px) { .match { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 40px; padding-inline: 16px; } }
</style>
