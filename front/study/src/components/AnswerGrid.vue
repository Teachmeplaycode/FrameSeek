<script setup lang="ts">
import { computed } from 'vue'
import { TableColumnsSplit, TableRowsSplit } from 'lucide-vue-next'
import { initialGrid, type AnswerPlan } from '../services/quiz/answerLayout'

const props = defineProps<{
  label: string
  modelValue?: string[][]
  source?: AnswerPlan['source']
  disabled?: boolean
  timeline?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string[][]] }>()
const grid = computed(() => props.modelValue ?? initialGrid(props.timeline ? undefined : props.source))

function change(r: number, c: number, event: Event) {
  const rows = grid.value.map((row) => [...row])
  rows[r][c] = (event.target as HTMLInputElement).value
  emit('update:modelValue', rows)
}
function placeholder(r: number, c: number) {
  if (props.timeline) return r === 0 ? ['开始', '结束', '任务'][c] : ''
  if (!r) return props.source?.headers[c] || `列 ${c + 1}`
  return c === 0 ? props.source?.rows[r - 1]?.[0] || '' : ''
}
function extend(column: boolean) {
  const rows = grid.value
  emit('update:modelValue', column ? rows.map((row) => [...row, '']) : [...rows, Array<string>(rows[0].length).fill('')])
}
</script>

<template>
  <section class="answer-grid" :aria-label="label">
    <header>
      <strong>{{ label }}</strong>
      <button type="button" class="quiz-tool" aria-label="加一行" title="加一行" :disabled="disabled" @click="extend(false)">
        <TableRowsSplit :size="17" aria-hidden="true" />
      </button>
      <button v-if="!timeline" type="button" class="quiz-tool" aria-label="加一列" title="加一列" :disabled="disabled" @click="extend(true)">
        <TableColumnsSplit :size="17" aria-hidden="true" />
      </button>
    </header>
    <div class="answer-grid__scroller">
      <table :aria-label="label">
        <tbody>
          <tr v-for="(row, r) in grid" :key="r">
            <td v-for="(cell, c) in row" :key="c">
              <input :value="cell" :aria-label="`${label}，${r ? '第 ' + r + ' 行' : '列名'}，第 ${c + 1} 列`"
                :placeholder="placeholder(r, c)" :disabled="disabled" @input="change(r, c, $event)" />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <small v-if="source && !timeline" class="muted">灰字为题面提示，列名和内容均可自行填写。只保存实际输入的内容。</small>
  </section>
</template>

<style scoped>
.answer-grid { display: grid; min-width: 0; gap: .55rem; margin-block: .7rem; }
.answer-grid > header { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; margin: 0; }
.answer-grid strong { font-size: .88rem; margin-right: auto; }
.answer-grid__scroller { min-width: 0; overflow: auto; max-height: 46dvh; border: 1px solid var(--line-strong); border-radius: var(--radius-sm); }
.answer-grid table { border-collapse: collapse; width: 100%; table-layout: auto; }
.answer-grid td { border: 1px solid var(--line); padding: 0; min-width: 6rem; }
.answer-grid tr:first-child td { position: sticky; top: 0; background: var(--soft); font-weight: 600; }
.answer-grid input { border: 0; padding: .5rem; background: transparent; width: 100%; min-width: 0; color: var(--ink); border-radius: 0; font: inherit; }
.answer-grid input:focus { outline: 2px solid var(--ink); outline-offset: -2px; }
</style>
