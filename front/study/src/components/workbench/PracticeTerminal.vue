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
    <div class="support">仅操作本题虚拟文件。支持 {{ shellHelp }}</div>
  </div>
</template>

<style scoped>
.shell { font: 13px/1.65 var(--mono); min-width: 0; }
.files, button, .session, form { display: flex; gap: 6px; align-items: center; }
.files { padding: 0 16px 10px; flex-wrap: wrap; }
button { background: none; color: var(--muted); padding: 5px 9px; border: 0; font-size: 12px; border-radius: 6px; overflow-wrap: anywhere; }
button:hover, button[aria-pressed=true] { background: var(--blue-wash); color: var(--blue); }
.shell pre { font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
.contents { max-height: 180px; background: var(--soft); overflow: auto; padding: 12px 18px; border-top: 1px solid var(--line); }
.terminal { padding: 10px 18px; background: #171b25; color: #e1e5ef; }
.session { color: #b2bdd0; font: 12px var(--sans); justify-content: space-between; border-bottom: 1px solid #ffffff21; padding-bottom: 9px; }
.console-output { max-height: 230px; overflow: auto; padding-top: 10px; }
.console-output > div { margin-bottom: 8px; }
.failed { color: #ff9f95; }
b { color: #7fe2c0; }
form { min-height: 44px; padding-bottom: 10px; }
form input { scroll-margin-block: 14px; min-width: 0; flex: 1; caret-color: #7fe2c0; background: none; font: inherit; color: inherit; padding: 6px; border: none; }
form input::placeholder { color: #a7afbd; }
form button { background: #323c4e; padding: 8px; color: #fff; }
.support { font: 12px/1.8 var(--sans); padding: 12px 18px; color: var(--faint); }
</style>
