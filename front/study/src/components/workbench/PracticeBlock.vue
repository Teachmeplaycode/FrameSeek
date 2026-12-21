<script setup lang="ts">
import { computed } from 'vue'
import { ArrowRight, Check, Circle, CircleDot, FileCode2, ListOrdered, Network, SquarePen, Table2, Terminal, Undo2 } from 'lucide-vue-next'
import { isReference, type Block } from '../../services/workbench/spec'
import PracticeFiles from './PracticeFiles.vue'
import PracticeTerminal from './PracticeTerminal.vue'
import PracticeTree from './PracticeTree.vue'

const props = defineProps<{ block: Block; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]] }>()
const icons = { files: FileCode2, table: Table2, terminal: Terminal, tree: Network, text: SquarePen, order: ListOrdered, select: CircleDot }
const reference = computed(() => isReference(props.block))
const blanks = computed(() => props.block.kind === 'table' ? props.block.rows.flat().flatMap((c, i) => c === null ? [i] : []) : [])
function update(index: number, value: string) {
  if (props.locked) return
  const cells = [...props.cells]
  while (cells.length <= index) cells.push('')
  cells[index] = value
  emit('change', cells)
}
function choose(i: number) {
  if (props.block.kind === 'select') emit('change', props.cells[0] === String(i) ? [] : [String(i)])
  if (props.block.kind === 'order' && !props.cells.includes(String(i))) emit('change', [...props.cells, String(i)])
}
</script>

<template>
  <section class="pb" :class="'pb--' + block.kind" :aria-label="block.label">
    <header>
      <component :is="icons[block.kind]" :size="17" :stroke-width="1.8" aria-hidden="true" />
      <h3>{{ block.label }}</h3>
      <small v-if="reference">只读</small>
      <small v-else-if="blanks.length">{{ blanks.filter(i => cells[i]?.trim()).length }} / {{ blanks.length }} 已填</small>
    </header>

    <PracticeFiles v-if="block.kind === 'files'" :block="block" :cells="cells" :locked="locked" @change="emit('change', $event)" />
    <PracticeTerminal v-else-if="block.kind === 'terminal'" :files="block.files" :cells="cells" :locked="locked" @change="emit('change', $event)" />
    <PracticeTree v-else-if="block.kind === 'tree'" :values="block.values" :cells="cells" :locked="locked" @change="emit('change', $event)" />

    <div v-else-if="block.kind === 'table'" class="grid-scroll">
      <table :aria-label="block.label">
        <thead><tr><th v-for="(title, i) in block.columns" :key="i" scope="col">{{ title }}</th></tr></thead>
        <tbody>
          <tr v-for="(row, r) in block.rows" :key="r">
            <td v-for="(value, c) in row" :key="c">
              <input v-if="value === null" type="text" autocomplete="off" :disabled="locked" maxlength="240"
                :aria-label="`第 ${r + 1} 行 ${block.columns[c]}`" :value="cells[r * row.length + c] ?? ''" placeholder="填写"
                @input="update(r * row.length + c, ($event.target as HTMLInputElement).value)" />
              <template v-else>{{ value }}</template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-else-if="block.kind === 'text'" class="writing">
      <textarea :aria-label="block.label" rows="4" :disabled="locked" maxlength="12000" :placeholder="block.placeholder"
        :value="cells[0] ?? ''" @input="update(0, ($event.target as HTMLTextAreaElement).value)" />
    </div>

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
  </section>
</template>

<style scoped>
.pb { min-width: 0; background: var(--panel-solid); border: 1px solid var(--line); border-radius: 14px; overflow: hidden; }
header { display:flex; gap: 8px; align-items: center; color: var(--blue); padding: 15px 18px; }
h3 { margin: 0; color: var(--ink); font-size: 14px; font-weight: 600; line-height: 1.5; flex: 1; overflow-wrap: anywhere; }
small { font-size: 12px; margin-inline-start: auto; color: var(--faint); }
.grid-scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; font-size: 13px; font-variant-numeric: tabular-nums; }
th, td { padding: 11px 15px; border-top: 1px solid var(--line); min-width: 3.4em; max-width: 22em; overflow-wrap: anywhere; }
th { background: var(--soft); font-weight: 500; color: var(--muted); word-break: keep-all; }
td { white-space: pre-wrap; }
input { width: 100%; min-width: 65px; max-width: 17rem; height: 35px; padding: 5px 9px; background: var(--panel-solid); border: 1px solid var(--line-strong); border-radius: 6px; }
input:focus, textarea:focus { outline: 2px solid var(--blue); outline-offset: 0; }
.writing { padding: 0 17px 16px; }
textarea { display:block; width: 100%; resize: vertical; padding: 12px; border: 1px solid var(--line); border-radius: 9px; background: var(--soft); font: 14px/1.75 var(--sans); }
.choices, .sequence, .choice { display:flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 14px; overflow-wrap: anywhere; }
.choices { padding: 0 18px 16px; }
.choice { background: var(--panel-solid); border: 1px solid var(--line-strong); border-radius: 8px; padding: 9px 12px; text-align: left; }
.choice:hover, .choice[aria-pressed=true] { background: var(--blue-wash); color: var(--blue); border-color: var(--blue-soft); }
.sequence { width: 100%; padding: 12px; background: var(--soft); border-radius: 9px; }
.sequence button { margin-left: auto; }
@media(max-width:650px) { td, th { padding: 9px; } input { min-width: 56px; } }
</style>
