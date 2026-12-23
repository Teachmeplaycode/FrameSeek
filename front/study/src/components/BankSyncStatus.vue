<script setup lang="ts">
import { computed, ref } from 'vue'
import { Cloud, CloudCheck, CloudOff, CloudUpload, RefreshCw } from 'lucide-vue-next'
import type { StudySet } from '../types'
import type { BankEntry } from '../services/db/accountBanks'
import { useAccountBanks } from '../stores/accountBanks'

const props = defineProps<{ id: string; set?: StudySet; entry?: BankEntry; disabled: boolean }>()
defineEmits<{ 'open-local': [] }>()
const account = useAccountBanks()
const dialog = ref<HTMLDialogElement>()
const selected = ref<BankEntry>()
const link = computed(() => props.set?.bankSync)
const busy = computed(() => account.busy[props.id])
const blocked = computed(() => props.set && account.blocked(props.set))
const error = computed(() => account.errors[props.id])
const different = computed(() => props.entry && props.set && props.entry.revision !== link.value?.revision)
const conflict = computed(() => different.value && (!link.value || link.value.pending))
const removed = computed(() => link.value?.revision && !props.entry && account.loaded && !account.message)
const size = computed(() => {
  const bytes = props.entry?.size ?? 0
  return bytes < 1048576 ? Math.max(1, Math.ceil(bytes / 1024)) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB'
})

function manage() {
  selected.value = props.entry
  dialog.value?.showModal()
}

function remove() {
  dialog.value?.close()
  if (selected.value) void account.remove(selected.value)
}

function resolve(useLocal: boolean) {
  const item = props.entry
  if (!item) return
  const change = useLocal ? '用本机题库覆盖账号中的版本' : '用账号题库覆盖本机保存的题目'
  if (!window.confirm(change + '？\n「' + item.title + '」的另一版本将被替换。保留本机答卷、错题和草稿。')) return
  if (useLocal) void account.upload(item.id, item.revision)
  else void account.pull(item, true)
}
</script>

<template>
  <div class="bank-sync">
    <div class="bank-sync__row">
      <span v-if="busy" role="status"><RefreshCw :size="15" class="spin" />{{ busy }}…</span>
      <span v-else-if="blocked && link?.pending"><Cloud :size="16" />整理后同步</span>
      <template v-else-if="link?.preparing && !conflict">
        <span><CloudOff :size="16" />待整理完成</span>
        <button type="button" :disabled="disabled || blocked" @click="account.upload(id)">同步已保存内容</button>
      </template>
      <template v-else-if="conflict">
        <span class="text-alert">两端均有改动</span>
        <button type="button" :disabled="disabled || blocked" @click="resolve(true)">保留本机版</button>
        <button type="button" :disabled="disabled || blocked" @click="resolve(false)">采用账号版</button>
      </template>
      <template v-else-if="different && entry">
        <span><Cloud :size="16" />账号有新版</span>
        <button v-if="error" type="button" :disabled="disabled || blocked" @click="$emit('open-local')">打开本机版</button>
        <button type="button" :disabled="disabled || blocked" @click="account.pull(entry)">更新到本机</button>
      </template>
      <template v-else-if="removed">
        <span><CloudOff :size="16" />账号副本已移除</span>
        <button type="button" :disabled="disabled || blocked" @click="account.upload(id, '')">重新同步</button>
      </template>
      <template v-else-if="!set">
        <span><Cloud :size="16" />账号题库 · {{ size }}</span>
        <button type="button" class="manage" :disabled="disabled" @click="manage">管理同步</button>
      </template>
      <template v-else-if="!link || link.pending">
        <span><CloudOff :size="16" />{{ error || !link ? '仅本机' : '等待同步' }}</span>
        <button type="button" :disabled="disabled || blocked" @click="account.upload(id)">
          <CloudUpload :size="15" />{{ error ? '重试同步' : '同步到账号' }}
        </button>
      </template>
      <template v-else>
        <span class="bank-sync__ok"><CloudCheck :size="16" />{{ entry ? '已同步' : '已存本机' }}</span>
        <button v-if="entry" class="manage" type="button" :disabled="disabled || blocked" @click="manage">管理同步</button>
      </template>
    </div>
    <p v-if="different && entry && !busy">
      账号版「{{ entry.title }}」 · {{ entry.questionCount }} 道题 · {{ new Date(entry.updatedAt).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' }) }}
    </p>
    <p v-if="error && !busy && !removed" role="alert">{{ error }}</p>
    <dialog ref="dialog" aria-label="管理同步" @click.self="dialog?.close()">
      <div v-if="selected">
        <h3>{{ selected.title }}</h3>
        <p>{{ selected.questionCount }} 道题 · {{ size }} · 仅当前账号可见</p>
        <p>移除账号副本后，新设备将无法打开这套题。已下载的题目、原文件和作答记录仍留在各自的设备上。</p>
        <footer>
          <button type="button" class="btn-outline" autofocus @click="dialog?.close()">取消</button>
          <button type="button" class="btn-ghost danger" :disabled="disabled || !!busy" @click="remove">移除账号副本</button>
        </footer>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
.bank-sync { margin-top: auto; font-size: 13px; color: var(--muted); }
.bank-sync__row, .bank-sync__row > * { display: flex; align-items: center; gap: 6px; }
.bank-sync__row { flex-wrap: wrap; gap: 2px 10px; justify-content: space-between; min-height: 32px; }
.bank-sync__row button { min-height: 34px; border: 0; padding: 0 2px; background: transparent; font: inherit; color: var(--blue); cursor: pointer; }
.bank-sync__row button:hover { text-decoration: underline; }
.bank-sync__row button:disabled { cursor: default; opacity: .55; }
.bank-sync__row .manage { color: var(--muted); }
.bank-sync__ok { color: var(--blue); }
.bank-sync > p { margin: 4px 0; line-height: 1.55; overflow-wrap: anywhere; }
.bank-sync [role="alert"] { color: var(--alert); }
dialog { width: min(400px, calc(100vw - 28px)); padding: 0; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel-solid); color: var(--ink); }
dialog::backdrop { background: rgb(16 18 23 / 45%); }
dialog > div { padding: 20px; line-height: 1.6; overflow-wrap: anywhere; }
dialog h3 { margin: 0; font-size: 18px; }
dialog p { color: var(--muted); font-size: 14px; }
dialog footer { display: flex; justify-content: flex-end; gap: 8px; }
@media (max-width: 720px) { .bank-sync__row button { min-height: 40px; } }
</style>
