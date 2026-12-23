<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { Minus, Plus } from 'lucide-vue-next'
import type { TableBlock } from '../../services/workbench/schema'
import { changeCell, intervalBindings, intervalState, scale } from '../../services/workbench/interval'

const props = defineProps<{ block: TableBlock; cells: string[]; locked: boolean; hidden: boolean; target?: number }>()
const emit = defineEmits<{ edit: [index: number, value: string]; select: [index: number] }>()
const description = useId()
const binding = computed(() => intervalBindings(props.block))
const view = computed(() => binding.value.view)
const axis = computed(() => scale(view.value.limit))
const percent = (n: number) => n * 100 / view.value.limit + '%'
const segment = (start: number, size: number) => ({ left: percent(start), width: percent(size) })

// Keep a drag preview in memory until release. Pointer cancellation (e.g.
// vertical scrolling on touch) leaves the saved answer and review untouched.
type Drag = { pointer: number; index: number; offset: number; max: number; next?: number }
const drag = ref<Drag>()
watch(() => [props.locked, props.hidden, props.block], () => { drag.value = undefined })
const state = computed(() => {
  const d = drag.value
  const cells = d?.next === undefined ? props.cells : changeCell(props.block, props.cells, d.index, String(d.next))
  return intervalState(binding.value, cells)
})
type Row = typeof state.value.rows[number]
function edit(row: Row, value: string) {
  if (!props.locked && value !== row.raw) emit('edit', row.index, value)
}
function setPosition(row: Row, pos: number) {
  edit(row, String(Math.min(row.max, Math.max(0, pos))))
}
function adjust(row: Row, by: number) {
  setPosition(row, row.start === null ? 0 : row.start + by)
}
function keys(e: KeyboardEvent, row: Row) {
  if (props.locked || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return
  switch (e.key) {
    case 'ArrowLeft': case 'ArrowDown': adjust(row, -1); break
    case 'ArrowRight': case 'ArrowUp': adjust(row, 1); break
    case 'Home': setPosition(row, 0); break
    case 'End': setPosition(row, row.max); break
    case 'Delete': case 'Backspace': edit(row, ''); break
    default: return
  }
  e.preventDefault()
}
function location(e: PointerEvent) {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  return (e.clientX - rect.left) / rect.width * view.value.limit
}
function begin(e: PointerEvent, row: Row) {
  if (!e.isPrimary || e.button !== 0 || props.locked || drag.value) return
  const track = e.currentTarget as HTMLElement
  const at = location(e)
  const hit = row.start !== null && at >= row.start && at < row.start + row.size
  track.setPointerCapture(e.pointerId)
  track.focus({ preventScroll: true })
  emit('select', row.index)
  drag.value = { pointer: e.pointerId, index: row.index, max: row.max, offset: hit ? at - row.start! : 0 }
}
function preview(e: PointerEvent) {
  const d = drag.value
  if (!d || d.pointer !== e.pointerId) return
  d.next = Math.max(0, Math.min(d.max, Math.round(location(e) - d.offset)))
}
function finish(e: PointerEvent) {
  const d = drag.value
  if (!d || d.pointer !== e.pointerId || props.locked) return
  preview(e)
  drag.value = undefined
  const row = state.value.rows.find(r => r.index === d.index)
  if (row && d.next !== undefined) setPosition(row, d.next)
}
function cancel(e: PointerEvent) {
  if (drag.value?.pointer === e.pointerId) drag.value = undefined
}
</script>

<template>
  <div class="interval-grid" :class="{ folded: hidden, wide: block.columns.length > 4 || view.limit > 999 }">
    <table :aria-label="block.label">
      <thead>
        <tr>
          <th v-for="c in binding.columnsShown" :key="c" scope="col" class="given">{{ block.columns[c] }}</th>
          <th scope="col" class="start">{{ view.start }}</th>
          <th v-if="!hidden" scope="col" class="visual">
            <div class="axis" :aria-label="'范围 0 至 ' + view.limit + ' ' + view.unit">
              <span v-for="n in axis.ticks" :key="n" :style="{ left: percent(n) }">{{ n }}</span>
            </div>
          </th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(row, r) in state.rows" :key="row.id"
          :class="{ overlap: row.invalid || row.overlaps.length, aiming: target === row.index }">
          <td v-for="c in binding.columnsShown" :key="c" class="given">
            <span class="mobile-label">{{ block.columns[c] }}&nbsp;</span>{{ row.row[c] }}
          </td>
          <td class="start">
            <span class="mobile-label">{{ view.start }}</span>
            <div class="position-editor">
              <button type="button" :disabled="locked || row.start === 0" :aria-label="row.id + ' ' + view.start + '减一'"
                @click="adjust(row, -1)"><Minus :size="14" /></button>
              <input type="text" inputmode="numeric" autocomplete="off" :disabled="locked" maxlength="12" placeholder="—"
                :aria-label="'第 ' + (r + 1) + ' 行 ' + view.start" :aria-invalid="row.invalid" :aria-describedby="description"
                :value="row.raw" @focus="emit('select', row.index)"
                @keydown.up.prevent="adjust(row, 1)" @keydown.down.prevent="adjust(row, -1)"
                @input="edit(row, ($event.target as HTMLInputElement).value)" />
              <button type="button" :disabled="locked || row.start === row.max" :aria-label="row.id + ' ' + view.start + '加一'"
                @click="adjust(row, 1)"><Plus :size="14" /></button>
            </div>
          </td>
          <td v-if="!hidden" class="visual">
            <div role="slider" :aria-label="row.id + ' ' + view.start + '图示'" :aria-disabled="locked" :tabindex="locked ? -1 : 0"
              :aria-valuemin="0" :aria-valuemax="row.max" :aria-valuenow="row.start ?? 0" :aria-describedby="description"
              :aria-valuetext="row.start === null ? (row.invalid ? '超出范围' : '未填') : row.start + ' ' + view.unit"
              class="track" :style="{ '--tick': percent(axis.grid) }" :class="{ dragging: drag?.index === row.index }"
              @keydown.stop="keys($event, row)" @pointerdown="begin($event, row)" @pointermove="preview"
              @pointerup="finish" @pointercancel="cancel" @lostpointercapture="cancel">
              <span v-if="row.start !== null" class="bar" :style="segment(row.start, row.size)" />
              <span v-for="(part, i) in row.overlaps" :key="i" class="collision" :style="segment(part.start, part.size)" />
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    <div :id="description" class="caption">
      <span role="status" :class="{ conflict: state.notice }">{{ state.notice || (state.complete ? '区间没有重叠' : (hidden ? '填写' : '点击刻度或填写') + view.start) }}</span>
      <span>{{ hidden ? '范围 0–' + view.limit : '拖动色块或按方向键调整' }} · {{ view.unit }}</span>
    </div>
  </div>
</template>

<style scoped>
.interval-grid {
  --teal: #108378;
  --red: color-mix(in srgb, var(--alert) 76%, var(--ink));
  --step-width: 104px;
  font-variant-numeric: tabular-nums;
  container: interval / inline-size;
}
:global(:root[data-frameseek-theme='dark'] .interval-grid) { --teal: #56c6b8; }
table { width: 100%; border-collapse: collapse; font-size: 13px; text-align: center; }
th, td { padding: 5px 10px; border-block-start: 1px solid var(--line); overflow-wrap: anywhere; }
th { font-weight: 500; color: var(--muted); background: var(--soft); line-height: 1.45; }
.given { width: 9%; max-width: 10em; }
td.given:first-child { font-weight: 620; }
.folded .given { width: auto; }
.start { width: calc(var(--step-width) + 20px); }
.wide { --step-width: 132px; }
.position-editor { display: flex; align-items: center; width: var(--step-width); max-width: 100%; margin: auto; border: 1px solid var(--line-strong); border-radius: 7px; }
.aiming .position-editor, .position-editor:focus-within { box-shadow: 0 0 0 1px var(--ink-soft); }
.position-editor button, .position-editor input {
  min-width: 0; min-height: 0; height: 32px; border: 0; border-radius: 6px; padding: 0;
  background: transparent; color: var(--muted); font: inherit;
}
.position-editor button { flex: 1 0 28px; display: grid; place-items: center; }
.position-editor button:hover:not(:disabled) { background: var(--blue-wash); color: var(--ink); }
.position-editor input { width: 38%; color: var(--ink); text-align: center; font-weight: 600; }
.position-editor input:focus { outline: 0; box-shadow: none; background: var(--soft); }
.position-editor :focus-visible, .track:focus-visible { outline: 2px solid var(--ink); outline-offset: 1px; }
.visual { padding-inline: 13px 18px; }
.axis { position: relative; height: 1.45em; font-size: 12px; }
.axis span { position: absolute; white-space: nowrap; transform: translateX(-50%); }
.axis span:first-child { transform: none; }
.axis span:last-child { transform: translateX(-100%); }
.track {
  overflow: clip; border-radius: 3px; position: relative; height: 36px; touch-action: pan-y; user-select: none;
  background: linear-gradient(90deg, var(--line) 1px, transparent 1px) left center / max(var(--tick), 4px) 82% repeat-x;
  cursor: crosshair;
}
.track::before { content: ''; position: absolute; inset: 50% 0 auto; border-top: 1px solid var(--line); }
.bar, .collision { position: absolute; top: 21%; height: 58%; min-width: 2px; max-width: 100%; }
.bar { border-radius: 4px; background: var(--teal); cursor: grab; }
.track.dragging, .track.dragging .bar { cursor: grabbing; }
.track.dragging .bar, .track:focus-visible .bar { box-shadow: 0 0 0 2px var(--panel-solid), 0 0 0 3px var(--teal); }
.collision {
  background: repeating-linear-gradient(135deg, var(--red) 0 3px, var(--alert-wash) 3px 6px);
  box-shadow: inset 0 0 0 1px var(--red); pointer-events: none;
}
.track[aria-disabled=true], .track[aria-disabled=true] .bar { cursor: default; }
.overlap td:first-child, .conflict { color: var(--red); }
.overlap .position-editor { border-color: var(--red); }
.caption { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 2px 10px; padding: 7px 12px; font-size: 12px; line-height: 1.5; color: var(--muted); border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.mobile-label { display: none; }
@media (pointer: coarse) {
  .position-editor button, .position-editor input, .track { height: 38px; }
  .position-editor button { flex-basis: 30px; }
  .position-editor input { font-size: 16px; }
}
@container interval (max-width: 690px) {
  .given { width: 11%; }
  th, td { padding-inline: 4px; }
  .visual { padding-inline: 6px 10px; }
  .start { width: calc(var(--step-width) + 9px); }
  .caption { padding-inline: 8px; }
}
@container interval (max-width: 480px) {
  table { font-size: 12px; }
  th, td { padding-inline: 2px; }
  .axis span:not(:first-child,:last-child) { display: none; }
  .axis span:nth-child(3):not(:last-child) { display: inline; }
  .position-editor { width: 92px; }
  .start { width: 97px; }
  .given { width: 10.5%; }
  .caption span:last-child { font-size: 11px; }
}
/* Break each wide record into a compact label/value line and its own track.
   Column numbers and the bound field do not depend on this visual order. */
@container interval (max-width: 320px) or ((max-width: 600px) and style(--step-width: 132px)) {
  table, thead, tbody { display: block; }
  tr { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 8px; border-top: 1px solid var(--line); padding: 4px 8px; }
  td, th { padding: 0; border: 0; }
  .given, .start { width: auto; text-align: left; }
  th:not(.visual), .folded thead { display: none; }
  .mobile-label { display: inline; color: var(--faint); font-weight: 400; }
  .start { margin-left: auto; display: flex; align-items: center; gap: 4px; }
  .position-editor { width: min(var(--step-width), 43cqi); }
  .visual { flex: 1 1 100%; padding: 0; background: transparent; }
  .track { height: 32px; }
}
</style>
