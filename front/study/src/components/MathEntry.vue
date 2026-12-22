<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { MathfieldElement } from 'mathlive'
import 'mathlive/fonts.css'
import { Slice, type Node as DocNode } from 'prosemirror-model'
import { EditorState, Plugin, TextSelection } from 'prosemirror-state'
import { EditorView, type NodeView } from 'prosemirror-view'
import 'prosemirror-view/style/prosemirror.css'
import { baseKeymap } from 'prosemirror-commands'
import { closeHistory, history, redo, redoDepth, undo, undoDepth } from 'prosemirror-history'
import { keymap } from 'prosemirror-keymap'
import { answerSchema, readAnswer, typesetEnteredMath, writeAnswer } from '../services/questions/mathDocument'
import { MATH_QUICK_TEMPLATES, MATH_SYMBOL_GROUPS, type MathSymbolItem } from '../services/questions/mathSymbols'
import AnswerEditorToolbar from './AnswerEditorToolbar.vue'
import MathSymbolPalette from './MathSymbolPalette.vue'
const CodeCalculator = defineAsyncComponent(() => import('./CodeCalculator.vue'))

const props = defineProps<{
  modelValue: string
  label: string
  maxlength: number
  disabled?: boolean
  shortcutHint?: string
}>()
const emit = defineEmits<{
  'update:modelValue': [value: string]
  submit: []
}>()

const paletteOpen = ref(false)
const calculatorOpen = ref<boolean>()
const expanded = ref(false)
const copied = ref(false)
const clearedBackup = ref('')
const surface = ref<HTMLElement>()
const issue = ref('')
const editingMath = ref(false)
const canUndo = ref(false)
const canRedo = ref(false)
let editor: EditorView | undefined
let active: MathfieldElement | null = null
let lastActiveMath: MathfieldElement | null = null
let copyResetTimer: ReturnType<typeof setTimeout> | undefined
const leftAt = new WeakMap<MathfieldElement, number>()

// Keep the fonts and the touchscreen keyboard usable inside the embedded study page.
MathfieldElement.fontsDirectory = null
MathfieldElement.soundsDirectory = null

const charCount = computed(() => Array.from(props.modelValue ?? '').length)
const hasContent = computed(() => (props.modelValue ?? '').length > 0)

function syncHistoryFlags() {
  if (!editor) {
    canUndo.value = false
    canRedo.value = false
    return
  }
  canUndo.value = undoDepth(editor.state) > 0
  canRedo.value = redoDepth(editor.state) > 0
}

function attributes() {
  return {
    role: 'textbox',
    'aria-label': props.label,
    'aria-multiline': 'true',
    'aria-readonly': String(!!props.disabled),
    'data-placeholder': '在这里写下你的推导…',
    spellcheck: 'false',
  }
}

function inlineMath(node: DocNode, view: EditorView, getPos: () => number | undefined): NodeView {
  const dom = document.createElement('span')
  dom.className = 'answer-formula'
  dom.contentEditable = 'false'
  const field = new MathfieldElement()
  field.setAttribute('aria-label', '行内公式')
  field.setAttribute('math-virtual-keyboard-policy', 'sandboxed')
  field.readOnly = !!props.disabled
  field.value = node.attrs.latex
  dom.append(field)
  dom.addEventListener('pointerdown', () => leftAt.delete(field), true)

  function leave(before = false) {
    syncValue()
    const pos = getPos()
    if (pos === undefined) return
    leftAt.set(field, performance.now())
    active = null
    lastActiveMath = null
    editingMath.value = false
    field.blur()
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos + (before ? 0 : 1))))
    view.focus()
  }
  field.addEventListener('focus', () => {
    const exited = leftAt.get(field)
    if (exited && performance.now() - exited < 120) {
      field.blur()
      view.focus()
      return
    }
    leftAt.delete(field)
    active = field
    lastActiveMath = field
    editingMath.value = true
  })
  field.addEventListener('blur', (event) => {
    syncValue()
    if (active === field) {
      active = null
      editingMath.value = false
      // Preserve lastActiveMath when focus moves into the symbol palette's search box.
      const nextTarget = (event as FocusEvent).relatedTarget as Element | null
      if (!nextTarget?.closest?.('.math-palette')) {
        lastActiveMath = null
      }
    }
  })
  // Some MathLive input notifications run between removing a selected slot and
  // inserting its replacement. Read the final value after the keyboard transaction.
  function syncValue() {
    if (view.isDestroyed || !dom.isConnected) return
    const pos = getPos()
    if (pos === undefined || props.disabled) return
    const previous = view.state.doc.nodeAt(pos)?.attrs.latex
    if (field.value === previous) return
    view.dispatch(view.state.tr.setNodeAttribute(pos, 'latex', field.value))
    if (view.state.doc.nodeAt(pos)?.attrs.latex !== field.value) {
      field.setValue(previous, { silenceNotifications: true })
    }
  }
  field.addEventListener('input', () => queueMicrotask(syncValue))
  field.addEventListener('selection-change', () => queueMicrotask(syncValue))
  field.addEventListener('change', syncValue)
  field.addEventListener('move-out', (event) => {
    event.preventDefault()
    leave(['backward', 'upward'].includes(event.detail.direction))
  })
  field.addEventListener('keydown', (event) => {
    if (event.isComposing) return
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      event.stopImmediatePropagation()
      syncValue()
      if (!props.disabled) emit('submit')
      return
    }
    if (event.key === 'Escape' || event.key === 'Enter') {
      event.preventDefault()
      event.stopImmediatePropagation()
      leave()
    }
  }, true)
  return {
    dom,
    stopEvent: () => true,
    ignoreMutation: () => true,
    update(next) {
      if (next.type !== node.type) return false
      if (next.attrs.latex !== field.value) field.setValue(next.attrs.latex, { silenceNotifications: true })
      return true
    },
    destroy() {
      if (active === field) {
        active = null
        editingMath.value = false
      }
      if (lastActiveMath === field) lastActiveMath = null
    },
  }
}

function focusField(field: MathfieldElement) {
  leftAt.delete(field)
  HTMLElement.prototype.focus.call(field, { preventScroll: true })
  field.focus()
}

function fieldAt(view: EditorView, pos: number) {
  const dom = view.nodeDOM(pos)
  return dom instanceof HTMLElement ? dom.querySelector<MathfieldElement>('math-field') : null
}

function enterAdjacent(view: EditorView, event: KeyboardEvent) {
  if (props.disabled || event.isComposing || event.shiftKey || event.metaKey || event.altKey || event.ctrlKey ||
      !view.state.selection.empty || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return false
  const { $from } = view.state.selection
  const before = event.key === 'ArrowLeft'
  if ((before ? $from.nodeBefore : $from.nodeAfter)?.type !== answerSchema.nodes.math) return false
  const field = fieldAt(view, $from.pos - (before ? 1 : 0))
  if (!field) return false
  event.preventDefault()
  focusField(field)
  field.position = before ? field.lastOffset : 0
  return true
}

function insert(input: string) {
  if (!editor || props.disabled) return
  const targetField = active ?? (lastActiveMath?.isConnected ? lastActiveMath : null)
  if (targetField) {
    focusField(targetField)
    targetField.insert(input, { format: 'latex', selectionMode: 'placeholder' })
    return
  }
  const { state } = editor
  const { from, to } = state.selection
  const selected = writeAnswer(state.selection.content().content)
  // Read the selected prose literally when wrapping it, even if it contains TeX syntax.
  const argument = !selected ? '\\placeholder{}' : /^[\p{L}\p{N} .,+−=/-]+$/u.test(selected)
    ? selected : '\\text{' + selected.replace(/[\\{}#$%&_~^]/g, (char) => '\\' + char) + '}'
  const latex = input.replace('#0', () => argument).replaceAll('#?', '\\placeholder{}')
  const tr = closeHistory(state.tr).replaceRangeWith(from, to, answerSchema.nodes.math!.create({ latex }))
  // Backward text selections keep their anchor at the opposite boundary after replacement.
  const pos = tr.mapping.map(from, -1)
  tr.setSelection(TextSelection.create(tr.doc, pos + 1))
  editor.dispatch(tr)
  if (editor.state.doc !== tr.doc) return
  const field = fieldAt(editor, pos)
  if (!field) return
  focusField(field)
  // MathLive selects the first editable slot (the numerator for a fraction).
  field.insert(latex, { format: 'latex', insertionMode: 'replaceAll', selectionMode: 'placeholder', silenceNotifications: true })
}

function selectSymbol(item: MathSymbolItem) {
  insert(item.latexInput)
}

function addCalculation(value: string, block: boolean) {
  if (props.disabled || !editor) return
  const { state } = editor
  const { $from, $to } = state.selection
  const before = block && $from.parentOffset > 0 ? '\n' : ''
  const after = block && $to.parentOffset < $to.parent.content.size ? '\n' : ''
  const slice = Slice.maxOpen(readAnswer(before + value + after).content)
  editor.dispatch(closeHistory(state.tr).replaceSelection(slice).scrollIntoView())
  editor.focus()
}

function returnToText() {
  if (!active || !editor) return
  const field = active
  const math = field.closest('.answer-formula')
  if (!math) return
  leftAt.set(field, performance.now())
  active = null
  lastActiveMath = null
  editingMath.value = false
  field.blur()
  const pos = editor.posAtDOM(math.parentNode!, Array.prototype.indexOf.call(math.parentNode!.childNodes, math) + 1)
  editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)))
  editor.focus()
}

function performUndo() {
  if (!editor || props.disabled) return
  undo(editor.state, (tr) => editor!.dispatch(tr))
  editor.focus()
}

function performRedo() {
  if (!editor || props.disabled) return
  redo(editor.state, (tr) => editor!.dispatch(tr))
  editor.focus()
}

function clearContent() {
  if (!editor || props.disabled) return
  const current = writeAnswer(editor.state.doc.content)
  if (!current) return
  clearedBackup.value = current
  const tr = closeHistory(editor.state.tr).replaceWith(0, editor.state.doc.content.size, readAnswer('').content)
  editor.dispatch(tr)
  editor.focus()
}

function restoreCleared() {
  if (!editor || props.disabled || !clearedBackup.value) return
  const restored = clearedBackup.value
  clearedBackup.value = ''
  const doc = readAnswer(restored)
  const tr = closeHistory(editor.state.tr).replaceWith(0, editor.state.doc.content.size, doc.content)
  editor.dispatch(tr)
  editor.focus()
}

async function copyContent() {
  const value = editor ? writeAnswer(editor.state.doc.content) : props.modelValue
  if (!value) return
  let ok = false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      ok = true
    }
  } catch {
    ok = false
  }
  if (ok) {
    copied.value = true
    clearTimeout(copyResetTimer)
    copyResetTimer = setTimeout(() => { copied.value = false }, 1600)
  }
}

function onExpandedKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && expanded.value && !event.isComposing) {
    event.preventDefault()
    event.stopPropagation()
    expanded.value = false
  }
}

onMounted(() => {
  editor = new EditorView(surface.value!, {
    state: EditorState.create({
      doc: readAnswer(props.modelValue),
      plugins: [history(), new Plugin({
        appendTransaction(transactions, _previous, state) {
          if (editor?.composing || !transactions.some((tr) => tr.docChanged || tr.getMeta('compositionFinished'))) return null
          const tr = typesetEnteredMath(state)
          return tr.docChanged ? tr : null
        },
      }), keymap({
        'Mod-z': undo,
        'Shift-Mod-z': redo,
        'Mod-y': redo,
        'Mod-Enter': () => {
          if (props.disabled) return false
          emit('submit')
          return true
        },
      }), keymap(baseKeymap)],
    }),
    editable: () => !props.disabled,
    attributes,
    nodeViews: { math: inlineMath },
    handleKeyDown: enterAdjacent,
    handleDOMEvents: {
      focus() {
        lastActiveMath = null
        return false
      },
      compositionend(view) {
        // The browser commits the composed characters after this event.
        queueMicrotask(() => {
          if (!view.isDestroyed && !view.composing) view.dispatch(view.state.tr.setMeta('compositionFinished', true))
        })
        return false
      },
    },
    clipboardTextSerializer: (slice) => writeAnswer(slice.content),
    // Only the plain-text payload is trusted, including when pasting from this editor.
    handlePaste(view, event) {
      if (props.disabled) return true
      const text = event.clipboardData?.getData('text/plain')
      if (!text) return true
      const slice = Slice.maxOpen(readAnswer(text).content)
      view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
      return true
    },
    dispatchTransaction(tr) {
      const view = editor!
      const next = view.state.apply(tr)
      const value = next.doc !== view.state.doc ? writeAnswer(next.doc.content) : undefined
      if (value !== undefined && (props.disabled || (value.length > props.maxlength && value.length >= writeAnswer(view.state.doc.content).length))) {
        if (!props.disabled) issue.value = '最多可输入 ' + props.maxlength + ' 字。'
        return
      }
      view.updateState(next)
      syncHistoryFlags()
      if (value !== undefined) {
        issue.value = ''
        if (value.length > 0 && clearedBackup.value) clearedBackup.value = ''
        if (value !== props.modelValue) emit('update:modelValue', value)
      }
    },
  })
  syncHistoryFlags()
})

watch(() => props.modelValue, (value) => {
  if (!editor || value === writeAnswer(editor.state.doc.content)) return
  const doc = readAnswer(value)
  if (doc.eq(editor.state.doc)) return
  // A replacement may be another question's draft. Its undo history stays independent.
  editor.updateState(EditorState.create({ doc, plugins: editor.state.plugins }))
  issue.value = ''
  clearedBackup.value = ''
  syncHistoryFlags()
})
watch(() => [props.disabled, props.label], () => {
  editor?.setProps({ attributes })
  editor?.dom.querySelectorAll<MathfieldElement>('math-field').forEach((field) => { field.readOnly = !!props.disabled })
})
onBeforeUnmount(() => {
  clearTimeout(copyResetTimer)
  editor?.destroy()
  editor = undefined
})
</script>

<template>
  <div v-if="expanded" class="math-entry__backdrop" aria-hidden="true" @click="expanded = false" />
  <section
    class="math-entry"
    :class="{ 'math-entry--expanded': expanded }"
    :aria-label="label"
    @keydown="onExpandedKeydown"
  >
    <AnswerEditorToolbar
      :title="label"
      :disabled="disabled"
      :has-content="hasContent"
      :can-undo="canUndo"
      :can-redo="canRedo"
      :can-restore-clear="clearedBackup.length > 0"
      show-history
      show-calculator
      :calculator-open="calculatorOpen"
      @toggle-calculator="returnToText(); calculatorOpen = !calculatorOpen"
      show-symbols
      :symbols-open="paletteOpen"
      show-expand
      :expanded="expanded"
      show-copy
      show-clear
      :copied="copied"
      @undo="performUndo"
      @redo="performRedo"
      @toggle-symbols="paletteOpen = !paletteOpen"
      @toggle-expand="expanded = !expanded"
      @copy="copyContent"
      @clear="clearContent"
      @restore-clear="restoreCleared"
    >
      <template #math-tools="{ disabled: toolsDisabled }">
        <button
          v-for="item in MATH_QUICK_TEMPLATES"
          :key="item.id"
          type="button"
          class="math-entry__tpl-btn"
          :aria-label="'插入' + item.name"
          :title="'插入' + item.name"
          :disabled="toolsDisabled"
          @mousedown.prevent
          @click="insert(item.latexInput)"
        >
          <span v-if="item.symbol === 'fraction'" class="math-entry__fraction" aria-hidden="true"><i>a</i><i>b</i></span>
          <span v-else aria-hidden="true">{{ item.symbol }}</span>
        </button>
      </template>
    </AnswerEditorToolbar>

    <CodeCalculator v-if="calculatorOpen !== undefined" v-show="calculatorOpen" :answer="modelValue"
      :disabled="disabled || !calculatorOpen" @close="calculatorOpen = false" @insert="addCalculation" />

    <MathSymbolPalette
      v-if="paletteOpen && !disabled"
      :groups="MATH_SYMBOL_GROUPS"
      :disabled="disabled"
      @select="selectSymbol"
      @close="paletteOpen = false"
    />

    <div ref="surface" class="math-entry__surface" />
    <button v-if="editingMath" type="button" class="math-entry__return" @mousedown.prevent @click="returnToText">
      返回正文 <span aria-hidden="true">↗</span>
    </button>
    <div class="math-entry__footer">
      <span>{{ charCount }} 字符 · 输入 $...$ 自动排版公式</span>
      <span v-if="expanded" class="math-entry__hint">Esc 退出放大</span>
      <span v-else-if="shortcutHint && !disabled" class="math-entry__hint">{{ shortcutHint }}</span>
    </div>
    <small v-if="issue" role="alert" class="error-line">{{ issue }}</small>
  </section>
</template>

<style scoped>
.math-entry__backdrop {
  animation: fade 220ms var(--study-ease);
  position: fixed;
  inset: 0;
  z-index: 59;
  background: rgb(0 0 0 / 38%);
  backdrop-filter: blur(2px);
}

.math-entry {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--line-strong);
  background: var(--panel-solid);
  border-radius: var(--radius, 10px);
  color: var(--ink);
  position: relative;
  overflow: hidden;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.math-entry:focus-within {
  border-color: var(--study-control-edge, var(--blue, var(--ink)));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--study-control-edge, var(--blue, currentColor)) 14%, transparent);
}

.math-entry--expanded {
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

.math-entry__tpl-btn {
  font-family: Georgia, serif;
  font-size: 16px;
}

.math-entry__fraction {
  display: inline-grid;
  min-width: 13px;
  vertical-align: middle;
  text-align: center;
  font: italic 12px/1 Georgia, serif;
}

.math-entry__fraction i:first-child {
  border-bottom: 1px solid currentColor;
}

.math-entry__surface {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

.math-entry__surface :deep(.ProseMirror) {
  outline: none;
  padding: 14px 16px;
  min-height: 156px;
  color: var(--ink);
  font: inherit;
  font-size: clamp(15px, 1.55vw, 16px);
  line-height: 1.82;
  overflow-wrap: anywhere;
}

.math-entry__surface :deep(.ProseMirror p) {
  margin: 0;
  min-height: 1.82em;
}

.math-entry__surface :deep(.ProseMirror:has(>p:only-child >br:only-child)::before) {
  content: attr(data-placeholder);
  position: absolute;
  color: var(--faint, var(--muted));
  pointer-events: none;
}

/* MathLive renders the formula inline while editing. */
.math-entry__surface :deep(.answer-formula),
.math-entry__return {
  animation: fade 160ms var(--study-ease);
}

.math-entry__surface :deep(.answer-formula) {
  display: inline-block;
  max-width: 100%;
  vertical-align: middle;
}

.math-entry__surface :deep(math-field) {
  display: inline-block;
  max-width: 100%;
  margin: 0 1px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  outline: none;
  background: transparent;
  color: inherit;
  font-size: 1.1em;
  vertical-align: middle;
  transition: background-color 160ms var(--study-ease);
  --primary: var(--ink);
  --caret-color: var(--ink);
  --selection-background-color: var(--line);
  --placeholder-color: var(--muted);
}

.math-entry__surface :deep(math-field:focus-within) {
  background: var(--soft);
}

.math-entry__surface :deep(math-field::part(container)) {
  padding: 2px;
}

.math-entry__surface :deep(math-field::part(menu-toggle)),
.math-entry__surface :deep(math-field::part(virtual-keyboard-toggle)) {
  display: none;
}

.math-entry__return {
  display: block;
  margin: 0 10px 6px auto;
  padding: 4px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--soft);
  color: var(--ink);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.math-entry__return:hover,
.math-entry__return:focus-visible {
  background: var(--study-accent, var(--ink));
  color: var(--study-accent-ink, var(--paper));
}

.math-entry__footer {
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
  font-variant-numeric: tabular-nums;
}

.math-entry__hint {
  color: var(--faint, var(--muted));
}

.math-entry > small {
  display: block;
  padding: 8px 14px;
  border-top: 1px solid color-mix(in srgb, var(--alert, #e5482a) 28%, transparent);
  background: color-mix(in srgb, var(--alert, #e5482a) 10%, transparent);
}

@media (max-width: 640px) {
  .math-entry__hint {
    display: none;
  }
}

@media (pointer: coarse) {
  .math-entry__return {
    min-height: 40px;
  }
  .math-entry__surface :deep(math-field:focus-within::part(virtual-keyboard-toggle)) {
    display: inline-flex;
  }
}

@media (prefers-reduced-motion: reduce) {
  .math-entry {
    transition: none;
  }
}
</style>
