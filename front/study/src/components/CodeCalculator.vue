<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowDownToLine, ChevronUp, CodeXml, ListFilter, Loader2, Play, Square } from 'lucide-vue-next'
import { calculate, calculationBlocks, formatCalculation, languages, type CalcLanguage, type Calculation } from '../services/editor/calculate'
import { formatShortcut } from '../services/platform'
import { publicStudyMode } from '../services/studyIdentity'
import PracticeCode from './workbench/PracticeCode.vue'

const props = defineProps<{ disabled?: boolean; target?: string; resultOnly?: boolean; answer?: string }>()
const emit = defineEmits<{ insert: [text: string, block: boolean]; close: [] }>()
const web = publicStudyMode()
const lang = ref<CalcLanguage>(web ? 'javascript' : 'python')
const drafts = ref({ python: languages.python.example, javascript: languages.javascript.example, cpp: languages.cpp.example })
const code = computed(() => drafts.value[lang.value])
const blocks = computed(() => calculationBlocks(props.answer ?? '', web))
const result = ref<Calculation>()
const editor = ref<InstanceType<typeof PracticeCode>>()
const panel = ref<HTMLElement>()
const running = ref(false)
let controller: AbortController | undefined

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
  // Unlocking the entire board after grading should not move the viewport.
  else if (panel.value?.style.display === 'none') void nextTick(() => panel.value?.scrollIntoView?.({ block: 'nearest' }))
})
onBeforeUnmount(cancel)
onMounted(() => {
  editor.value?.focus()
  panel.value?.scrollIntoView?.({ block: 'nearest' })
})

async function loadBlock(event: Event) {
  const select = event.target as HTMLSelectElement
  const block = blocks.value[select.selectedIndex - 1]
  select.selectedIndex = 0
  if (!block || props.disabled || running.value) return
  lang.value = block.lang
  // Let CodeMirror mount for the chosen language first so loading can be undone.
  await nextTick()
  drafts.value[block.lang] = block.code
  result.value = undefined
  editor.value?.focus()
}

async function run() {
  if (props.disabled || running.value || !code.value.trim()) return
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
        panel.value.querySelector('footer')?.scrollIntoView?.({ block: 'nearest' })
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
  <section ref="panel" class="calc" aria-label="代码计算" @keydown.stop>
    <header>
      <select v-model="lang" aria-label="计算语言" :disabled="disabled || running">
        <option v-for="(info, key) in languages" :key="key" :value="key"
          :disabled="web && key !== 'javascript'">{{ info.label }}{{ web && key !== 'javascript' ? '（需本机版）' : '' }}</option>
      </select>
      <select v-if="blocks.length" class="reuse" aria-label="复用代码块" title="把已插入的代码复制到计算区，可撤销。"
        :disabled="disabled || running" @change="loadBlock">
        <option disabled selected>复用代码</option>
        <option v-for="item of blocks" :key="item.number" :value="item.number">
          第 {{ item.number }} 段 · {{ languages[item.lang].label }} · {{ item.code.trim().split('\n')[0]?.slice(0, 32) }}
        </option>
      </select>
      <button type="button" class="suggest" :disabled="disabled" aria-label="补全" title="代码补全（Alt + /）" @click="editor?.suggest()">
        <ListFilter :size="14" /><span>补全</span>
      </button>
      <span class="spacer" />
      <button v-if="running" type="button" @click="cancel"><Square :size="13" />停止</button>
      <button v-else class="run" type="button" :disabled="disabled || !code.trim()" @click="run">
        <Play :size="13" />运行 <kbd>{{ formatShortcut('Enter') }}</kbd>
      </button>
      <button type="button" aria-label="收起代码计算" title="收起代码计算" @click="cancel(); emit('close')">
        <ChevronUp :size="16" />
      </button>
    </header>
    <PracticeCode :key="lang" ref="editor" calculator :name="languages[lang].file"
      :locked="!!disabled" :value="code" @change="drafts[lang] = $event" @run="run" />
    <div class="output" aria-live="polite">
      <span v-if="running"><Loader2 class="spin" :size="14" />正在计算…</span>
      <pre v-else-if="result?.error" role="alert">{{ result.error }}</pre>
      <pre v-else-if="result?.output">{{ result.output }}</pre>
      <span v-else-if="result">没有输出，请用 {{ lang === 'python' ? 'print' : lang === 'cpp' ? 'std::cout' : 'console.log' }} 打印结果。</span>
      <span v-else>{{ lang === 'javascript' ? '浏览器内运行' : '本机容器运行' }}，仅插入的内容会写入{{ target || '答案' }}。</span>
    </div>
    <footer>
      <button v-if="!resultOnly" type="button" :disabled="disabled || !code.trim()"
        @click="emit('insert', formatCalculation(code, lang), true)"><CodeXml :size="14" />插入代码块</button>
      <button type="button" class="insert" :disabled="disabled || !result?.output"
        @click="result?.output && emit('insert', result.output, false)">
        <ArrowDownToLine :size="14" />{{ resultOnly ? '填入' + target : '插入结果' }}
      </button>
    </footer>
  </section>
</template>

<style scoped>
.calc { flex: none; min-width: 0; background: var(--panel-solid); border: 1px solid var(--line-strong); border-radius: 10px; margin: 10px; overflow: hidden; container: calc / inline-size; }
header, footer, button, .output span { display: flex; align-items: center; gap: 5px; }
header, footer { padding: 6px 8px; flex-wrap: wrap; background: var(--soft); }
header { border-bottom: 1px solid var(--line); }
footer { justify-content: flex-end; border-top: 1px solid var(--line); }
.spacer { flex: 1; }
button, select { border: 1px solid transparent; font: 500 12px/1.5 var(--sans); min-height: 30px; padding: 4px 8px; color: var(--ink); background: transparent; border-radius: 6px; }
select { width: auto; background: var(--panel-solid); border-color: var(--line); max-width: 100%; }
select.reuse { width: 7.5em; }
.run { color: var(--study-accent-ink, #fff); background: var(--study-accent, var(--blue)); }
.insert { color: var(--ink); background: var(--panel-solid); border-color: var(--line-strong); }
button:hover:enabled { border-color: var(--blue); }
button:disabled { opacity: .45; }
kbd { font: 11px var(--mono); opacity: .8; color: inherit; background: none; border: none; padding: 0; }
.calc :deep(.cm-editor) { height: clamp(116px, 18vh, 185px); }
.output { border-top: 1px solid var(--line); padding: 9px 12px; color: var(--muted); font: 12px/1.65 var(--sans); }
.output pre { max-height: 8em; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; font: 600 14px/1.55 var(--mono); color: var(--ink); }
.output pre[role=alert] { color: var(--alert); font-size: 12px; font-weight: 400; }
@container calc (max-width: 420px) {
  .calc :deep(.cm-editor) { height: clamp(100px, 14vh, 145px); }
  kbd { display: none; }
  button, select { padding: 4px 5px; }
  header, footer { gap: 3px; }
}
@container calc (max-width: 360px) {
  header:has(.reuse) .suggest span { display: none; }
  header { padding-inline: 5px; }
  header select { max-width: 8em; }
}
@container calc (max-width: 299px) {
  select.reuse { order: 1; width: 100%; max-width: none; }
}
</style>
