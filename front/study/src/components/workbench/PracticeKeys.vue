<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { keyLabel, MODIFIERS } from '../../services/workbench/keyboard'
import { BOARD, chordOf, heldModifiers, MOUSE, PAD, PAGES } from '../../services/workbench/keyboardLayout'
import type { KeysBlock } from '../../services/workbench/software'
import ToolFrame from './ToolFrame.vue'

const props = defineProps<{ block: KeysBlock; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]] }>()

const root = ref<HTMLElement>()
const wide = ref(true)
let observer: ResizeObserver | undefined
onMounted(() => {
  if (root.value?.clientWidth) wide.value = root.value.clientWidth >= 640
  if (typeof ResizeObserver === 'undefined') return
  observer = new ResizeObserver(([entry]) => { wide.value = entry!.contentRect.width >= 640 })
  observer.observe(root.value!)
})
onBeforeUnmount(() => observer?.disconnect())

const active = ref<number>() // the action that is listening
const held = ref<string[]>([]) // modifiers down on the real keyboard
const latched = ref<string[]>([]) // modifiers tapped on the drawn one, waiting for a key
const struck = ref('')
const page = ref(0)
watch(() => [props.locked, props.block], stop)
const chords = (i: number) => props.cells[i]?.split(' ').filter(Boolean) ?? []
const down = computed(() => new Set([...held.value, ...latched.value, struck.value]))

function listen(i: number) {
  if (props.locked) return
  active.value = i
  void nextTick(() => root.value?.querySelectorAll<HTMLElement>('.action')[i]?.focus({ preventScroll: true }))
}
function stop() {
  active.value = undefined
  held.value = latched.value = []
  struck.value = ''
}
function write(i: number, value: string[]) {
  emit('change', props.block.actions.map((_, k) => k === i ? value.join(' ') : props.cells[k] ?? ''))
}
function strike(chord: string) {
  const i = active.value
  struck.value = chord.split('+').at(-1)!
  if (i !== undefined && chords(i).length < 4) write(i, [...chords(i), chord])
}
function record(e: KeyboardEvent, i: number) {
  if (active.value !== i || props.locked) return
  // While an action listens every key belongs to it, Tab included. Esc is the way out.
  e.preventDefault()
  e.stopPropagation()
  if (e.key === 'Escape') return stop()
  held.value = heldModifiers(e)
  const chord = !e.repeat && !e.isComposing && chordOf(e)
  if (chord) strike(chord)
}
function released(e: KeyboardEvent) {
  held.value = heldModifiers(e)
  struck.value = ''
}
function tap(key: string) {
  if (props.locked) return
  if (active.value === undefined) listen(Math.max(0, props.block.actions.findIndex((_, i) => !props.cells[i])))
  if (MODIFIERS.includes(key)) {
    latched.value = latched.value.includes(key) ? latched.value.filter(k => k !== key) : [...latched.value, key]
    return
  }
  strike([...MODIFIERS.filter(m => latched.value.includes(m)), key].join('+'))
  latched.value = []
  setTimeout(() => { struck.value = '' }, 180)
}
const status = computed(() => active.value === undefined ? '选一项，再按键盘或点下面的键'
  : chords(active.value).length === 4 ? '一项最多四次按键' : '正在录入，可以连按几次，Esc 结束')
const keysOf = (row: (string | [string, number])[]) => row.map(k => typeof k === 'string' ? [k, 1] as const : k)
</script>

<template>
  <ToolFrame :status="status">
    <div ref="root" class="keys">
      <ol>
        <li v-for="(action, i) in block.actions" :key="action">
          <button type="button" class="action" :disabled="locked" :aria-pressed="active === i"
            :aria-label="`${action}，${chords(i).length ? '已按 ' + chords(i).join(' ') : '未作答'}`"
            @click="active === i ? stop() : listen(i)" @keydown="record($event, i)" @keyup="released" @blur="active === i && stop()">
            <span class="no">{{ String(i + 1).padStart(2, '0') }}</span>
            <span class="what">{{ action }}</span>
            <span class="chords">
              <template v-for="(chord, c) in chords(i)" :key="c">
                <i v-if="c" class="then">→</i><kbd v-for="k in chord.split('+')" :key="k">{{ keyLabel(k) }}</kbd>
              </template>
              <i v-if="active === i" class="caret" /><i v-else-if="!chords(i).length" class="empty">未按键</i>
            </span>
          </button>
        </li>
      </ol>
      <!-- Pressing a drawn key must not take the focus from the action, or the real keyboard falls silent. -->
      <div class="board" :data-idle="active === undefined || undefined" aria-label="屏幕键盘" @mousedown.prevent>
        <template v-if="wide">
          <div v-for="(rows, part) in [BOARD, [...PAD, ...MOUSE]]" :key="part" class="part" :data-part="part ? 'side' : 'main'">
            <div v-for="(row, r) in rows" :key="r" class="row">
              <template v-for="([k, size], c) in keysOf(row)" :key="c">
                <button v-if="k" type="button" tabindex="-1" :disabled="locked" :style="{ flex: size }" :aria-pressed="down.has(k)" @click="tap(k)">{{ keyLabel(k) }}</button>
                <span v-else :style="{ flex: size }" />
              </template>
            </div>
          </div>
        </template>
        <div v-else class="part">
          <div class="row"><button v-for="k in MODIFIERS" :key="k" type="button" tabindex="-1" :disabled="locked" :aria-pressed="down.has(k)" @click="tap(k)">{{ k }}</button></div>
          <div v-for="(row, r) in PAGES[page]!.rows" :key="page + '.' + r" class="row">
            <template v-for="([k, size], c) in keysOf(row)" :key="c">
              <button v-if="k" type="button" tabindex="-1" :disabled="locked" :style="{ flex: size }" :aria-pressed="down.has(k)" @click="tap(k)">{{ keyLabel(k) }}</button>
              <span v-else :style="{ flex: size }" />
            </template>
          </div>
          <div class="pages"><button v-for="(p, i) in PAGES" :key="p.name" type="button" tabindex="-1" :aria-pressed="page === i" @click="page = i">{{ p.name }}</button></div>
        </div>
      </div>
    </div>
    <template #actions>
      <!-- These act on the listening action. Taking the focus would end the recording. -->
      <button type="button" :disabled="locked || active === undefined || !chords(active).length" @mousedown.prevent
        @click="active !== undefined && write(active, chords(active).slice(0, -1))">退一步</button>
      <button type="button" :disabled="locked || !cells.some(Boolean)" @mousedown.prevent @click="emit('change', [])">全部清空</button>
    </template>
  </ToolFrame>
</template>

<style scoped>
/* What to do on the left, what was pressed on the right, and the keyboard it was pressed on. */
ol { margin: 0; padding: 10px 0; list-style: none; }
.action { position: relative; display: flex; align-items: center; gap: 4px 18px; width: 100%; min-height: 48px; padding: 6px 22px; border: 0; border-radius: 0; background: none; text-align: left; }
.action:disabled { opacity: 1; }
.action:not(:disabled):hover, .action[aria-pressed=true] { background: var(--wash); }
.action[aria-pressed=true]::after { content: ''; position: absolute; inset: 0 0 0 auto; width: 3px; background: linear-gradient(#CCF43F, #6CE880 55%, #2ED9A6); }
.action:focus-visible { outline: none; }
.action:focus-visible:not([aria-pressed=true]) { outline: 2px solid var(--ink); outline-offset: -3px; }
.no { color: var(--faint); }
.action[aria-pressed=true] .no { color: var(--signal-lit); }
.what { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.chords { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
.chords i { color: var(--faint); font-style: normal; }
kbd { min-width: 28px; padding: 1px 8px 0; border-radius: 5px; background: var(--signal); color: var(--signal-on); font: inherit; text-align: center; animation: land 0.22s var(--ease) backwards; }
@keyframes land { from { transform: translateY(-5px); opacity: 0; } }
.chords .caret { width: 8px; height: 17px; background: var(--signal-lit); animation: blink 1.1s steps(1) infinite; }
@keyframes blink { 50% { opacity: 0; } }
.board { display: flex; gap: 20px; padding: 18px 22px; border-top: 1px solid var(--line); transition: opacity 0.2s; }
.board[data-idle] { opacity: 0.62; }
.board:hover { opacity: 1; }
.part { display: grid; flex: 1; align-content: start; gap: 5px; min-width: 0; }
.part[data-part=main] { flex: 15; }
.part[data-part=side] { flex: 4; }
.row { display: flex; gap: 5px; }
.row > * { flex: 1; min-width: 0; }
.row button { height: 34px; padding: 0; overflow: hidden; border: 0; border-radius: 5px; background: var(--wash); box-shadow: inset 0 0 0 1px var(--line-strong); color: var(--muted); white-space: nowrap; }
.row button:not(:disabled):hover { color: var(--ink); }
.row button:not(:disabled):active, .row button[aria-pressed=true] { background: var(--signal); box-shadow: none; color: var(--signal-on); }
.pages { display: flex; justify-content: space-between; gap: 12px; padding-top: 6px; }
.pages button { min-height: 44px; padding: 0; border: 0; background: none; color: var(--faint); white-space: nowrap; }
.pages button[aria-pressed=true] { color: var(--ink); box-shadow: inset 0 -2px 0 var(--signal-lit); }
@media (max-width: 600px) {
  .action { flex-wrap: wrap; padding-inline: 16px; }
  .chords { flex-basis: 100%; justify-content: flex-start; padding-left: 36px; }
  .board { padding: 14px 10px 4px; }
  .row { gap: 4px; }
  .row button { height: 44px; }
}
</style>
