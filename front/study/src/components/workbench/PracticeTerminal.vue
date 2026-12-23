<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { ArrowUp, FileText } from 'lucide-vue-next'
import type { ExerciseFile } from '../../services/workbench/spec'
import { shellHelp, simulate } from '../../services/workbench/shell'

const props = defineProps<{ files: ExerciseFile[]; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]] }>()
const state = computed(() => simulate(props.files, props.cells))
const command = ref('')
const position = ref<number>()
const selected = ref(props.files[0]!.name)
const current = computed(() => state.value.disk.has(selected.value) ? selected.value : props.files[0]!.name)
const output = ref<HTMLDivElement>()
const field = ref<HTMLInputElement>()

async function execute() {
  const value = command.value.trim()
  if (!value || props.locked || props.cells.length >= 50) return
  emit('change', [...props.cells, value])
  command.value = ''
  position.value = undefined
  await nextTick()
  const target = value.split('>')[1]?.trim()
  if (target && state.value.disk.has(target)) selected.value = target
  if (output.value) output.value.scrollTop = output.value.scrollHeight
  field.value?.focus()
  field.value?.scrollIntoView?.({ block: 'nearest' })
}
function recall(increment: number) {
  position.value = Math.max(0, Math.min(props.cells.length, (position.value ?? props.cells.length) + increment))
  command.value = props.cells[position.value] ?? ''
}
</script>

<template>
  <div class="shell">
    <div class="screen ink pixel">
    <div class="files">
      <button v-for="name in state.disk.keys()" :key="name" type="button" :aria-pressed="current === name"
        @click="selected = name"><FileText :size="14" />{{ name }}</button>
    </div>
    <pre class="contents">{{ state.disk.get(current) || '（空文件）' }}</pre>
    <div class="terminal" @keydown.stop>
      <div class="session"><span>模拟终端 · /practice</span><span>{{ cells.length }} / 50</span></div>
      <div ref="output" class="console-output" role="log" aria-label="命令输出">
        <div v-for="(entry, i) in state.log" :key="i">
          <pre><b>$</b> {{ entry.command }}</pre>
          <pre v-if="entry.output" :class="{ failed: entry.error }">{{ entry.output }}</pre>
        </div>
      </div>
      <form @submit.prevent="execute">
        <b>$</b><input ref="field" v-model="command" type="text" aria-label="输入命令" maxlength="320"
          :disabled="locked || cells.length >= 50" autocapitalize="off" autocomplete="off" spellcheck="false"
          @keydown.up.prevent="recall(-1)" @keydown.down.prevent="recall(1)" @input="position = undefined"
          :placeholder="cells.length >= 50 ? '已到上限，可重置本题后再练' : '输入命令，按回车执行'" />
        <button type="submit" :disabled="locked || !command.trim() || cells.length >= 50" aria-label="执行命令"><ArrowUp :size="16" /></button>
      </form>
    </div>
    </div>
    <div class="support">仅操作本题虚拟文件。支持 {{ shellHelp }}</div>
  </div>
</template>

<style scoped>
/* A shell session over the files of this question. */
.shell { min-width: 0; }
.screen { padding: 8px 22px 12px; }
.files, button, .session, form { display: flex; align-items: center; gap: 8px; }
.files { flex-wrap: wrap; gap: 0 22px; }
button { position: relative; min-height: 40px; padding: 0; border: 0; background: none; color: var(--faint); overflow-wrap: anywhere; }
button:not(:disabled):hover, button[aria-pressed=true] { color: var(--ink); }
button[aria-pressed=true]::after { content: ''; position: absolute; right: 0; bottom: 0; left: 0; height: 2px; background: currentColor; }
.shell pre { margin: 0; font: inherit; overflow-wrap: anywhere; white-space: pre-wrap; }
.contents { max-height: 190px; padding: 12px 0; overflow: auto; border-top: 1px solid var(--line); color: var(--code); }
.terminal { border-top: 1px solid var(--line-strong); }
.session { justify-content: space-between; padding: 9px 0; color: var(--faint); }
.console-output { max-height: 240px; overflow: auto; }
.console-output > div { margin-bottom: 6px; }
.console-output pre:not(.failed) + pre:not(.failed) { color: var(--code); }
.failed { color: var(--alert); }
b { color: var(--faint); font-weight: 400; }
form { min-height: 44px; }
form input:is(input, :focus) { flex: 1; min-width: 0; min-height: 0; border: 0; box-shadow: none; caret-color: var(--ink); caret-shape: block; font: inherit; scroll-margin-block: 14px; }
form button { flex: none; justify-content: center; width: 32px; min-height: 32px; border-radius: 50%; background: var(--ink); color: var(--on-ink); }
form button:not(:disabled):hover { background: var(--ink-hover); color: var(--on-ink); }
.support { padding: 10px 0; color: var(--faint); font-size: 13px; line-height: 1.8; }
</style>
