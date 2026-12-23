<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from 'vue'
import { ArrowRight, Check, Circle, CircleDot, FileCode2, ListOrdered, Network, SquarePen, SquareTerminal, Table2, Terminal, Undo2 } from 'lucide-vue-next'
import { isReference, type Block } from '../../services/workbench/spec'
import { changeCell } from '../../services/workbench/interval'
import IntervalTable from './IntervalTable.vue'
import PracticeFiles from './PracticeFiles.vue'
import PracticeTerminal from './PracticeTerminal.vue'
import PracticeTree from './PracticeTree.vue'
import PracticeWriting from './PracticeWriting.vue'
const CodeCalculator = defineAsyncComponent(() => import('../CodeCalculator.vue'))

const props = defineProps<{ block: Block; cells: string[]; locked: boolean; omitTitle?: boolean; hideChart?: boolean }>()
const emit = defineEmits<{ change: [cells: string[]]; busy: [value: boolean]; toggleChart: [] }>()
const icons = { files: FileCode2, table: Table2, terminal: Terminal, tree: Network, text: SquarePen, order: ListOrdered, select: CircleDot }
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
      <component :is="icons[block.kind]" :size="17" :stroke-width="1.8" aria-hidden="true" />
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
.pb { min-width: 0; background: var(--panel-solid); border: 1px solid var(--line); border-radius: 9px; overflow: hidden; }
.pb--text { border: 0; border-radius: 0; overflow: visible; }
header { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; color: var(--blue); min-height: 42px; padding: 5px 12px; }
.pb--text header { padding-inline: 2px; }
.pb--terminal > :first-child:not(header) { padding-top: 10px; }
.table-calc { padding: 4px 8px; }
.table-calc small, .table-calc p { margin-inline: 10px; }
input.target { box-shadow: 0 0 0 2px var(--blue); }
h3 { margin: 0; color: var(--ink); font-size: 14px; font-weight: 600; line-height: 1.5; flex: 1; overflow-wrap: anywhere; }
small { font-size: 12px; margin-inline-start: auto; color: var(--faint); }
.grid-scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; font-size: 13px; font-variant-numeric: tabular-nums; }
/* Leave two full characters after padding, including WebKit's rounding of the table grid. */
th, td { padding: 6px 9px; border-top: 1px solid var(--line); min-width: 3.6em; max-width: 22em; overflow-wrap: anywhere; }
th { background: var(--soft); font-weight: 500; color: var(--muted); word-break: keep-all; }
td { white-space: pre-wrap; }
input { width: 100%; min-width: 60px; max-width: 17rem; min-height: 34px; height: 34px; padding: 4px 7px; background: var(--panel-solid); border: 1px solid var(--line-strong); border-radius: 6px; }
input:focus { outline: 2px solid var(--blue); outline-offset: 0; }
.choices, .sequence, .choice { display:flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 14px; overflow-wrap: anywhere; }
.choices { padding: 0 18px 16px; }
.choice { background: var(--panel-solid); border: 1px solid var(--line-strong); border-radius: 8px; padding: 9px 12px; text-align: left; }
.choice:hover, .choice[aria-pressed=true] { background: var(--blue-wash); color: var(--blue); border-color: var(--blue-soft); }
.sequence { width: 100%; padding: 12px; background: var(--soft); border-radius: 9px; }
.sequence button { margin-left: auto; }
@media (pointer: coarse) { input { min-height: 40px; } }
@media (max-width: 650px) {
  td, th { min-width: 2.7em; padding: 5px 3px; }
  input { min-width: 48px; padding-inline: 5px; }
  header { padding-inline: 8px; }
  .pb--table header { gap: 4px; }
  .pb--table button { padding-inline: 6px; }
}
</style>
