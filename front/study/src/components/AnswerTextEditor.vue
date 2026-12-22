<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { countableAnswer, photoParts } from '../services/editor/answerBlocks'
import { fencedBlocks } from '../services/parser/markdownFences'
import AnswerDocument from './AnswerDocument.vue'
import {
  applyEditorCommand,
  EditorHistory,
  insertTextSnippet,
  type EditorFormatCommand,
  type SelectionRange,
} from '../services/editor/answerEditorCommands'
import { MATH_SYMBOL_GROUPS, type MathSymbolItem } from '../services/questions/mathSymbols'
import AnswerEditorToolbar from './AnswerEditorToolbar.vue'
import MathSymbolPalette from './MathSymbolPalette.vue'
import MathText from './MathText.vue'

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
  showCalculator?: boolean
  image?: string
  hardLimit?: number
  showSymbols?: boolean
  showHistory?: boolean
  showPreview?: boolean
  showExpand?: boolean
  showCopy?: boolean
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
  showHistory: true,
  showPreview: false,
  showExpand: false,
  showCopy: true,
  showClear: true,
  ruled: false,
  compact: false,
  autoGrow: true,
  shortcutHint: '',
  statusText: '',
  hideTitle: false,
})

const emit = defineEmits<{
  'update:modelValue': [value: string, image?: string]
  busy: [value: boolean]
  keydown: [event: KeyboardEvent]
  submit: []
}>()

const textarea = ref<HTMLTextAreaElement | null>(null)
const symbolsOpen = ref(false)
const doc = ref<InstanceType<typeof AnswerDocument>>()
const previewMode = ref(false)
const expanded = ref(false)
const copied = ref(false)
const clearedBackup = ref('')
let copyResetTimer: ReturnType<typeof setTimeout> | undefined

const text = computed(() => props.modelValue ?? '')
const interactive = computed(() => !props.disabled && !props.readonly)

const history = new EditorHistory({
  text: props.modelValue ?? '',
  start: (props.modelValue ?? '').length,
  end: (props.modelValue ?? '').length,
})
const historyTick = ref(0)
let lastEmitted = props.modelValue ?? ''

const canUndo = computed(() => {
  void historyTick.value
  return history.canUndo()
})
const canRedo = computed(() => {
  void historyTick.value
  return history.canRedo()
})

const charCount = computed(() => Array.from(text.value).length)
const countable = computed(() => props.showCalculator ? countableAnswer(text.value, !!props.image) : text.value)
const effectiveCount = computed(() => Array.from(countable.value).filter((char) => /[\p{L}\p{N}]/u.test(char)).length)
const wordCount = computed(() => countable.value.match(/[\p{Script=Latin}\p{N}]+(?:['’\-][\p{Script=Latin}\p{N}]+)*/gu)?.length ?? 0)

const countText = computed(() => {
  if (props.countMode === 'none') return ''
  const resolved = props.countMode === 'auto' ? (props.lang === 'en' ? 'en' : 'zh') : props.countMode
  if (resolved === 'en') return `英文单词 ${wordCount.value} 词`
  if (resolved === 'chars') return `${charCount.value} 字符`
  return `有效字数 ${effectiveCount.value} 字`
})

const nearLimit = computed(() => Boolean(props.limit && charCount.value > props.limit * 0.85 && charCount.value <= props.limit))
const overLimit = computed(() => Boolean(props.limit && charCount.value > props.limit))

type InlineSegment = { kind: 'text' | 'bold' | 'italic' | 'code'; value: string }
type PreviewBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'rule' }
  | { kind: 'photo' }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'rich'; text: string }
  | { kind: 'paragraph'; text: string }

function parseInlineSegments(line: string): InlineSegment[] {
  const out: InlineSegment[] = []
  // Match explicit TeX and code spans before emphasis so formulas like $a*b*c$ stay intact.
  const pattern = /(\$\$[^$\n]+?\$\$|\$(?!\s)[^$\n]*[^\s$]\$|\$[^\s$]\$|\\\([^)\n]+?\\\)|\\\[[^\]\n]+?\\\]|`[^`\n]+?`|\*\*[^*\n]+?\*\*|\*[^*\n]+?\*)/g
  let cursor = 0
  for (const match of line.matchAll(pattern)) {
    const idx = match.index ?? 0
    if (idx > cursor) out.push({ kind: 'text', value: line.slice(cursor, idx) })
    const raw = match[0]
    if (raw.startsWith('$') || raw.startsWith('\\(') || raw.startsWith('\\[')) {
      out.push({ kind: 'text', value: raw })
    } else if (raw.startsWith('**') && raw.endsWith('**') && raw.length > 4) {
      out.push({ kind: 'bold', value: raw.slice(2, -2) })
    } else if (raw.startsWith('*') && raw.endsWith('*') && raw.length > 2) {
      out.push({ kind: 'italic', value: raw.slice(1, -1) })
    } else if (raw.startsWith('`') && raw.endsWith('`') && raw.length > 2) {
      out.push({ kind: 'code', value: raw.slice(1, -1) })
    } else {
      out.push({ kind: 'text', value: raw })
    }
    cursor = idx + raw.length
  }
  if (cursor < line.length) out.push({ kind: 'text', value: line.slice(cursor) })
  return out.length ? out : [{ kind: 'text', value: line }]
}

const previewBlocks = computed<PreviewBlock[]>(() => {
  if (!previewMode.value) return []
  if (!props.image) return previewText(text.value)
  const [before, after] = photoParts(text.value)
  return [...previewText(before), { kind: 'photo' }, ...previewText(after)]
})

function previewText(value: string): PreviewBlock[] {
  const normalized = value.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const fences = new Map(fencedBlocks(normalized).map(block => [
    normalized.slice(0, block.start).split('\n').length - 1, normalized.slice(block.start, block.end),
  ]))
  const blocks: PreviewBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()
    if (!trimmed) {
      i += 1
      continue
    }
    const fence = fences.get(i)
    if (fence) {
      blocks.push({ kind: 'rich', text: fence })
      i += fence.split('\n').length
      continue
    }
    if (trimmed === '$$') {
      const buf = [line]
      i += 1
      while (i < lines.length) {
        buf.push(lines[i] ?? '')
        if ((lines[i] ?? '').trim() === '$$') {
          i += 1
          break
        }
        i += 1
      }
      blocks.push({ kind: 'rich', text: buf.join('\n') })
      continue
    }
    if (/^\|.*\|$/.test(trimmed) && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test((lines[i + 1] ?? '').trim())) {
      const buf = [line]
      i += 1
      while (i < lines.length && /^\|.*\|$/.test((lines[i] ?? '').trim())) {
        buf.push(lines[i] ?? '')
        i += 1
      }
      blocks.push({ kind: 'rich', text: buf.join('\n') })
      continue
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ kind: 'rule' })
      i += 1
      continue
    }
    const heading = trimmed.match(/^#{1,4}\s+(.+)$/)
    if (heading) {
      blocks.push({ kind: 'heading', text: heading[1] ?? '' })
      i += 1
      continue
    }
    if (/^>\s?/.test(trimmed)) {
      const buf: string[] = []
      while (i < lines.length && /^>\s?/.test((lines[i] ?? '').trim())) {
        buf.push((lines[i] ?? '').trim().replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push({ kind: 'quote', text: buf.join('\n') })
      continue
    }
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^[-*+]\s+/, ''))
        i += 1
      }
      blocks.push({ kind: 'ul', items })
      continue
    }
    if (/^\d+[.、)]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\d+[.、)]\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^\d+[.、)]\s+/, ''))
        i += 1
      }
      blocks.push({ kind: 'ol', items })
      continue
    }
    const para: string[] = [line]
    i += 1
    while (i < lines.length) {
      const nextLine = (lines[i] ?? '').trim()
      if (!nextLine || fences.has(i) || /^#{1,4}\s+|^>\s?|^[-*+]\s+|^\d+[.、)]\s+|^(-{3,}|\*{3,}|_{3,})$|^\$\$$/.test(nextLine)) break
      para.push(lines[i] ?? '')
      i += 1
    }
    blocks.push({ kind: 'paragraph', text: para.join('\n') })
  }
  return blocks
}

function currentSelection(): SelectionRange {
  const el = textarea.value
  const current = text.value
  const start = el ? el.selectionStart : current.length
  const end = el ? el.selectionEnd : current.length
  return { text: current, start, end }
}

function syncHeight() {
  const el = textarea.value
  if (!el || !props.autoGrow || expanded.value || previewMode.value) return
  el.style.height = 'auto'
  const cap = props.compact ? 260 : 540
  const next = Math.min(cap, Math.max(el.scrollHeight, 0))
  if (next > 0) el.style.height = `${next}px`
}

function applyRange(next: SelectionRange, opts: { record?: boolean; force?: boolean; focus?: boolean } = {}) {
  if (opts.record !== false) {
    history.record(next, { force: opts.force })
    historyTick.value += 1
  }
  lastEmitted = next.text
  emit('update:modelValue', next.text)
  void nextTick(() => {
    const el = textarea.value
    if (!el) return
    if (opts.focus !== false && !previewMode.value) {
      el.focus({ preventScroll: true })
      el.setSelectionRange(next.start, next.end)
    }
    syncHeight()
  })
}

onMounted(syncHeight)
onBeforeUnmount(() => {
  clearTimeout(copyResetTimer)
})

watch(text, (next) => {
  if (props.showCalculator) return
  if (next.length > 0 && clearedBackup.value) clearedBackup.value = ''
  if (next !== lastEmitted) {
    lastEmitted = next
    history.record({ text: next, start: next.length, end: next.length }, { force: true })
    historyTick.value += 1
  }
  void nextTick(syncHeight)
})

watch([expanded, previewMode], ([isExpanded, isPreview]) => {
  if (isPreview) symbolsOpen.value = false
  if (!isExpanded && !isPreview) void nextTick(syncHeight)
})

function onInput(event: Event) {
  const el = event.target as HTMLTextAreaElement
  const next: SelectionRange = { text: el.value, start: el.selectionStart, end: el.selectionEnd }
  history.record(next)
  historyTick.value += 1
  lastEmitted = next.text
  emit('update:modelValue', next.text)
  void nextTick(syncHeight)
}

function runCommand(command: EditorFormatCommand) {
  if (!interactive.value || previewMode.value) return
  if (doc.value) {
    if (command === 'codeBlock') doc.value.insertCode()
    else doc.value.format(range => applyEditorCommand(range, command))
    return
  }
  const next = applyEditorCommand(currentSelection(), command)
  applyRange(next, { force: true })
}

function changeDocument(text: string, image: string) {
  if (props.image === undefined) emit('update:modelValue', text)
  else emit('update:modelValue', text, image)
}

function insertSymbol(item: MathSymbolItem) {
  if (!interactive.value || previewMode.value) return
  if (doc.value) return doc.value.format(range => insertTextSnippet(range, item.textBefore, item.textAfter))
  const next = insertTextSnippet(currentSelection(), item.textBefore, item.textAfter)
  applyRange(next, { force: true })
}

function performUndo() {
  if (!interactive.value) return
  if (doc.value) return doc.value.moveHistory(false)
  const previous = history.undo()
  if (!previous) return
  historyTick.value += 1
  applyRange(previous, { record: false })
}

function performRedo() {
  if (!interactive.value) return
  if (doc.value) return doc.value.moveHistory(true)
  const next = history.redo()
  if (!next) return
  historyTick.value += 1
  applyRange(next, { record: false })
}

function clearDraft() {
  if (doc.value) return doc.value.clear()
  if (!interactive.value || !text.value) return
  clearedBackup.value = text.value
  applyRange({ text: '', start: 0, end: 0 }, { force: true })
}

function undoClear() {
  if (doc.value) return doc.value.restore()
  if (!interactive.value || !clearedBackup.value) return
  const restored = clearedBackup.value
  clearedBackup.value = ''
  applyRange({ text: restored, start: restored.length, end: restored.length }, { force: true })
}

async function copyContent() {
  if (!text.value) return
  let ok = false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text.value)
      ok = true
    }
  } catch {
    ok = false
  }
  if (!ok) {
    // The document editor has no backing textarea. Copy its serialized value,
    // including code fences, without replacing the selection in the answer.
    const previous = document.activeElement
    const selection = window.getSelection()
    const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : undefined
    const el = textarea.value ?? document.createElement('textarea')
    const temporary = !textarea.value
    const { selectionStart, selectionEnd, selectionDirection } = el
    try {
      if (temporary) {
        el.value = text.value
        el.readOnly = true
        el.style.cssText = 'position:fixed;left:-9999px;top:0'
        document.body.append(el)
      }
      el.select()
      ok = document.execCommand?.('copy') ?? false
    } catch {
      ok = false
    } finally {
      if (temporary) el.remove()
      else el.setSelectionRange(selectionStart, selectionEnd, selectionDirection)
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
      if (temporary && selection && range) {
        selection.removeAllRanges()
        selection.addRange(range)
      }
    }
  }
  if (ok) {
    copied.value = true
    clearTimeout(copyResetTimer)
    copyResetTimer = setTimeout(() => { copied.value = false }, 1600)
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing) return
  emit('keydown', event)
  if (event.defaultPrevented) return
  const mod = event.ctrlKey || event.metaKey
  if (event.key === 'Enter' && mod && !props.disabled) {
    event.preventDefault()
    emit('submit')
    return
  }
  if (event.key === 'Escape' && expanded.value) {
    event.preventDefault()
    event.stopPropagation()
    expanded.value = false
    return
  }
  if (!interactive.value || previewMode.value || !mod || event.altKey) return
  const key = event.key.toLowerCase()
  if (doc.value && (key === 'z' || key === 'y')) return
  if (key === 'z' && !event.shiftKey) {
    if (history.canUndo()) {
      event.preventDefault()
      performUndo()
    }
    return
  }
  if ((key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)) {
    if (history.canRedo()) {
      event.preventDefault()
      performRedo()
    }
    return
  }
  if (props.showTools && key === 'b' && !event.shiftKey) {
    event.preventDefault()
    runCommand('bold')
    return
  }
  if (props.showTools && key === 'i' && !event.shiftKey) {
    event.preventDefault()
    runCommand('italic')
  }
}

function onExpandedKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && expanded.value && !event.isComposing) {
    event.preventDefault()
    event.stopPropagation()
    expanded.value = false
  }
}

defineExpose({
  focus: () => doc.value ? doc.value.focus() : textarea.value?.focus(),
  textarea,
})
</script>

<template>
  <div v-if="expanded" class="answer-editor__backdrop" aria-hidden="true" @click="expanded = false" />
  <div
    class="answer-editor"
    :class="{
      'answer-editor--ruled': ruled && !previewMode,
      'answer-editor--compact': compact,
      'answer-editor--en': lang === 'en',
      'answer-editor--disabled': disabled,
      'answer-editor--readonly': readonly,
      'answer-editor--over': overLimit,
      'answer-editor--expanded': expanded,
    }"
    @keydown="onExpandedKeydown"
  >
    <AnswerEditorToolbar
      :title="label"
      :requirement="requirement"
      :hide-title="hideTitle"
      :disabled="disabled || doc?.uploading"
      :readonly="readonly"
      :compact="compact"
      :has-content="text.length > 0 || !!image"
      :can-undo="doc ? doc.canUndo : canUndo"
      :can-redo="doc ? doc.canRedo : canRedo"
      :can-restore-clear="doc ? doc.canRestore : clearedBackup.length > 0"
      :show-history="showHistory"
      :show-format="showTools"
      :show-calculator="showCalculator"
      :show-image="image !== undefined"
      :has-image="!!image"
      @insert-code="doc?.insertCode()"
      @insert-image="doc?.choosePhoto()"
      :show-symbols="showSymbols"
      :symbols-open="symbolsOpen"
      :show-preview="showPreview"
      :preview-mode="previewMode"
      :show-expand="showExpand"
      :expanded="expanded"
      :show-copy="showCopy"
      :show-clear="showClear"
      :copied="copied"
      @command="runCommand"
      @undo="performUndo"
      @redo="performRedo"
      @toggle-symbols="symbolsOpen = !symbolsOpen"
      @toggle-preview="previewMode = !previewMode"
      @toggle-expand="expanded = !expanded"
      @copy="copyContent"
      @clear="clearDraft"
      @restore-clear="undoClear"
    >
      <template v-if="$slots['toolbar-extra']" #extra>
        <slot name="toolbar-extra" />
      </template>
    </AnswerEditorToolbar>

    <MathSymbolPalette
      v-if="interactive && showSymbols && symbolsOpen && !previewMode"
      :groups="MATH_SYMBOL_GROUPS"
      :disabled="disabled"
      @select="insertSymbol"
      @close="symbolsOpen = false"
    />

    <div v-if="showCalculator" v-show="!previewMode" class="answer-editor__document"
      :style="{ '--answer-body-height': Math.max(100, rows * 28 + 28) + 'px' }">
      <AnswerDocument ref="doc" :text="text" :image="image" :label="ariaLabel || label || '答案输入框'"
        :placeholder="placeholder" :hard-limit="hardLimit" :disabled="!interactive || previewMode"
        @change="changeDocument" @busy="emit('busy', $event)" @keydown="onKeydown" @submit="emit('submit')" />
    </div>
    <textarea
      v-else
      v-show="!previewMode"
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

    <div v-if="previewMode" class="answer-editor__preview" role="region" aria-label="作答预览">
      <p v-if="!previewBlocks.length" class="answer-editor__preview-empty">暂无可预览内容，切回编辑开始作答。</p>
      <template v-else>
        <template v-for="(block, bIdx) in previewBlocks" :key="bIdx">
          <h4 v-if="block.kind === 'heading'" class="ae-prev__heading">
            <template v-for="(seg, sIdx) in parseInlineSegments(block.text)" :key="sIdx">
              <strong v-if="seg.kind === 'bold'"><MathText :text="seg.value" :infer="false" /></strong>
              <em v-else-if="seg.kind === 'italic'"><MathText :text="seg.value" :infer="false" /></em>
              <code v-else-if="seg.kind === 'code'">{{ seg.value }}</code>
              <MathText v-else :text="seg.value" :infer="false" />
            </template>
          </h4>
          <blockquote v-else-if="block.kind === 'quote'" class="ae-prev__quote">
            <MathText :text="block.text" :infer="false" />
          </blockquote>
          <hr v-else-if="block.kind === 'rule'" class="ae-prev__rule">
          <img v-else-if="block.kind === 'photo'" class="ae-prev__image" :src="image" alt="已插入的作答图片" />
          <ul v-else-if="block.kind === 'ul'" class="ae-prev__list">
            <li v-for="(item, iIdx) in block.items" :key="iIdx">
              <template v-for="(seg, sIdx) in parseInlineSegments(item)" :key="sIdx">
                <strong v-if="seg.kind === 'bold'"><MathText :text="seg.value" :infer="false" /></strong>
                <em v-else-if="seg.kind === 'italic'"><MathText :text="seg.value" :infer="false" /></em>
                <code v-else-if="seg.kind === 'code'">{{ seg.value }}</code>
                <MathText v-else :text="seg.value" :infer="false" />
              </template>
            </li>
          </ul>
          <ol v-else-if="block.kind === 'ol'" class="ae-prev__list">
            <li v-for="(item, iIdx) in block.items" :key="iIdx">
              <template v-for="(seg, sIdx) in parseInlineSegments(item)" :key="sIdx">
                <strong v-if="seg.kind === 'bold'"><MathText :text="seg.value" :infer="false" /></strong>
                <em v-else-if="seg.kind === 'italic'"><MathText :text="seg.value" :infer="false" /></em>
                <code v-else-if="seg.kind === 'code'">{{ seg.value }}</code>
                <MathText v-else :text="seg.value" :infer="false" />
              </template>
            </li>
          </ol>
          <div v-else-if="block.kind === 'rich'" class="ae-prev__rich">
            <MathText :text="block.text" :infer="false" />
          </div>
          <p v-else class="ae-prev__para">
            <template v-for="(seg, sIdx) in parseInlineSegments(block.text)" :key="sIdx">
              <strong v-if="seg.kind === 'bold'"><MathText :text="seg.value" :infer="false" /></strong>
              <em v-else-if="seg.kind === 'italic'"><MathText :text="seg.value" :infer="false" /></em>
              <code v-else-if="seg.kind === 'code'">{{ seg.value }}</code>
              <MathText v-else :text="seg.value" :infer="false" />
            </template>
          </p>
        </template>
      </template>
    </div>

    <div v-if="countText || statusText || shortcutHint || limit" class="answer-editor__footer">
      <div class="answer-editor__stats">
        <span v-if="countText" class="answer-editor__count">{{ countText }}</span>
        <span v-if="limit && (nearLimit || overLimit)" class="answer-editor__limit-num" :class="{ 'is-over': overLimit }">
          {{ charCount }} / {{ limit }}
        </span>
        <span v-if="statusText" class="answer-editor__status" role="status">{{ statusText }}</span>
      </div>
      <span class="answer-editor__hint answer-editor__hint--code">Esc 返回正文</span>
      <span v-if="expanded" class="answer-editor__hint">Esc 退出放大</span>
      <span v-else-if="shortcutHint && !disabled" class="answer-editor__hint">{{ shortcutHint }}</span>
    </div>

    <p v-if="overLimit" class="answer-editor__alert" role="alert">
      当前 {{ charCount }} 字符，超过 {{ limit }} 字符送评上限，请精简后再交卷。草稿会完整保留。
    </p>
  </div>
</template>

<style scoped>
.answer-editor__backdrop {
  animation: fade 220ms var(--study-ease);
  position: fixed;
  inset: 0;
  z-index: 59;
  background: rgb(0 0 0 / 38%);
  backdrop-filter: blur(2px);
}

.answer-editor {
  --editor-line-height: 1.82;
  --editor-rule: color-mix(in srgb, var(--line-strong) 42%, transparent);
  display: flex;
  flex-direction: column;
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

.answer-editor--expanded {
  overflow-y: auto;
  animation: study-expand 220ms var(--study-ease);
  position: fixed;
  inset: clamp(10px, 2.2vw, 28px);
  z-index: 60;
  width: auto;
  max-width: 1040px;
  margin-inline: auto;
  box-shadow: var(--shadow-lg, 0 24px 60px rgb(0 0 0 / 24%));
}

.answer-editor--over {
  border-color: var(--alert, #e5482a);
}

.answer-editor--disabled {
  opacity: 0.72;
}

.answer-editor:not(.answer-editor--compact) > .answer-editor__input,
.answer-editor__preview {
  animation: fade 160ms var(--study-ease);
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

.answer-editor--expanded .answer-editor__input,
.answer-editor--expanded .answer-editor__preview {
  flex: 1 1 auto;
  height: auto !important;
  min-height: 0;
  resize: none;
  overflow: auto;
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

.answer-editor__preview {
  box-sizing: border-box;
  min-height: 156px;
  padding: 14px 18px;
  color: var(--ink);
  font-size: clamp(15px, 1.55vw, 16px);
  line-height: 1.82;
  overflow-wrap: anywhere;
  display: grid;
  align-content: start;
  gap: 10px;
}

.answer-editor__document { display: flex; flex-direction: column; min-width: 0; max-height: max(330px, 62dvh); }
.answer-editor--expanded .answer-editor__document { flex: 1; min-height: 0; max-height: none; }
.answer-editor--expanded .answer-editor__document :deep(.ProseMirror) { min-height: 100%; }
.ae-prev__image { max-width: 100%; max-height: 340px; margin: auto; border-radius: 8px; }
.answer-editor__preview-empty {
  margin: 0;
  color: var(--faint, var(--muted));
  font-size: 14px;
}

.ae-prev__heading {
  margin: 2px 0 0;
  font-size: 1.05em;
  font-weight: 700;
  color: var(--ink);
}

.ae-prev__para {
  margin: 0;
  white-space: pre-wrap;
}

.ae-prev__quote {
  margin: 0;
  padding: 4px 12px;
  border-left: 3px solid var(--line-strong);
  color: var(--ink-soft);
  white-space: pre-wrap;
}

.ae-prev__list {
  margin: 0;
  padding-left: 1.35em;
  display: grid;
  gap: 4px;
}

.ae-prev__rule {
  margin: 4px 0;
  border: 0;
  border-top: 1px solid var(--line-strong);
}

.answer-editor__preview code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--soft, rgba(24, 24, 27, 0.06));
  font-family: var(--mono, monospace);
  font-size: 0.9em;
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

.answer-editor__hint--code,
.answer-editor:has(.calc--inline:focus-within) .answer-editor__hint:not(.answer-editor__hint--code) { display: none; }
@media (min-width: 641px) {
  .answer-editor:has(.calc--inline:focus-within) .answer-editor__hint--code { display: inline; }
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
}

@media (prefers-reduced-motion: reduce) {
  .answer-editor {
    transition: none;
  }
}
</style>
