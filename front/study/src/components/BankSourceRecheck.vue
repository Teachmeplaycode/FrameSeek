<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { FileSearch, Loader2, Undo2 } from 'lucide-vue-next'
import { applySourceReport, inspectSourceBank, type SourceReport } from '../services/importers/sourceRecheck'
import { useReviewStore } from '../stores/review'

const store = useReviewStore()
const emit = defineEmits<{ inspect: [id: string] }>()
const report = shallowRef<SourceReport>()
const undo = shallowRef<SourceReport>()
const phase = ref<'checked' | 'applied' | 'undone'>('checked')
const busy = ref('')
const error = ref('')
let controller: AbortController | undefined

function reset() {
  controller?.abort()
  busy.value = error.value = ''
  report.value = undo.value = undefined
}
watch(() => [store.currentSet, store.currentSet?.sourceAssetId], reset)
onBeforeUnmount(reset)

async function run(mode: 'check' | 'apply' | 'undo') {
  const bank = store.currentSet
  if (!bank || busy.value) return
  const active = new AbortController()
  controller = active
  busy.value = mode === 'check' ? '正在本地核对 Word 原件' : mode === 'apply' ? '正在保存修复' : '正在撤销修复'
  error.value = ''
  try {
    if (mode === 'check') {
      report.value = undefined
      const checked = await inspectSourceBank(bank, active.signal)
      if (active.signal.aborted || bank !== store.currentSet) return
      report.value = checked
      phase.value = 'checked'
    } else {
      const target = mode === 'undo' ? undo.value : report.value
      if (!target) return
      const result = await applySourceReport(store, target, active.signal)
      if (active.signal.aborted || bank !== store.currentSet) return
      phase.value = mode === 'apply' ? 'applied' : 'undone'
      undo.value = mode === 'apply' ? result.undo : undefined
      report.value = { ...target, changes: result.applied, review: [...target.review, ...result.conflicts] }
    }
  } catch (cause) {
    if (!active.signal.aborted) {
      error.value = cause instanceof Error && /^(未找到|原件|原文件|题目或原件)/.test(cause.message)
        ? cause.message : '未能读取或保存复查结果，请检查原文件或浏览器存储空间。'
    }
  } finally {
    if (active === controller) busy.value = ''
  }
}
</script>

<template>
  <section class="source-check" aria-label="题库原件复查">
    <div class="source-check__actions">
      <button type="button" class="btn-outline btn-sm" :disabled="!!busy" @click="run('check')">
        <FileSearch :size="15" />按原件复查
      </button>
      <span v-if="busy" role="status"><Loader2 :size="14" class="spin" /> {{ busy }}</span>
      <span v-else-if="!store.currentSet?.sourceAssetId">未保存 Word 原件，无法复查。</span>
      <span v-else-if="!report">在本地比对题型、空位、标答、选项和图表，复查后再选择是否修复。</span>
      <span v-else role="status">
        已查 {{ report.total - report.skipped }} 题
        <template v-if="report.skipped"> · 跳过 {{ report.skipped }} 题</template>
        · {{ phase === 'checked' ? '可修复' : phase === 'applied' ? '已修复' : '已撤销' }} {{ report.changes.length }} 题
        · 待核对 {{ report.review.length }} 项
      </span>
      <button v-if="phase === 'checked' && report?.changes.length" type="button" class="btn-dark btn-sm"
        :disabled="!!busy" @click="run('apply')">应用 {{ report.changes.length }} 处修复</button>
      <button v-if="undo" type="button" class="btn-outline btn-sm" :disabled="!!busy" @click="run('undo')">
        <Undo2 :size="14" />撤销上次修复
      </button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-if="report">
      <p v-if="report.changes.length || undo" class="muted">只更新题库，草稿和历史成绩保持不变。可在本页撤销最近一次修复。</p>
      <p v-for="warning in report.warnings" :key="warning">{{ warning }}</p>
      <details v-if="report.changes.length || report.review.length" :open="phase === 'checked'">
        <summary>查看差异与待核对项</summary>
        <ul>
          <li v-for="(item, index) in [...report.changes, ...report.review]" :key="index">
            <strong>{{ index >= report.changes.length ? '待核对' : phase === 'checked' ? '可修复' : phase === 'applied' ? '已修复' : '已撤销' }}</strong>
            <button v-if="item.id" type="button" class="btn-ghost btn-sm" @click="emit('inspect', item.id)">
              {{ item.position }}
            </button>
            <span v-else>{{ item.position }}</span>
            {{ item.detail }}
          </li>
        </ul>
      </details>
    </template>
  </section>
</template>

<style scoped>
.source-check {
  font-size: 14px;
  margin-bottom: 14px;
  color: var(--ink-soft);
  border-bottom: 1px solid var(--line);
  padding-bottom: 12px;
}
.source-check__actions, li { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; }
.source-check__actions span { display: inline-flex; align-items: center; gap: 6px; }
summary { cursor: pointer; font-weight: 600; }
details, p { margin: 8px 0 0; }
[role='alert'] { color: var(--alert); }
ul { list-style: none; margin: 8px 0 0; padding: 0; max-height: min(34vh, 300px); overflow: auto; }
li { border-top: 1px solid var(--line); padding: 6px 0; overflow-wrap: anywhere; }
li button { text-decoration: underline; text-underline-offset: 3px; }
</style>
