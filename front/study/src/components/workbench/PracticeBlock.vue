<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from 'vue'
import { ArrowRight, Check, Circle, SquareTerminal, Undo2 } from 'lucide-vue-next'
import { isReference, type Block } from '../../services/workbench/spec'
import { changeCell } from '../../services/workbench/interval'
import IntervalTable from './IntervalTable.vue'
import PracticeCurve from './PracticeCurve.vue'
import PracticeFiles from './PracticeFiles.vue'
import PracticeKeys from './PracticeKeys.vue'
import PracticeMatch from './PracticeMatch.vue'
import PracticeNodes from './PracticeNodes.vue'
import PracticeParams from './PracticeParams.vue'
import PracticeTerminal from './PracticeTerminal.vue'
import PracticeTree from './PracticeTree.vue'
const CodeCalculator = defineAsyncComponent(() => import('../CodeCalculator.vue'))
// Brings the whole text editor along; the other kinds do without it.
const PracticeWriting = defineAsyncComponent(() => import('./PracticeWriting.vue'))

const props = defineProps<{ block: Block; cells: string[]; locked: boolean; omitTitle?: boolean; hideChart?: boolean }>()
const emit = defineEmits<{ change: [cells: string[]]; busy: [value: boolean]; toggleChart: [] }>()
const reference = computed(() => isReference(props.block))
const blanks = computed(() => props.block.kind === 'table' ? props.block.rows.flat().flatMap((c, i) => c === null ? [i] : []) : [])
const calculatorOpen = ref<boolean>()
const selectedCell = ref<number>()
const cell = computed(() => selectedCell.value ?? blanks.value.find(i => !props.cells[i]) ?? blanks.value[0])
const cellName = computed(() => {
  if (props.block.kind !== 'table' || cell.value === undefined) return ''
  const columns = props.block.columns
  return `第 ${Math.floor(cell.value / columns.length) + 1} 行「${columns[cell.value % columns.length]}」`
})
const tableError = ref('')
function fillCell(value: string) {
  if (cell.value === undefined || props.locked) return
  if (props.block.kind === 'table' && props.block.interval && !/^[0-9]{1,12}$/.test(value)) {
    tableError.value = '请只输出一个非负整数。'
    return
  }
  tableError.value = value.length > 240 || /[\r\n]/.test(value) ? '每格限一行、240 字符，请只输出一个结果。' : ''
  if (!tableError.value) {
    selectedCell.value = cell.value
    update(cell.value, value)
  }
}
function selectCell(index: number) {
  selectedCell.value = index
  tableError.value = ''
}
function update(index: number, value: string) {
  if (props.locked || props.block.kind !== 'table') return
  selectCell(index)
  emit('change', changeCell(props.block, props.cells, index, value))
}
function choose(i: number) {
  if (props.block.kind === 'select') emit('change', props.cells[0] === String(i) ? [] : [String(i)])
  if (props.block.kind === 'order' && !props.cells.includes(String(i))) emit('change', [...props.cells, String(i)])
}
</script>

<template>
  <section class="pb" :class="'pb--' + block.kind" :aria-label="block.label">
    <header v-if="!omitTitle || blanks.length || reference">
      <h3>{{ block.label }}</h3>
      <small v-if="reference">只读</small>
      <button v-else-if="block.kind === 'table' && block.interval" type="button" class="btn-ghost btn-sm"
        :disabled="locked" :aria-expanded="!hideChart" @click="emit('toggleChart')">{{ hideChart ? '显示图示' : '收起图示' }}</button>
      <small v-else-if="blanks.length">{{ blanks.filter(i => cells[i]?.trim()).length }} / {{ blanks.length }} 已填</small>
      <button v-if="blanks.length" type="button" class="btn-ghost btn-sm" :aria-expanded="!!calculatorOpen"
        :disabled="locked" @click="calculatorOpen = !calculatorOpen"><SquareTerminal :size="14" />表格计算</button>
    </header>

    <PracticeFiles v-if="block.kind === 'files'" :block="block" :cells="cells" :locked="locked" @change="emit('change', $event)" />
    <PracticeTerminal v-else-if="block.kind === 'terminal'" :files="block.files" :cells="cells" :locked="locked" @change="emit('change', $event)" />
    <PracticeTree v-else-if="block.kind === 'tree'" :values="block.values" :cells="cells" :locked="locked" @change="emit('change', $event)" />
    <PracticeNodes v-else-if="block.kind === 'nodes'" :block="block" :cells="cells" :locked="locked" @change="emit('change', $event)" />
    <PracticeKeys v-else-if="block.kind === 'keys'" :block="block" :cells="cells" :locked="locked" @change="emit('change', $event)" />
    <PracticeParams v-else-if="block.kind === 'params'" :block="block" :cells="cells" :locked="locked" @change="emit('change', $event)" />
    <PracticeCurve v-else-if="block.kind === 'curve'" :block="block" :cells="cells" :locked="locked" @change="emit('change', $event)" />
    <PracticeMatch v-else-if="block.kind === 'match'" :block="block" :cells="cells" :locked="locked" @change="emit('change', $event)" />

    <IntervalTable v-else-if="block.kind === 'table' && block.interval" :block="block" :cells="cells" :locked="locked"
      :hidden="!!hideChart" :target="calculatorOpen ? cell : undefined" @select="selectCell" @edit="update" />
    <div v-else-if="block.kind === 'table'" class="grid-scroll">
      <table :aria-label="block.label">
        <thead><tr><th v-for="(title, i) in block.columns" :key="i" scope="col">{{ title }}</th></tr></thead>
        <tbody>
          <tr v-for="(row, r) in block.rows" :key="r">
            <td v-for="(value, c) in row" :key="c">
              <input v-if="value === null" type="text" autocomplete="off" :disabled="locked" maxlength="240"
                :class="{ target: calculatorOpen && cell === r * row.length + c }"
                @focus="selectCell(r * row.length + c)"
                :aria-label="`第 ${r + 1} 行 ${block.columns[c]}`" :value="cells[r * row.length + c] ?? ''" placeholder="填写"
                @input="update(r * row.length + c, ($event.target as HTMLInputElement).value)" />
              <template v-else>{{ value }}</template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <PracticeWriting v-else-if="block.kind === 'text'" :label="block.label" :placeholder="block.placeholder"
      :cells="cells" :locked="locked" @change="emit('change', $event)" @busy="emit('busy', $event)" />

    <div v-else class="choices">
      <div v-if="block.kind === 'order'" class="sequence" aria-live="polite">
        <span v-if="!cells.length">按顺序点击下方选项</span>
        <template v-for="(choice,i) in cells" :key="choice">
          <ArrowRight v-if="i" :size="15" /><strong>{{ block.items[Number(choice)] }}</strong>
        </template>
        <button type="button" class="btn-ghost btn-sm" :disabled="locked || !cells.length" @click="emit('change', cells.slice(0, -1))"><Undo2 :size="14" />撤销</button>
      </div>
      <button v-for="(item, i) in block.items" :key="i" type="button" class="choice"
        :disabled="locked || (block.kind === 'order' && cells.includes(String(i)))" :aria-pressed="cells.includes(String(i))" @click="choose(i)">
        <Check v-if="cells.includes(String(i))" :size="15" /><Circle v-else-if="block.kind === 'select'" :size="15" />{{ item }}
      </button>
    </div>
    <template v-if="calculatorOpen !== undefined && blanks.length">
      <div v-show="calculatorOpen" class="table-calc">
        <small>点击表格中的空格选择填入位置。{{ cell !== undefined && cells[cell] ? '插入结果将替换该格原有内容。' : '' }}</small>
        <CodeCalculator :disabled="locked || !calculatorOpen" :target="cellName"
          @close="calculatorOpen = false" @insert="fillCell" />
        <p v-if="tableError" class="error-line" role="alert">{{ tableError }}</p>
      </div>
    </template>
  </section>
</template>

<style scoped>
/* One tool: its name, then what is to be filled in. */
.pb { min-width: 0; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 18px; min-height: 42px; }
h3 { flex: 1; font-size: 15px; overflow-wrap: anywhere; }
small { color: var(--faint); font-size: 13px; }
.table-calc { padding: 8px 0; }
input.target { border-bottom-color: var(--ink); box-shadow: inset 0 -2px 0 var(--ink); }
.grid-scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 14px; text-align: left; font-variant-numeric: tabular-nums; }
th, td { min-width: 3.6em; max-width: 22em; padding: 7px 16px 7px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
tbody tr:last-child td { border-bottom: 1px solid var(--line); }
th { color: var(--faint); font-weight: 400; word-break: keep-all; }
td { white-space: pre-wrap; }
input:not([type='file']) { max-width: 17rem; min-width: 60px; min-height: 34px; height: 34px; font-size: 15px; font-weight: 600; }
input:not([type='file'])::placeholder { font-weight: 400; }
.choices { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 28px; padding: 4px 0 16px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.choice { display: inline-flex; align-items: center; gap: 8px; min-height: 42px; padding: 0; border: 0; border-bottom: 2px solid transparent; background: none; color: var(--ink); font-size: 15px; text-align: left; }
.choice svg { color: var(--faint); }
.choice:not(:disabled):hover { border-bottom-color: var(--line-strong); }
.choice[aria-pressed=true] { border-bottom-color: var(--ink); font-weight: 600; opacity: 1; }
.choice[aria-pressed=true] svg { color: var(--ink); }
.sequence { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; width: 100%; min-height: 48px; border-bottom: 1px solid var(--line); font-size: 15px; }
.sequence > span { color: var(--faint); }
.sequence strong { font-weight: 600; }
.sequence > svg { color: var(--faint); }
.sequence button { margin-left: auto; }
@media (pointer: coarse) {
  input:not([type='file']) { height: 40px; min-height: 40px; }
}
@media (max-width: 650px) {
  td, th { min-width: 2.7em; padding: 5px 8px 5px 0; }
  input:not([type='file']) { min-width: 48px; }
  .pb--table header { gap: 2px 12px; }
}
</style>
