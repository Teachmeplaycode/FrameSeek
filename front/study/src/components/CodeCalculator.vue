<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowDownToLine, ChevronUp, CornerDownLeft, ListFilter, Loader2, Play, Square, Trash2 } from 'lucide-vue-next'
import { calculate, languages, type CalcLanguage, type Calculation } from '../services/editor/calculate'
import { formatShortcut } from '../services/platform'
import { publicStudyMode } from '../services/studyIdentity'
import PracticeCode from './workbench/PracticeCode.vue'

const props = defineProps<{
  disabled?: boolean
  target?: string
  block?: { lang: CalcLanguage; code: string }
  autofocus?: boolean
  fits?: (code: string) => boolean
}>()
const emit = defineEmits<{
  insert: [text: string]
  change: [lang: CalcLanguage, code: string]
  close: []
  leave: []
}>()
const web = publicStudyMode()
// Only table cells have a detached scratch calculator. Written answers own
// their source in the document, including across undo and question changes.
const tableLang = ref<CalcLanguage>(web ? 'javascript' : 'python')
const drafts = ref({ python: languages.python.example, javascript: languages.javascript.example, cpp: languages.cpp.example })
const lang = computed(() => props.block?.lang ?? tableLang.value)
const code = computed(() => props.block?.code ?? drafts.value[tableLang.value])
const unavailable = computed(() => web && lang.value !== 'javascript')
const result = ref<Calculation>()
const editor = ref<InstanceType<typeof PracticeCode>>()
const panel = ref<HTMLElement>()
const running = ref(false)
let controller: AbortController | undefined

function edit(value: string) {
  if (props.disabled) return
  if (props.block) emit('change', lang.value, value)
  else drafts.value[tableLang.value] = value
}
function switchLanguage(event: Event) {
  const select = event.target as HTMLSelectElement
  const next = select.value as CalcLanguage
  if (props.block) emit('change', next, code.value)
  else tableLang.value = next
  void nextTick(() => {
    select.value = lang.value
    editor.value?.focus()
  })
}
function cancel() {
  controller?.abort()
  controller = undefined
  running.value = false
}
watch([lang, code], () => {
  cancel()
  result.value = undefined
}, { flush: 'sync' })
watch(() => props.disabled, disabled => {
  if (disabled) cancel()
  else if (!props.block && panel.value?.style.display === 'none') void nextTick(() => panel.value?.scrollIntoView?.({ block: 'nearest' }))
})
onBeforeUnmount(cancel)
onMounted(() => {
  if (props.block && !props.autofocus) return
  editor.value?.focus()
  panel.value?.scrollIntoView?.({ block: 'nearest' })
})

async function run() {
  if (props.disabled || unavailable.value || running.value || !code.value.trim()) return
  // Once a snippet runs, Esc should go straight back to the answer.
  editor.value?.finishCompletion()
  const request = new AbortController()
  controller = request
  result.value = undefined
  running.value = true
  const timer = setTimeout(() => {
    if (controller !== request) return
    cancel()
    result.value = { error: '等待计算超时，请稍后重试。' }
  }, 25000)
  try {
    const value = await calculate(lang.value, code.value, request.signal)
    if (controller === request) {
      result.value = value
      await nextTick()
      if (controller === request && panel.value?.contains(document.activeElement)) {
        panel.value.querySelector('.output')?.scrollIntoView?.({ block: 'nearest' })
      }
    }
  } catch (e) {
    if (controller === request) result.value = { error: e instanceof Error && !(e instanceof TypeError)
      ? e.message : '暂时无法连接计算环境，请重试或切换到 JavaScript。' }
  } finally {
    clearTimeout(timer)
    if (controller === request) cancel()
  }
}
</script>

<template>
  <section ref="panel" class="calc" :class="{ 'calc--inline': block }" :aria-label="block ? '可运行代码块' : '代码计算'" @keydown.stop>
    <header>
      <select :value="lang" aria-label="计算语言" :disabled="disabled || running" @change="switchLanguage">
        <option v-for="(info, key) in languages" :key="key" :value="key"
          :disabled="web && key !== 'javascript'">{{ info.label }}{{ web && key !== 'javascript' ? '（需本机版）' : '' }}</option>
      </select>
      <button type="button" class="suggest" :disabled="disabled" aria-label="补全" title="代码补全（Alt + /）" @click="editor?.suggest()">
        <ListFilter :size="14" /><span>补全</span>
      </button>
      <button v-if="block && !code" type="button" :disabled="disabled" title="插入求和示例"
        @click="edit(languages[lang].example); editor?.focus()">示例</button>
      <span class="spacer" />
      <button v-if="running" type="button" @click="cancel"><Square :size="13" />停止</button>
      <button v-else class="run" type="button" aria-label="运行" :title="'运行代码（' + formatShortcut('Enter') + '）'"
        :disabled="disabled || unavailable || !code.trim()" @click="run">
        <Play :size="13" />运行 <kbd>{{ formatShortcut('Enter') }}</kbd>
      </button>
      <template v-if="block">
        <button type="button" :disabled="disabled" aria-label="在代码块后继续写" title="回到正文（Esc）" @click="emit('leave')">
          <CornerDownLeft :size="15" />
        </button>
        <button type="button" :disabled="disabled" aria-label="删除代码块" title="删除代码块（可撤销）" @click="emit('close')">
          <Trash2 :size="14" />
        </button>
      </template>
      <button v-else type="button" aria-label="收起代码计算" title="收起代码计算" @click="cancel(); emit('close')">
        <ChevronUp :size="16" />
      </button>
    </header>
    <PracticeCode :key="lang" ref="editor" calculator :name="languages[lang].file"
      :inline="!!block" :fits="fits" :locked="!!disabled" :value="code" @change="edit" @run="run" @leave="emit('leave')" />
    <div class="output" v-if="running || result || unavailable || !block" aria-live="polite">
      <span v-if="running"><Loader2 class="spin" :size="14" />正在计算…</span>
      <pre v-else-if="result?.error" role="alert">{{ result.error }}</pre>
      <template v-else-if="result?.output">
        <span v-if="block" class="output-label">输出</span><pre>{{ result.output }}</pre>
        <button v-if="block" type="button" class="insert" :disabled="disabled" title="在代码块下一行插入这次运行的输出"
          @click="emit('insert', result.output)"><ArrowDownToLine :size="14" />插入结果</button>
      </template>
      <span v-else-if="result">没有输出，请用 {{ lang === 'python' ? 'print' : lang === 'cpp' ? 'std::cout' : 'console.log' }} 打印结果。</span>
      <span v-else-if="unavailable">此语言需要本机版，网页版可运行 JavaScript。</span>
      <span v-else>{{ lang === 'javascript' ? '浏览器内运行' : '本机容器运行' }}，仅填入的结果会写入表格。</span>
    </div>
    <footer v-if="!block">
      <button type="button" class="insert" :disabled="disabled || !result?.output"
        @click="result?.output && emit('insert', result.output)">
        <ArrowDownToLine :size="14" />填入{{ target }}
      </button>
    </footer>
  </section>
</template>

<style scoped>
.calc { flex: none; min-width: 0; background: var(--panel-solid); border: 1px solid var(--line-strong); border-radius: 10px; margin: 10px; overflow: hidden; container: calc / inline-size; white-space: normal; }
.calc--inline { margin: 8px 0; text-align: left; }
.calc--inline:focus-within { border-color: var(--ink-soft); }
.calc--inline :deep(.practice-code .cm-editor.cm-focused) { outline: none; }
header, footer, button, .output, .output span { display: flex; align-items: center; gap: 5px; }
header, footer { padding: 5px 8px; flex-wrap: wrap; background: var(--soft); }
.calc > header { margin: 0; border-bottom: 1px solid var(--line); }
footer { justify-content: flex-end; border-top: 1px solid var(--line); }
.spacer { flex: 1; }
button, select { border: 1px solid transparent; font: 500 12px/1.5 var(--sans); min-height: 30px; padding: 4px 8px; color: var(--ink); background: transparent; border-radius: 6px; }
/* WebKit's native select ignores min-height and otherwise shrinks to 20px. */
select { width: auto; height: 30px; background: var(--panel-solid); border-color: var(--line); max-width: 100%; }
.run { color: var(--study-accent-ink, #fff); background: var(--study-accent, var(--blue)); }
.insert { margin-left: auto; flex-shrink: 0; color: var(--ink); background: var(--panel-solid); border-color: var(--line-strong); }
button:hover:enabled { border-color: var(--blue); }
button:disabled { opacity: .45; }
kbd { font: 11px var(--mono); opacity: .8; color: inherit; background: none; border: none; padding: 0; }
.calc :deep(.cm-editor) { height: clamp(116px, 18vh, 185px); }
.calc--inline :deep(.cm-editor) { height: auto; min-height: 80px; max-height: min(45vh, 320px); }
.output { border-top: 1px solid var(--line); padding: 7px 10px 7px 14px; color: var(--muted); background: var(--soft); font: 12px/1.65 var(--sans); }
.output-label { flex-shrink: 0; margin-right: 6px; }
.output pre { min-width: 0; max-height: 8em; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; font: 600 14px/1.55 var(--mono); color: var(--ink); }
.output pre[role=alert] { color: var(--alert); font-size: 12px; font-weight: 400; }
@container calc (max-width: 460px) {
  kbd, .suggest span { display: none; }
  button, select { padding: 4px 5px; }
  header, footer { gap: 3px; padding-inline: 5px; }
}
@container calc (max-width: 330px) {
  header select { max-width: 8em; }
  header button { padding-inline: 3px; }
  header { gap: 1px; }
}
</style>
