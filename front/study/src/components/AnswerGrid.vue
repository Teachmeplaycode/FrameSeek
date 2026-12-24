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
.answer-grid { display: grid; gap: 4px; min-width: 0; margin-block: 16px; }
.answer-grid > header { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-height: 0; margin: 0; }
.answer-grid strong { margin-right: auto; font-size: 14px; font-weight: 600; }
.answer-grid__scroller { min-width: 0; max-height: 46dvh; overflow: auto; border-bottom: 1px solid var(--line-strong); }
.answer-grid table { width: 100%; border-collapse: separate; border-spacing: 0; table-layout: auto; }
.answer-grid td { min-width: 6rem; padding: 0; border-bottom: 1px solid var(--line); }
.answer-grid td + td { border-left: 1px solid var(--line); }
.answer-grid tr:last-child td { border-bottom: 0; }
.answer-grid tr:first-child td { position: sticky; z-index: 1; top: 0; border-bottom-color: var(--ink); background: var(--paper); }
.answer-grid input { min-width: 0; min-height: 40px; padding: 0 12px; border: 0; font-size: 15px; }
.answer-grid td:first-child input { padding-left: 2px; }
.answer-grid tr:first-child input { font-weight: 600; }
.answer-grid input:focus { box-shadow: inset 0 -2px 0 var(--ink); }
</style>
