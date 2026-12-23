<script setup lang="ts">
import { computed, useId } from 'vue'
import { changedParam, initialParam, settle, type NumberField, type ParamsBlock } from '../../services/workbench/software'
import ToolFrame from './ToolFrame.vue'

const props = defineProps<{ block: ParamsBlock; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]] }>()
const group = useId()

const rows = computed(() => props.block.fields.map((field, i) => {
  const start = initialParam(field)
  const value = props.cells[i] || start
  return { field, i, start, value, changed: changedParam(field, props.cells[i]) }
}))
const changes = computed(() => rows.value.filter(r => r.changed).length)
function set(i: number, value: string) {
  if (!props.locked) emit('change', props.block.fields.map((_, k) => k === i ? value : props.cells[k] ?? ''))
}
function type(e: Event, field: NumberField, i: number) {
  const input = e.target as HTMLInputElement
  const value = input.value.trim() ? Number(input.value.replace('−', '-')) : NaN
  if (Number.isFinite(value)) set(i, settle(field, value))
  // What cannot be a value goes back to what it was. An unchanged value has to be written back by hand too.
  input.value = Number.isFinite(value) ? settle(field, value) : props.cells[i] || initialParam(field)
}
// The lit part runs from zero, or from the end nearest to it, to the value.
function lit(field: NumberField, value: string) {
  const share = (v: number) => (Math.min(field.max, Math.max(field.min, v)) - field.min) / (field.max - field.min) * 100
  const [a, b] = [share(0), share(Number(value))].sort((x, y) => x - y)
  return { '--from': a + '%', '--to': b + '%', '--at': share(Number(value)) + '%' }
}
</script>

<template>
  <ToolFrame :status="changes ? `已改 ${changes} 项` : '拖动、点选或直接输入数值'">
    <div class="panel">
      <div v-for="{ field, i, start, value, changed } in rows" :key="field.name" class="field" :data-type="field.type" :data-changed="changed || undefined">
        <span class="name" :id="group + i">{{ field.name }}</span>
        <template v-if="field.type === 'number'">
          <span class="slide" :style="lit(field, value)">
            <input type="range" :min="field.min" :max="field.max" :step="field.step" :value="value" :disabled="locked"
              :aria-labelledby="group + i" :aria-valuetext="value + ' ' + field.unit" @input="set(i, settle(field, Number(($event.target as HTMLInputElement).value)))" />
          </span>
          <label class="value"><input type="text" inputmode="decimal" autocomplete="off" maxlength="14" :disabled="locked" :value="value"
            :aria-label="field.name + ' 数值'" @change="type($event, field, i)" @keydown.enter.prevent="($event.target as HTMLInputElement).blur()" /><span>{{ field.unit }}</span></label>
        </template>
        <div v-else-if="field.type === 'choice'" class="options" role="radiogroup" :aria-labelledby="group + i">
          <label v-for="option in field.options" :key="option"><input type="radio" :name="group + i" :checked="value === option" :disabled="locked" @change="set(i, option)" /><span>{{ option }}</span></label>
        </div>
        <label v-else class="toggle"><input type="checkbox" :checked="value === 'on'" :disabled="locked" :aria-labelledby="group + i"
          @change="set(i, ($event.target as HTMLInputElement).checked ? 'on' : 'off')" /><span>{{ value === 'on' ? '开' : '关' }}</span></label>
        <small>{{ changed ? '初始 ' + (field.type === 'switch' ? (start === 'on' ? '开' : '关') : start) : '' }}</small>
      </div>
    </div>
    <template #actions><button type="button" :disabled="locked || !changes" @click="emit('change', [])">恢复初始值</button></template>
  </ToolFrame>
</template>

<style scoped>
/* A panel of settings, one line for each. What was changed is lit, and keeps its first value beside it. */
.panel { padding: 8px 22px; }
.field { display: grid; grid-template-columns: minmax(7em, 0.9fr) minmax(0, 2.6fr) minmax(76px, auto) 7em; align-items: center; gap: 0 22px; min-height: 48px; }
.field + .field { border-top: 1px solid var(--line); }
.name { color: var(--muted); overflow-wrap: anywhere; }
.field[data-changed] .name { color: var(--ink); }
small { overflow: hidden; color: var(--faint); font: inherit; text-align: right; text-overflow: ellipsis; white-space: nowrap; }
.slide { position: relative; height: 24px; }
/* Cells, like the bar of a terminal. */
.slide::before { content: ''; position: absolute; inset: 8px 0; background: linear-gradient(90deg, var(--line-strong) var(--from), transparent var(--from) var(--to), var(--line-strong) var(--to)), var(--muted); mask: repeating-linear-gradient(90deg, #000 0 5px, transparent 5px 8px); }
.field[data-changed] .slide::before { background: linear-gradient(90deg, var(--line-strong) var(--from), transparent var(--from) var(--to), var(--line-strong) var(--to)), var(--signal); }
.slide input { position: absolute; inset: 0; }
.slide input::-webkit-slider-runnable-track { background: none; }
.slide input::-moz-range-track { background: none; }
.slide input::-webkit-slider-thumb { width: 6px; height: 24px; margin-top: -12px; border-radius: 2px; background: var(--ink); }
.slide input::-moz-range-thumb { width: 6px; height: 24px; }
.value { display: flex; align-items: baseline; gap: 8px; border-bottom: 1px solid var(--line-strong); }
.value:focus-within { border-bottom-color: var(--ink); }
.value input:is(input, :focus) { width: 60px; min-height: 32px; height: 32px; border: 0; box-shadow: none; font: inherit; text-align: right; }
.field[data-changed] .value input { color: var(--signal-lit); }
.value span { color: var(--faint); }
.options { display: flex; flex-wrap: wrap; grid-column: 2 / 4; gap: 0 24px; }
.options label, .toggle { position: relative; display: inline-flex; align-items: center; min-height: 40px; color: var(--faint); cursor: pointer; }
.options input, .toggle input { position: absolute; width: 1px; height: 1px; opacity: 0; }
.options label:hover, .toggle:hover { color: var(--ink); }
.options label:has(:checked) { color: var(--ink); box-shadow: inset 0 -2px 0 var(--muted); }
.field[data-changed] .options label:has(:checked) { color: var(--signal-lit); box-shadow: inset 0 -2px 0 var(--signal-lit); }
.toggle { grid-column: 2 / 4; justify-self: start; color: var(--muted); }
.toggle::before { content: '[ ]'; content: '[ ]' / ''; width: 36px; }
.toggle:has(:checked)::before { content: '[x]'; content: '[x]' / ''; }
.field[data-changed] .toggle { color: var(--signal-lit); }
:is(.options label, .toggle):has(:focus-visible) { outline: 2px solid var(--ink); outline-offset: 2px; border-radius: var(--radius-xs); }
label:has(:disabled) { cursor: default; }
@media (max-width: 600px) {
  .panel { padding-inline: 16px; }
  .field { grid-template-columns: minmax(0, 1fr) auto; padding: 8px 0; }
  .slide, .options, .toggle { grid-column: 1 / -1; grid-row: 2; }
  .value { grid-column: 2; grid-row: 1; }
  small { grid-column: 1 / -1; grid-row: 3; text-align: left; }
  small:empty { display: none; }
  .field:not([data-type=number]) small { grid-column: 2; grid-row: 1; text-align: right; }
}
</style>
