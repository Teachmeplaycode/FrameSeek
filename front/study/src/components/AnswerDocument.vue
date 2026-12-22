<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, shallowReactive, shallowRef, watch } from 'vue'
import { ArrowLeftRight, Maximize2, Trash2, X } from 'lucide-vue-next'
import { Slice, type Node as DocNode } from 'prosemirror-model'
import { EditorState, Plugin, TextSelection } from 'prosemirror-state'
import { EditorView, type NodeView, type NodeViewConstructor } from 'prosemirror-view'
import 'prosemirror-view/style/prosemirror.css'
import { baseKeymap } from 'prosemirror-commands'
import { closeHistory, history, redo, redoDepth, undo, undoDepth } from 'prosemirror-history'
import { keymap } from 'prosemirror-keymap'
import { answerPhoto, answerSchema, readAnswer, typesetEnteredMath, writeAnswer } from '../services/questions/mathDocument'
import { isPreparedMathImage, readMathPhoto } from '../services/questions/mathPhoto'
import { publicStudyMode } from '../services/studyIdentity'
import { continueAfterBlock, formatProse, insertAnswerBlock } from '../services/editor/answerTransactions'
import { formatCalculation } from '../services/editor/answerBlocks'
import type { SelectionRange } from '../services/editor/answerEditorCommands'
import type { CalcLanguage } from '../services/editor/calculate'

const CodeCalculator = defineAsyncComponent(() => import('./CodeCalculator.vue'))
const props = defineProps<{
  text: string
  image?: string
  label: string
  placeholder: string
  disabled?: boolean
  hardLimit?: number
  mathView?: NodeViewConstructor
}>()
const emit = defineEmits<{
  change: [text: string, image: string]
  busy: [busy: boolean]
  keydown: [event: KeyboardEvent]
  focus: []
  submit: []
}>()
const host = ref<HTMLElement>()
const picker = ref<HTMLInputElement>()
const zoom = ref<HTMLDialogElement>()
const uploading = ref(false)
const locked = computed(() => !!props.disabled || uploading.value)
const issue = ref('')
const cleared = shallowRef<DocNode>()
const canUndo = ref(false)
const canRedo = ref(false)
const image = computed(() => props.image && isPreparedMathImage(props.image) ? props.image : '')
const math = !!props.mathView
let editor: EditorView | undefined
let focusOnInsert: DocNode | undefined

// ProseMirror owns the block's position and history. Vue owns its controls
// inside a non-editable island. Only a user action may run a calculation.
type Block = { id: number; dom: HTMLElement; node: DocNode; position: () => number | undefined; autofocus: boolean }
const blocks = shallowReactive(new Map<number, Block>())
let blockId = 0
function blockView(node: DocNode, _view: EditorView, position: Block['position']): NodeView {
  const dom = document.createElement('div')
  dom.className = 'answer-block'
  dom.contentEditable = 'false'
  const id = ++blockId
  const block = { id, dom, node, position, autofocus: node === focusOnInsert }
  blocks.set(id, block)
  return {
    dom,
    stopEvent: () => true,
    ignoreMutation: () => true,
    update(next) {
      if (node.type !== next.type) return false
      blocks.set(id, { ...block, node: next })
      return true
    },
    destroy() { blocks.delete(id) },
  }
}
function read(text: string, src = '') { return readAnswer(text, math, src) }

function insertCode() {
  if (locked.value || !editor) return
  const { state } = editor
  const selected = state.selection.content().content
  if (selected.content.some(node => node.isBlock && !node.isTextblock)) {
    issue.value = '请先把光标放在正文中，或选中一段文字。'
    return
  }
  const lang = publicStudyMode() ? 'javascript' : 'python'
  const code = writeAnswer(selected)
  if (code.length > 24_000) {
    issue.value = '选中内容超过代码块 24,000 字符上限，请分段插入。'
    return
  }
  const node = answerSchema.nodes.calculation!.create({ lang, code })
  focusOnInsert = node
  editor.dispatch(insertAnswerBlock(state, node).scrollIntoView())
  focusOnInsert = undefined
}
// Check the serialized block, including longer Markdown fences around literal
// backticks, before CodeMirror accepts an edit the surrounding document cannot.
function fits(block: Block, code: string) {
  if (!props.hardLimit || !editor) return true
  const { raw, lang, code: current } = block.node.attrs
  const before = (raw || formatCalculation(current, lang)).length
  const after = formatCalculation(code, lang).length
  return after < before || writeAnswer(editor.state.doc.content).length - before + after <= props.hardLimit
}
function editCode(block: Block, lang: CalcLanguage, code: string) {
  const pos = block.position()
  if (!editor || locked.value || pos === undefined) return
  const { state } = editor
  const tr = state.tr.setNodeMarkup(pos, undefined, { lang, code })
  if (lang !== block.node.attrs.lang) closeHistory(tr)
  editor.dispatch(tr)
}
function leave(block: Block, output?: string) {
  const pos = block.position()
  if (!editor || locked.value || pos === undefined) return
  // ProseMirror scrolls to a new selection only when it owns DOM focus.
  editor.focus()
  editor.dispatch(continueAfterBlock(editor.state, pos, output))
}
function removeBlock(block: Block) {
  const pos = block.position()
  if (!editor || locked.value || pos === undefined) return
  const tr = closeHistory(editor.state.tr).delete(pos, pos + 1)
  tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(pos, tr.doc.content.size))))
  editor.dispatch(tr.scrollIntoView())
  editor.focus()
}
function format(command: (range: SelectionRange) => SelectionRange) {
  if (!editor || locked.value || math) return
  const tr = formatProse(editor.state, command)
  if (!tr) {
    issue.value = '请选择一段连续的正文来设置格式。'
    return
  }
  editor.dispatch(tr)
  editor.focus()
}

function choosePhoto() {
  if (!locked.value) picker.value?.click()
}
function choose(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  void attach(files, true)
}
async function attach(files: File[], replace = false) {
  if (!editor || locked.value || !files.length || props.image === undefined) return
  if (files.length !== 1 || (image.value && !replace)) {
    issue.value = '每个作答区可插入一张图片。已有图片可点「更换图片」。'
    return
  }
  const view = editor
  const state = view.state
  const previous = image.value
  uploading.value = true
  emit('busy', true)
  issue.value = ''
  try {
    const src = await readMathPhoto(files[0]!)
    if (view.isDestroyed || props.disabled || state.doc !== view.state.doc || previous !== image.value) return
    uploading.value = false
    const photo = [...blocks.values()].find(block => block.node.type === answerSchema.nodes.photo)
    const pos = photo?.position()
    const tr = pos !== undefined ? closeHistory(view.state.tr).setNodeAttribute(pos, 'src', src)
      : insertAnswerBlock(state, answerSchema.nodes.photo!.create({ src }))
    view.dispatch(tr.scrollIntoView())
    view.focus()
  } catch (error) {
    issue.value = error instanceof Error ? error.message : '图片处理失败，请重试。'
  } finally {
    uploading.value = false
    if (!view.isDestroyed) emit('busy', false)
  }
}
function syncHistory() {
  if (!editor) return
  canUndo.value = undoDepth(editor.state) > 0
  canRedo.value = redoDepth(editor.state) > 0
}
function moveHistory(forward: boolean) {
  if (!editor || locked.value) return
  const command = forward ? redo : undo
  command(editor.state, tr => editor!.dispatch(tr))
  editor.focus()
}
function clear() {
  if (!editor || locked.value) return
  const { doc } = editor.state
  cleared.value = doc
  editor.dispatch(closeHistory(editor.state.tr).replaceWith(0, doc.content.size, read('').content))
  editor.focus()
}
function restore() {
  if (!editor || !cleared.value || locked.value) return
  editor.dispatch(closeHistory(editor.state.tr).replaceWith(0, editor.state.doc.content.size, cleared.value.content))
  editor.focus()
}
function attributes() {
  return {
    role: 'textbox', 'aria-label': props.label, 'aria-multiline': 'true', 'aria-readonly': String(locked.value),
    'data-placeholder': props.placeholder, spellcheck: 'false',
  }
}

onMounted(() => {
  editor = new EditorView(host.value!, {
    state: EditorState.create({
      doc: read(props.text, image.value),
      plugins: [history(), new Plugin({
        appendTransaction(transactions, _previous, state) {
          if (!math || editor?.composing || !transactions.some(tr => tr.docChanged || tr.getMeta('compositionFinished'))) return null
          const tr = typesetEnteredMath(state)
          return tr.docChanged ? tr : null
        },
      }), keymap({
        'Mod-z': undo, 'Shift-Mod-z': redo, 'Mod-y': redo,
        'Mod-Enter': () => {
          if (!locked.value) emit('submit')
          return true
        },
      }), keymap(baseKeymap)],
    }),
    editable: () => !locked.value,
    // Keep the insertion point clear of the sticky answer tabs and mobile navigation.
    scrollThreshold: { top: 48, right: 0, bottom: 14, left: 0 },
    scrollMargin: { top: 56, right: 5, bottom: 20, left: 5 },
    attributes,
    nodeViews: { calculation: blockView, photo: blockView, ...(props.mathView ? { math: props.mathView } : {}) },
    handleKeyDown(_view, event) {
      emit('keydown', event)
      return event.defaultPrevented
    },
    handleDOMEvents: {
      focus() { emit('focus'); return false },
      compositionend(view) {
        if (math) queueMicrotask(() => {
          if (!view.isDestroyed && !view.composing) view.dispatch(view.state.tr.setMeta('compositionFinished', true))
        })
        return false
      },
      dragover(_view, event) {
        if (!event.dataTransfer?.types.includes('Files')) return false
        event.preventDefault()
        return true
      },
      drop(view, event) {
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (!files.length) return false
        event.preventDefault()
        const point = view.posAtCoords({ left: event.clientX, top: event.clientY })
        if (point) view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(point.pos))))
        void attach(files)
        return true
      },
    },
    clipboardTextSerializer: slice => writeAnswer(slice.content),
    handlePaste(view, event) {
      if (locked.value) return true
      const files = Array.from(event.clipboardData?.files ?? [])
      if (files.length) {
        void attach(files)
        return true
      }
      const text = event.clipboardData?.getData('text/plain')
      if (!text) return true
      view.dispatch(closeHistory(view.state.tr).replaceSelection(Slice.maxOpen(read(text).content)).scrollIntoView())
      return true
    },
    dispatchTransaction(tr) {
      const view = editor!
      const next = view.state.apply(tr)
      const changed = next.doc !== view.state.doc
      if (changed && locked.value) return
      const text = changed ? writeAnswer(next.doc.content) : ''
      if (changed && props.hardLimit && text.length > props.hardLimit && text.length >= writeAnswer(view.state.doc.content).length) {
        issue.value = '最多可输入 ' + props.hardLimit + ' 字。已保留修改前的内容。'
        return
      }
      view.updateState(next)
      syncHistory()
      if (changed) {
        issue.value = ''
        if (text || answerPhoto(next.doc)) cleared.value = undefined
        emit('change', text, answerPhoto(next.doc))
      }
    },
  })
  syncHistory()
})

watch(() => [props.text, image.value] as const, ([text, src]) => {
  if (!editor) return
  const { doc, plugins } = editor.state
  if (text === writeAnswer(doc.content) && src === answerPhoto(doc)) return
  const replacement = read(text, src)
  if (replacement.eq(doc)) return
  editor.updateState(EditorState.create({ doc: replacement, plugins }))
  cleared.value = undefined
  issue.value = ''
  syncHistory()
})
watch([locked, () => props.label, () => props.placeholder], () => {
  editor?.setProps({ attributes })
  editor?.dom.querySelectorAll<HTMLElement & { readOnly: boolean }>('math-field').forEach(field => { field.readOnly = locked.value })
})
onBeforeUnmount(() => {
  if (uploading.value) emit('busy', false)
  editor?.destroy()
  editor = undefined
})
defineExpose({
  view: () => editor, focus: () => editor?.focus(), insertCode, choosePhoto, canUndo, canRedo, moveHistory,
  uploading, clear, restore, canRestore: computed(() => !!cleared.value), format,
})
</script>

<template>
  <div ref="host" class="answer-document" />
  <template v-for="block in blocks.values()" :key="block.id">
    <Teleport :to="block.dom">
      <CodeCalculator v-if="block.node.type === answerSchema.nodes.calculation" :block="block.node.attrs as { code: string; lang: CalcLanguage }"
        :disabled="locked" :autofocus="block.autofocus" :fits="code => fits(block, code)"
        @change="(lang, code) => editCode(block, lang, code)" @insert="leave(block, $event)"
        @close="removeBlock(block)" @leave="leave(block)" />
      <figure v-else class="photo" @keydown.stop>
        <button type="button" class="photo-zoom" :aria-label="'放大' + label + '图片'" @click="zoom?.showModal()">
          <img :src="block.node.attrs.src" :alt="label + '的作答图片'" /><Maximize2 :size="16" />
        </button>
        <figcaption>
          <button type="button" :disabled="locked" @click="choosePhoto"><ArrowLeftRight :size="14" />更换图片</button>
          <button type="button" :disabled="locked" @click="removeBlock(block)"><Trash2 :size="14" />移除图片</button>
        </figcaption>
      </figure>
    </Teleport>
  </template>
  <input v-if="props.image !== undefined" ref="picker" type="file" accept="image/jpeg,image/png,image/webp"
    hidden aria-label="选择作答图片" :disabled="locked" @change="choose" />
  <dialog v-if="image" ref="zoom" :aria-label="label + '图片预览'" @click.self="zoom?.close()" @keydown.stop>
    <button type="button" aria-label="关闭图片预览" @click="zoom?.close()"><X :size="18" />关闭</button>
    <img :src="image" :alt="label + '原图'" />
  </dialog>
  <small v-if="uploading" role="status">正在处理图片…</small>
  <small v-else-if="issue" class="error-line" role="alert">{{ issue }}</small>
</template>

<style scoped>
.answer-document { min-width: 0; overflow: auto; flex: 1 1 auto; }
.answer-document :deep(.ProseMirror) {
  min-height: var(--answer-body-height, 156px); padding: 14px 16px; font: 400 clamp(15px, 1.55vw, 16px)/1.82 var(--sans);
  outline: none; color: var(--ink); overflow-wrap: anywhere;
}
.answer-document :deep(.ProseMirror > p) { margin: 0; min-height: 1.82em; }
.answer-document :deep(.ProseMirror:has(>p:only-child >br:only-child)::before) {
  content: attr(data-placeholder); position: absolute; color: var(--faint, var(--muted)); pointer-events: none;
}
.answer-document :deep(.answer-block) { min-width: 0; cursor: default; }
.answer-document :deep(.answer-block.ProseMirror-selectednode) { outline: 2px solid var(--blue); border-radius: 10px; }
.photo { margin: 8px 0; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; background: var(--soft); }
button, figcaption { display: flex; align-items: center; gap: 5px; }
button { padding: 6px 8px; font-size: 12px; color: var(--ink-soft); background: transparent; border: 0; border-radius: 6px; }
button:hover:enabled { color: var(--ink); background: var(--blue-wash); }
.photo .photo-zoom { justify-content: center; width: 100%; position: relative; cursor: zoom-in; background: white; border-radius: 0; }
.photo-zoom svg { position: absolute; top: 8px; right: 8px; background: white; color: #35383c; padding: 4px; box-sizing: content-box; border-radius: 5px; }
.photo img { max-height: 240px; max-width: 100%; object-fit: contain; }
figcaption { justify-content: flex-end; padding: 3px 6px; border-top: 1px solid var(--line); }
dialog { max-width: 95vw; max-height: 92dvh; padding: 10px; border: none; border-radius: 14px; background: var(--panel-solid); }
dialog::backdrop { background: #0008; }
dialog button { margin-left: auto; }
dialog img { display: block; max-height: 78dvh; max-width: 100%; object-fit: contain; }
small { margin: 6px 14px 8px; }
@media (max-width: 640px) {
  .answer-document :deep(.ProseMirror) { padding: 10px; }
}
</style>
