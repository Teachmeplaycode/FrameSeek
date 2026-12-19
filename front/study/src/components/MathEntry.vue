<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { MathfieldElement } from 'mathlive'
import 'mathlive/fonts.css'
import { Slice, type Node as DocNode } from 'prosemirror-model'
import { EditorState, Plugin, TextSelection } from 'prosemirror-state'
import { EditorView, type NodeView } from 'prosemirror-view'
import 'prosemirror-view/style/prosemirror.css'
import { baseKeymap } from 'prosemirror-commands'
import { closeHistory, history, redo, undo } from 'prosemirror-history'
import { keymap } from 'prosemirror-keymap'
import { answerSchema, readAnswer, typesetEnteredMath, writeAnswer } from '../services/questions/mathDocument'

const props = defineProps<{ modelValue: string; label: string; maxlength: number; disabled?: boolean; shortcutHint?: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: string]; submit: [] }>()
const charCount = computed(() => Array.from(props.modelValue ?? '').length)
const templates = [
  { name: '分数', symbol: 'fraction', input: '\\frac{#0}{#?}' },
  { name: '根号', symbol: '√', input: '\\sqrt{#0}' },
  { name: '定积分', symbol: '∫', input: '\\int_{#?}^{#?} #0\\,\\mathrm{d}x' },
  { name: '乘方', symbol: 'xⁿ', input: '{#0}^{#?}' },
  { name: '圆周率', symbol: 'π', input: '\\pi' },
  { name: '公式', symbol: 'ƒx', input: '#0' },
]

type SymbolItem = { name: string; symbol: string; input: string }
type SymbolGroup = { id: string; label: string; items: SymbolItem[] }

const symbolGroups: SymbolGroup[] = [
  {
    id: 'calculus',
    label: '微积分',
    items: [
      { name: '不定积分', symbol: '∫dx', input: '\\int #0\\,\\mathrm{d}x' },
      { name: '定积分', symbol: '∫ₐᵇ', input: '\\int_{#?}^{#?} #0\\,\\mathrm{d}x' },
      { name: '导数', symbol: 'd/dx', input: '\\frac{\\mathrm{d}#0}{\\mathrm{d}x}' },
      { name: '偏导数', symbol: '∂/∂x', input: '\\frac{\\partial #0}{\\partial x}' },
      { name: '极限', symbol: 'lim', input: '\\lim_{x \\to #?} #0' },
      { name: '求和', symbol: '∑', input: '\\sum_{i=#?}^{#?} #0' },
      { name: '连乘', symbol: '∏', input: '\\prod_{i=#?}^{#?} #0' },
      { name: '无穷大', symbol: '∞', input: '\\infty' },
      { name: '微分 dx', symbol: 'dx', input: '\\,\\mathrm{d}x' },
      { name: '定积分竖线', symbol: '|ₐᵇ', input: '\\Big|_{#?}^{#?}' },
    ],
  },
  {
    id: 'algebra',
    label: '代数结构',
    items: [
      { name: '下标', symbol: 'xₙ', input: '{#0}_{#?}' },
      { name: '上下标', symbol: 'xₙᵐ', input: '{#0}_{#?}^{#?}' },
      { name: 'n次根号', symbol: 'ⁿ√', input: '\\sqrt[#?]{#0}' },
      { name: '绝对值', symbol: '|x|', input: '\\left|#0\\right|' },
      { name: '括号', symbol: '(x)', input: '\\left(#0\\right)' },
      { name: '向量', symbol: 'x⃗', input: '\\vec{#0}' },
      { name: '分段/方程组', symbol: '{…', input: '\\begin{cases} #0 \\\\ #? \\end{cases}' },
      { name: '2×2 矩阵', symbol: '[∶]', input: '\\begin{pmatrix} #0 & #? \\\\ #? & #? \\end{pmatrix}' },
      { name: '组合数', symbol: 'Cₙᵐ', input: '\\binom{#0}{#?}' },
      { name: '对数', symbol: 'logₐ', input: '\\log_{#?}{#0}' },
    ],
  },
  {
    id: 'logic',
    label: '关系逻辑',
    items: [
      { name: '不等于', symbol: '≠', input: '\\neq' },
      { name: '小于等于', symbol: '≤', input: '\\leq' },
      { name: '大于等于', symbol: '≥', input: '\\geq' },
      { name: '约等于', symbol: '≈', input: '\\approx' },
      { name: '正负号', symbol: '±', input: '\\pm' },
      { name: '点乘', symbol: '·', input: '\\cdot' },
      { name: '叉乘', symbol: '×', input: '\\times' },
      { name: '推出', symbol: '⇒', input: '\\Rightarrow' },
      { name: '等价于', symbol: '⇔', input: '\\Leftrightarrow' },
      { name: '因为', symbol: '∵', input: '\\because' },
      { name: '所以', symbol: '∴', input: '\\therefore' },
      { name: '属于', symbol: '∈', input: '\\in' },
      { name: '任意', symbol: '∀', input: '\\forall' },
      { name: '存在', symbol: '∃', input: '\\exists' },
    ],
  },
  {
    id: 'greek',
    label: '希腊字母',
    items: [
      { name: 'alpha', symbol: 'α', input: '\\alpha' },
      { name: 'beta', symbol: 'β', input: '\\beta' },
      { name: 'gamma', symbol: 'γ', input: '\\gamma' },
      { name: 'delta', symbol: 'δ', input: '\\delta' },
      { name: 'theta', symbol: 'θ', input: '\\theta' },
      { name: 'lambda', symbol: 'λ', input: '\\lambda' },
      { name: 'mu', symbol: 'μ', input: '\\mu' },
      { name: 'sigma', symbol: 'σ', input: '\\sigma' },
      { name: 'phi', symbol: 'φ', input: '\\varphi' },
      { name: 'omega', symbol: 'ω', input: '\\omega' },
      { name: 'Delta', symbol: 'Δ', input: '\\Delta' },
      { name: 'Omega', symbol: 'Ω', input: '\\Omega' },
    ],
  },
  {
    id: 'functions',
    label: '常用函数',
    items: [
      { name: '正弦', symbol: 'sin', input: '\\sin(#0)' },
      { name: '余弦', symbol: 'cos', input: '\\cos(#0)' },
      { name: '正切', symbol: 'tan', input: '\\tan(#0)' },
      { name: '自然对数', symbol: 'ln', input: '\\ln(#0)' },
      { name: '自然指数', symbol: 'eˣ', input: '\\mathrm{e}^{#0}' },
      { name: '反正切', symbol: 'arctan', input: '\\arctan(#0)' },
      { name: '度数', symbol: '°', input: '^{\\circ}' },
    ],
  },
]

const paletteOpen = ref(false)
const activeGroupId = ref(symbolGroups[0].id)
const surface = ref<HTMLElement>()
const id = useId()
const issue = ref('')
const editingMath = ref(false)
let editor: EditorView | undefined
let active: MathfieldElement | null = null
const leftAt = new WeakMap<MathfieldElement, number>()
// Keep the fonts and the touchscreen keyboard usable inside the embedded study page.
MathfieldElement.fontsDirectory = null
MathfieldElement.soundsDirectory = null

function attributes() {
  return { role: 'textbox', 'aria-label': props.label, 'aria-multiline': 'true',
    'aria-readonly': String(!!props.disabled), 'data-placeholder': '在这里写下你的推导…', spellcheck: 'false' }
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
    editingMath.value = true
  })
  field.addEventListener('blur', () => {
    syncValue()
    if (active === field) { active = null; editingMath.value = false }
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
  field.addEventListener('move-out', event => {
    event.preventDefault()
    leave(['backward', 'upward'].includes(event.detail.direction))
  })
  field.addEventListener('keydown', event => {
    if (event.isComposing) return
    if (event.key === 'Escape' || event.key === 'Enter') {
      event.preventDefault()
      event.stopImmediatePropagation()
      leave()
    }
  }, true)
  return {
    dom, stopEvent: () => true, ignoreMutation: () => true,
    update(next) {
      if (next.type !== node.type) return false
      if (next.attrs.latex !== field.value) field.setValue(next.attrs.latex, { silenceNotifications: true })
      return true
    },
    destroy() {
      if (active === field) { active = null; editingMath.value = false }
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
  if (active) {
    focusField(active)
    active.insert(input, { format: 'latex', selectionMode: 'placeholder' })
    return
  }
  const { state } = editor
  const { from, to } = state.selection
  const selected = writeAnswer(state.selection.content().content)
  // Read the selected prose literally when wrapping it, even if it contains TeX syntax.
  const argument = !selected ? '\\placeholder{}' : /^[\p{L}\p{N} .,+−=/-]+$/u.test(selected)
    ? selected : '\\text{' + selected.replace(/[\\{}#$%&_~^]/g, char => '\\' + char) + '}'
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

function returnToText() {
  if (!active || !editor) return
  const field = active
  const math = field.closest('.answer-formula')
  if (!math) return
  leftAt.set(field, performance.now())
  active = null
  editingMath.value = false
  field.blur()
  const pos = editor.posAtDOM(math.parentNode!, Array.prototype.indexOf.call(math.parentNode!.childNodes, math) + 1)
  editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)))
  editor.focus()
}

onMounted(() => {
  editor = new EditorView(surface.value!, {
    state: EditorState.create({
      doc: readAnswer(props.modelValue),
      plugins: [history(), new Plugin({
        appendTransaction(transactions, _previous, state) {
          if (editor?.composing || !transactions.some(tr => tr.docChanged || tr.getMeta('compositionFinished'))) return null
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
      compositionend(view) {
        // The browser commits the composed characters after this event.
        queueMicrotask(() => {
          if (!view.isDestroyed && !view.composing) view.dispatch(view.state.tr.setMeta('compositionFinished', true))
        })
        return false
      },
    },
    clipboardTextSerializer: slice => writeAnswer(slice.content),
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
      if (value !== undefined) {
        issue.value = ''
        if (value !== props.modelValue) emit('update:modelValue', value)
      }
    },
  })
})

watch(() => props.modelValue, value => {
  if (!editor || value === writeAnswer(editor.state.doc.content)) return
  const doc = readAnswer(value)
  if (doc.eq(editor.state.doc)) return
  // A replacement may be another question's draft. Its undo history stays independent.
  editor.updateState(EditorState.create({ doc, plugins: editor.state.plugins }))
  issue.value = ''
})
watch(() => [props.disabled, props.label], () => {
  editor?.setProps({ attributes })
  editor?.dom.querySelectorAll<MathfieldElement>('math-field').forEach(field => { field.readOnly = !!props.disabled })
})
onBeforeUnmount(() => { editor?.destroy(); editor = undefined })
</script>

<template>
  <section class="math-entry" :aria-labelledby="id">
    <div class="math-entry__header">
      <span :id="id">{{ label }}</span>
      <div role="group" aria-label="公式工具" class="math-entry__tools">
        <button v-for="item in templates" :key="item.name" type="button" :aria-label="'插入' + item.name"
          :title="'插入' + item.name" :disabled="disabled" @mousedown.prevent @click="insert(item.input)">
          <span v-if="item.symbol === 'fraction'" class="math-entry__fraction" aria-hidden="true"><i>a</i><i>b</i></span>
          <span v-else aria-hidden="true">{{ item.symbol }}</span>
        </button>
        <button type="button" class="math-entry__more" :aria-expanded="paletteOpen" aria-label="更多数学符号"
          title="展开更多数学符号" :disabled="disabled" @mousedown.prevent @click="paletteOpen = !paletteOpen">
          更多符号<span aria-hidden="true">{{ paletteOpen ? ' ▴' : ' ▾' }}</span>
        </button>
      </div>
    </div>
    <div v-if="paletteOpen && !disabled" class="math-entry__palette" role="region" aria-label="扩展数学符号面板">
      <div class="math-entry__tabs" role="tablist" aria-label="符号分类">
        <button v-for="group in symbolGroups" :key="group.id" type="button" role="tab"
          :aria-selected="activeGroupId === group.id"
          :class="{ active: activeGroupId === group.id }"
          @mousedown.prevent @click="activeGroupId = group.id">
          {{ group.label }}
        </button>
      </div>
      <div class="math-entry__grid">
        <button v-for="item in symbolGroups.find(g => g.id === activeGroupId)?.items ?? []" :key="item.name"
          type="button" :aria-label="'插入' + item.name" :title="'插入' + item.name"
          @mousedown.prevent @click="insert(item.input)">
          {{ item.symbol }}
        </button>
      </div>
    </div>
    <div ref="surface" class="math-entry__surface" />
    <button v-if="editingMath" type="button" class="math-entry__return" @mousedown.prevent @click="returnToText">返回正文 <span aria-hidden="true">↗</span></button>
    <div class="math-entry__footer">
      <span>{{ charCount }} 字符 · 输入 $...$ 自动排版公式</span>
      <span v-if="shortcutHint && !disabled" class="math-entry__hint">{{ shortcutHint }}</span>
    </div>
    <small v-if="issue" role="alert" class="error-line">{{ issue }}</small>
  </section>
</template>

<style scoped>
.math-entry { min-width: 0; border: 1px solid var(--line-strong); background: var(--panel-solid); border-radius: var(--radius, 10px); color: var(--ink); position: relative; overflow: hidden; transition: border-color 140ms ease, box-shadow 140ms ease; }
.math-entry:focus-within { border-color: var(--study-control-edge, var(--blue, var(--ink))); box-shadow: 0 0 0 3px color-mix(in srgb, var(--study-control-edge, var(--blue, currentColor)) 14%, transparent); }
.math-entry__header { padding: 6px 10px 6px 14px; border-bottom: 1px solid var(--line); background: var(--soft, rgba(24, 24, 27, 0.025)); display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 2px 8px; }
.math-entry__header > span { color: var(--muted); font-size: 12.5px; font-weight: 600; }
.math-entry__tools { display: flex; align-items: center; flex-wrap: wrap; gap: 2px; }
.math-entry button { color: var(--ink); border: 0; border-radius: 6px; background: transparent; cursor: pointer; transition: color 135ms, background-color 135ms; }
.math-entry__tools button { min-width: 30px; min-height: 28px; padding: 2px 5px; font: 17px/1 Georgia, serif; }
.math-entry__tools .math-entry__more { padding: 4px 8px; font: 500 12px/1.2 inherit; color: var(--muted); border: 1px solid var(--line); margin-left: 4px; }
.math-entry__tools .math-entry__more[aria-expanded='true'] { color: var(--study-accent-ink, var(--paper)); background: var(--study-accent, var(--ink)); border-color: var(--study-accent, var(--ink)); }
.math-entry__palette { padding: 8px 12px 10px; border-bottom: 1px solid var(--line); background: var(--soft, rgba(24, 24, 27, 0.025)); display: grid; gap: 8px; }
.math-entry__tabs { display: flex; flex-wrap: wrap; gap: 4px; }
.math-entry__tabs button { padding: 3px 9px; font: 500 12px/1.4 inherit; color: var(--muted); border-radius: 999px; }
.math-entry__tabs button.active { color: var(--study-accent-ink, var(--paper)); background: var(--study-accent, var(--ink)); }
.math-entry__grid { display: flex; flex-wrap: wrap; gap: 4px; }
.math-entry__grid button { min-width: 38px; min-height: 30px; padding: 4px 8px; font: 14px/1.2 Georgia, serif; border: 1px solid var(--line); background: var(--panel-solid); }
.math-entry__fraction { display: inline-grid; min-width: 13px; vertical-align: middle; text-align: center; font: italic 12px/1 Georgia, serif; }
.math-entry__fraction i:first-child { border-bottom: 1px solid currentColor; }
.math-entry button:hover:not(:disabled), .math-entry button:focus-visible { color: var(--study-accent-ink, var(--paper)); background: var(--study-accent, var(--ink)); }
.math-entry button:disabled { opacity: .4; cursor: default; }
.math-entry__surface :deep(.ProseMirror) { outline: none; padding: 14px 16px; min-height: 156px; color: var(--ink); font: inherit; font-size: clamp(15px, 1.55vw, 16px); line-height: 1.82; overflow-wrap: anywhere; }
.math-entry__surface :deep(.ProseMirror p) { margin: 0; min-height: 1.82em; }
.math-entry__surface :deep(.ProseMirror:has(>p:only-child >br:only-child)::before) { content: attr(data-placeholder); position: absolute; color: var(--faint, var(--muted)); pointer-events: none; }
.math-entry__surface :deep(.answer-formula) { display: inline-block; max-width: 100%; vertical-align: middle; }
.math-entry__surface :deep(math-field) { display: inline-block; max-width: 100%; margin: 0 1px; padding: 0; border: 0; border-radius: 4px; outline: none; background: transparent; color: inherit; font-size: 1.1em; vertical-align: middle; --primary: var(--ink); --caret-color: var(--ink); --selection-background-color: var(--line); --placeholder-color: var(--muted); }
.math-entry__surface :deep(math-field:focus-within) { background: var(--soft); }
.math-entry__surface :deep(math-field::part(container)) { padding: 2px; }
.math-entry__surface :deep(math-field::part(menu-toggle)), .math-entry__surface :deep(math-field::part(virtual-keyboard-toggle)) { display: none; }
.math-entry__return { display: block; margin: 0 10px 6px auto; padding: 4px 8px; font: inherit; font-size: 12px; }
.math-entry__footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 12px; padding: 6px 14px; border-top: 1px solid var(--line); background: var(--soft, rgba(24, 24, 27, 0.02)); color: var(--muted); font-size: 12px; line-height: 1.4; font-variant-numeric: tabular-nums; }
.math-entry__hint { color: var(--faint, var(--muted)); }
.math-entry > small { display: block; padding: 8px 14px; border-top: 1px solid color-mix(in srgb, var(--alert, #e5482a) 28%, transparent); background: color-mix(in srgb, var(--alert, #e5482a) 10%, transparent); }
@media (max-width: 640px) { .math-entry__hint { display: none; } }
@media (pointer: coarse) {
  .math-entry__tools button { min-width: 35px; min-height: 44px; }
  .math-entry__return { min-height: 40px; }
  .math-entry__surface :deep(math-field:focus-within::part(virtual-keyboard-toggle)) { display: inline-flex; }
}
@media (prefers-reduced-motion: reduce) { .math-entry, .math-entry button { transition: none; } }
</style>
