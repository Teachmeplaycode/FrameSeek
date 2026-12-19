<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { Eraser, List, ListOrdered, PenLine, RotateCcw, Sigma } from 'lucide-vue-next'

const props = withDefaults(defineProps<{
  modelValue: string
  label?: string
  ariaLabel?: string
  placeholder?: string
  rows?: number
  disabled?: boolean
  readonly?: boolean
  lang?: 'zh' | 'en'
  countMode?: 'auto' | 'zh' | 'en' | 'chars' | 'none'
  requirement?: string
  limit?: number
  showTools?: boolean
  showSymbols?: boolean
  showClear?: boolean
  ruled?: boolean
  compact?: boolean
  autoGrow?: boolean
  shortcutHint?: string
  statusText?: string
  hideTitle?: boolean
}>(), {
  modelValue: '',
  label: '',
  placeholder: '在这里输入内容…',
  rows: 6,
  disabled: false,
  readonly: false,
  countMode: 'auto',
  requirement: '',
  limit: 0,
  showTools: false,
  showSymbols: false,
  showClear: true,
  ruled: false,
  compact: false,
  autoGrow: true,
  shortcutHint: '',
  statusText: '',
  hideTitle: false,
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  submit: []
}>()

type QuickSymbol = { name: string; label: string; before: string; after?: string }

const QUICK_SYMBOLS: QuickSymbol[] = [
  { name: '行内公式', label: '$x$', before: '$', after: '$' },
  { name: '正负号', label: '±', before: '±' },
  { name: '小于等于', label: '≤', before: '≤' },
  { name: '大于等于', label: '≥', before: '≥' },
  { name: '不等于', label: '≠', before: '≠' },
  { name: '约等于', label: '≈', before: '≈' },
  { name: '乘号', label: '×', before: '×' },
  { name: '除号', label: '÷', before: '÷' },
  { name: '根号', label: '√', before: '√' },
  { name: '圆周率', label: 'π', before: 'π' },
  { name: '无穷大', label: '∞', before: '∞' },
  { name: '箭头', label: '→', before: '→' },
  { name: '推出', label: '⇒', before: '⇒' },
  { name: '等价', label: '⇔', before: '⇔' },
  { name: '因为', label: '∵', before: '∵' },
  { name: '所以', label: '∴', before: '∴' },
  { name: '度数', label: '°', before: '°' },
  { name: 'alpha', label: 'α', before: 'α' },
  { name: 'beta', label: 'β', before: 'β' },
  { name: 'theta', label: 'θ', before: 'θ' },
  { name: 'Delta', label: 'Δ', before: 'Δ' },
]

const textarea = ref<HTMLTextAreaElement | null>(null)
const symbolsOpen = ref(false)
const clearedBackup = ref('')
const interactive = computed(() => !props.disabled && !props.readonly)

const text = computed(() => props.modelValue ?? '')
const charCount = computed(() => Array.from(text.value).length)
const effectiveCount = computed(() => Array.from(text.value).filter((char) => /[\p{L}\p{N}]/u.test(char)).length)
const wordCount = computed(() => text.value.match(/[\p{Script=Latin}\p{N}]+(?:['’\-][\p{Script=Latin}\p{N}]+)*/gu)?.length ?? 0)

const countText = computed(() => {
  if (props.countMode === 'none') return ''
  const resolved = props.countMode === 'auto' ? (props.lang === 'en' ? 'en' : 'zh') : props.countMode
  if (resolved === 'en') return `英文单词 ${wordCount.value} 词`
  if (resolved === 'chars') return `${charCount.value} 字符`
  return `有效字数 ${effectiveCount.value} 字`
})

const nearLimit = computed(() => Boolean(props.limit && charCount.value > props.limit * 0.85 && charCount.value <= props.limit))
const overLimit = computed(() => Boolean(props.limit && charCount.value > props.limit))
const hasToolbar = computed(() => Boolean(
  (!props.hideTitle && props.label)
  || props.requirement
  || (interactive.value && (props.showTools || props.showSymbols || (props.showClear && (text.value.length > 0 || clearedBackup.value.length > 0))))
))

function syncHeight() {
  const el = textarea.value
  if (!el || !props.autoGrow) return
  el.style.height = 'auto'
  const cap = props.compact ? 260 : 540
  const next = Math.min(cap, Math.max(el.scrollHeight, 0))
  if (next > 0) el.style.height = `${next}px`
}

onMounted(syncHeight)
watch(text, (next) => {
  if (next.length > 0 && clearedBackup.value) clearedBackup.value = ''
  void nextTick(syncHeight)
})

function updateValue(next: string, caretStart?: number, caretEnd?: number) {
  emit('update:modelValue', next)
  if (caretStart === undefined) return
  void nextTick(() => {
    const el = textarea.value
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(caretStart, caretEnd ?? caretStart)
    syncHeight()
  })
}

function onInput(event: Event) {
  updateValue((event.target as HTMLTextAreaElement).value)
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing) return
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !props.disabled) {
    event.preventDefault()
    emit('submit')
  }
}

function insertSnippet(before: string, after = '') {
  if (!interactive.value) return
  const el = textarea.value
  const current = text.value
  const start = el ? el.selectionStart : current.length
  const end = el ? el.selectionEnd : current.length
  const selected = current.slice(start, end)
  const next = current.slice(0, start) + before + selected + after + current.slice(end)
  const cursor = selected ? start + before.length + selected.length + after.length : start + before.length
  updateValue(next, cursor, cursor)
}

function insertListPrefix(kind: 'numbered' | 'bullet') {
  if (!interactive.value) return
  const el = textarea.value
  const current = text.value
  const pos = el ? el.selectionStart : current.length
  const lineStart = current.lastIndexOf('\n', Math.max(0, pos - 1)) + 1
  const currentLine = current.slice(lineStart, pos)

  const nextPrefix = () => {
    if (kind === 'bullet') return '- '
    const prior = current.slice(0, pos).split('\n').reverse().find((line) => /^\s*\d+[.、)]\s*/.test(line))
    const match = prior?.match(/^\s*(\d+)[.、)]\s*/)
    const num = match ? Number(match[1]) + 1 : 1
    return `${num}. `
  }

  const prefix = nextPrefix()
  if (!currentLine.trim()) {
    const next = current.slice(0, lineStart) + prefix + current.slice(pos)
    const cursor = lineStart + prefix.length
    updateValue(next, cursor, cursor)
    return
  }
  const inserted = `\n${prefix}`
  const next = current.slice(0, pos) + inserted + current.slice(pos)
  const cursor = pos + inserted.length
  updateValue(next, cursor, cursor)
}

function clearDraft() {
  if (!interactive.value || !text.value) return
  clearedBackup.value = text.value
  updateValue('', 0, 0)
}

function undoClear() {
  if (!interactive.value || !clearedBackup.value) return
  const restored = clearedBackup.value
  clearedBackup.value = ''
  updateValue(restored, restored.length, restored.length)
}

defineExpose({
  focus: () => textarea.value?.focus(),
  textarea,
})
</script>

<template>
  <div
    class="answer-editor"
    :class="{
      'answer-editor--ruled': ruled,
      'answer-editor--compact': compact,
      'answer-editor--en': lang === 'en',
      'answer-editor--disabled': disabled,
      'answer-editor--readonly': readonly,
      'answer-editor--over': overLimit,
    }"
  >
    <div v-if="hasToolbar || $slots['toolbar-extra']" class="answer-editor__header">
      <div class="answer-editor__heading">
        <span v-if="!hideTitle && label" class="answer-editor__label">
          <PenLine :size="14" aria-hidden="true" />
          {{ label }}
        </span>
        <span v-if="requirement" class="answer-editor__requirement">题干要求：{{ requirement }}</span>
      </div>
      <div v-if="interactive || $slots['toolbar-extra']" class="answer-editor__tools" role="toolbar" aria-label="编辑工具">
        <template v-if="interactive && showTools">
          <button
            type="button"
            class="answer-editor__tool"
            aria-label="有序分点"
            title="插入有序分点（1. 2. 3.）"
            @mousedown.prevent
            @click="insertListPrefix('numbered')"
          >
            <ListOrdered :size="15" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="answer-editor__tool"
            aria-label="无序要点"
            title="插入无序要点（-）"
            @mousedown.prevent
            @click="insertListPrefix('bullet')"
          >
            <List :size="15" aria-hidden="true" />
          </button>
        </template>
        <button
          v-if="interactive && showSymbols"
          type="button"
          class="answer-editor__tool answer-editor__tool--text"
          :aria-expanded="symbolsOpen"
          aria-label="常用符号与公式"
          title="展开常用符号与行内公式"
          @mousedown.prevent
          @click="symbolsOpen = !symbolsOpen"
        >
          <Sigma :size="14" aria-hidden="true" />
          <span>符号</span>
        </button>
        <slot name="toolbar-extra" />
        <button
          v-if="interactive && showClear && clearedBackup && !text"
          type="button"
          class="answer-editor__tool answer-editor__tool--text answer-editor__tool--restore"
          aria-label="撤销清空"
          title="恢复刚才清空的内容"
          @mousedown.prevent
          @click="undoClear"
        >
          <RotateCcw :size="13" aria-hidden="true" />
          <span>撤销清空</span>
        </button>
        <button
          v-else-if="interactive && showClear && text"
          type="button"
          class="answer-editor__tool"
          aria-label="清空内容"
          title="清空当前内容（可撤销）"
          @mousedown.prevent
          @click="clearDraft"
        >
          <Eraser :size="14" aria-hidden="true" />
        </button>
      </div>
    </div>

    <div v-if="interactive && showSymbols && symbolsOpen" class="answer-editor__symbols" role="region" aria-label="常用符号面板">
      <button
        v-for="item in QUICK_SYMBOLS"
        :key="item.name"
        type="button"
        class="answer-editor__symbol-btn"
        :aria-label="'插入' + item.name"
        :title="'插入' + item.name"
        @mousedown.prevent
        @click="insertSnippet(item.before, item.after)"
      >
        {{ item.label }}
      </button>
    </div>

    <textarea
      ref="textarea"
      class="answer-editor__input"
      :value="text"
      :rows="rows"
      :lang="lang"
      :disabled="disabled"
      :readonly="readonly"
      :placeholder="placeholder"
      :aria-label="ariaLabel || label || '答案输入框'"
      spellcheck="false"
      @input="onInput"
      @keydown="onKeydown"
    />

    <div v-if="countText || statusText || shortcutHint || limit" class="answer-editor__footer">
      <div class="answer-editor__stats">
        <span v-if="countText" class="answer-editor__count">{{ countText }}</span>
        <span v-if="limit && (nearLimit || overLimit)" class="answer-editor__limit-num" :class="{ 'is-over': overLimit }">
          {{ charCount }} / {{ limit }}
        </span>
        <span v-if="statusText" class="answer-editor__status" role="status">{{ statusText }}</span>
      </div>
      <span v-if="shortcutHint && !disabled" class="answer-editor__hint">{{ shortcutHint }}</span>
    </div>

    <p v-if="overLimit" class="answer-editor__alert" role="alert">
      当前 {{ charCount }} 字符，超过 {{ limit }} 字符送评上限，请精简后再交卷。草稿会完整保留。
    </p>
  </div>
</template>

<style scoped>
.answer-editor {
  --editor-line-height: 1.82;
  --editor-rule: color-mix(in srgb, var(--line-strong) 42%, transparent);
  display: grid;
  min-width: 0;
  width: 100%;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius, 10px);
  background: var(--panel-solid, #fff);
  color: var(--ink);
  overflow: hidden;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.answer-editor:focus-within {
  border-color: var(--study-control-edge, var(--blue, var(--ink)));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--study-control-edge, var(--blue, currentColor)) 14%, transparent);
}

.answer-editor--over {
  border-color: var(--alert, #e5482a);
}

.answer-editor--disabled {
  opacity: 0.72;
}

.answer-editor__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
  padding: 6px 10px 6px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--soft, rgba(24, 24, 27, 0.025));
}

.answer-editor--compact .answer-editor__header {
  padding: 5px 8px 5px 12px;
}

.answer-editor__heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
  min-width: 0;
}

.answer-editor__label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 600;
}

.answer-editor__requirement {
  color: var(--ink-soft);
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--blue-wash, rgba(24, 24, 27, 0.06));
}

.answer-editor__tools {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px;
  margin-left: auto;
}

.answer-editor__tool {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 28px;
  height: 28px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  font: 500 12px/1 inherit;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.answer-editor__tool:hover:not(:disabled),
.answer-editor__tool:focus-visible {
  background: var(--study-hover, var(--blue-wash));
  color: var(--ink);
  outline: none;
}

.answer-editor__tool[aria-expanded='true'] {
  background: var(--study-accent, var(--ink));
  color: var(--study-accent-ink, var(--paper));
}

.answer-editor__tool--text {
  padding: 0 8px;
}

.answer-editor__tool--restore {
  border-color: var(--line-strong);
  color: var(--ink);
}

.answer-editor__symbols {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line);
  background: var(--panel-solid, #fff);
}

.answer-editor__symbol-btn {
  min-width: 32px;
  height: 28px;
  padding: 0 7px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--soft, transparent);
  color: var(--ink);
  font: 500 13.5px/1 Georgia, var(--sans, sans-serif);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.answer-editor__symbol-btn:hover,
.answer-editor__symbol-btn:focus-visible {
  background: var(--study-accent, var(--ink));
  border-color: var(--study-accent, var(--ink));
  color: var(--study-accent-ink, var(--paper));
  outline: none;
}

.answer-editor__input {
  box-sizing: border-box;
  display: block;
  width: 100%;
  min-height: 156px;
  padding: 14px 16px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--ink);
  caret-color: var(--study-control-edge, var(--blue, currentColor));
  font-family: var(--sans, inherit);
  font-size: clamp(15px, 1.55vw, 16px);
  line-height: var(--editor-line-height);
  overflow-wrap: anywhere;
  resize: vertical;
  outline: none;
  box-shadow: none;
}

.answer-editor__input:focus {
  border: 0;
  outline: none;
  box-shadow: none;
}

.answer-editor__input::placeholder {
  color: var(--faint, var(--muted));
}

.answer-editor--compact .answer-editor__input {
  min-height: 82px;
  padding: 10px 14px;
  font-size: 14.5px;
  line-height: 1.7;
}

.answer-editor--ruled {
  --editor-line-height: 2rem;
}

.answer-editor--ruled.answer-editor--en {
  --editor-line-height: 1.85rem;
}

.answer-editor--ruled .answer-editor__input {
  min-height: clamp(230px, 40vh, 480px);
  padding: clamp(14px, 2.2vw, 20px) clamp(16px, 2.4vw, 22px);
  font-size: clamp(15px, 1.65vw, 16.5px);
  background-image: repeating-linear-gradient(
    to bottom,
    transparent 0,
    transparent calc(var(--editor-line-height) - 1px),
    var(--editor-rule) calc(var(--editor-line-height) - 1px),
    var(--editor-rule) var(--editor-line-height)
  );
  background-clip: content-box;
  background-origin: content-box;
  background-attachment: local;
}

.answer-editor--readonly .answer-editor__input {
  background: var(--soft, rgba(24, 24, 27, 0.02));
}

.answer-editor--disabled .answer-editor__input {
  cursor: not-allowed;
  resize: none;
}

.answer-editor__footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
  padding: 6px 14px;
  border-top: 1px solid var(--line);
  background: var(--soft, rgba(24, 24, 27, 0.02));
  color: var(--muted);
  font-size: 12px;
  line-height: 1.4;
}

.answer-editor--compact .answer-editor__footer {
  padding: 5px 12px;
}

.answer-editor__stats {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-variant-numeric: tabular-nums;
}

.answer-editor__limit-num.is-over {
  color: var(--alert, #e5482a);
  font-weight: 600;
}

.answer-editor__status {
  color: var(--ink-soft);
}

.answer-editor__hint {
  color: var(--faint, var(--muted));
  font-variant-numeric: tabular-nums;
}

.answer-editor__alert {
  margin: 0;
  padding: 8px 14px;
  border-top: 1px solid color-mix(in srgb, var(--alert, #e5482a) 28%, transparent);
  background: color-mix(in srgb, var(--alert, #e5482a) 10%, transparent);
  color: var(--alert, #e5482a);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.45;
}

@media (max-width: 640px) {
  .answer-editor__hint {
    display: none;
  }
  .answer-editor__tool {
    min-width: 34px;
    height: 34px;
  }
  .answer-editor__symbol-btn {
    min-width: 36px;
    height: 34px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .answer-editor,
  .answer-editor__tool,
  .answer-editor__symbol-btn {
    transition: none;
  }
}
</style>
