<script setup lang="ts">
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView, highlightActiveLine, keymap, lineNumbers, placeholder } from '@codemirror/view'
import { bracketMatching, defaultHighlightStyle, HighlightStyle, indentOnInput, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { closeBrackets, closeBracketsKeymap, closeCompletion, startCompletion } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { python } from '@codemirror/lang-python'
import { cpp } from '@codemirror/lang-cpp'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CodeLanguage } from '../types'
import { createInlineCodeCompletion, type AssistStatus } from '../services/judge/inlineCodeCompletion'
import { formatCode, INDENT } from '../services/judge/formatCode'
import { localCompletions } from '../services/editor/codeCompletion'

const model = defineModel<string>({ required: true })
const props = defineProps<{ language: CodeLanguage; disabled: boolean; assistEnabled: boolean; problem: string }>()
const emit = defineEmits<{ assistStatus: [status: AssistStatus]; formatted: [changed: boolean] }>()
const host = ref<HTMLElement>()
const languageExtension = new Compartment()
const editingExtension = new Compartment()
const embedded = window.parent !== window
let view: EditorView | undefined
const completion = createInlineCodeCompletion({
  enabled: () => props.assistEnabled && !props.disabled,
  language: () => props.language,
  problem: () => props.problem,
  onStatus: (status) => emit('assistStatus', status),
})

const syntax = () => [localCompletions(props.language), props.language === 'cpp' ? cpp() : python()]
const editing = () => [EditorState.readOnly.of(props.disabled), EditorView.editable.of(!props.disabled)]
const embeddedSyntaxColors: Record<string, string> = {
  '#404740': '#514c46', // metadata
  '#164': '#724f37', // literals
  '#085': '#674573', // type names and namespaces
  '#167': '#4f5362', // class names
  '#256': '#5d5145', // macros and special variables
}
const highlightStyle = embedded ? HighlightStyle.define(defaultHighlightStyle.specs.map((style) => {
  const color = typeof style.color === 'string' ? embeddedSyntaxColors[style.color] : undefined
  return color ? { ...style, color } : style
})) : defaultHighlightStyle

/** Reformat the whole document in one undoable step, keeping the cursor on its line. */
function formatDocument(target: EditorView): boolean {
  if (target.state.readOnly) return false
  const before = target.state.doc.toString()
  const after = formatCode(props.language, before)
  if (after === before) {
    emit('formatted', false)
    return true
  }
  const head = target.state.selection.main.head
  const line = target.state.doc.lineAt(head)
  const column = head - line.from
  target.dispatch({ changes: { from: 0, to: target.state.doc.length, insert: after }, userEvent: 'input.format' })
  const lineNumber = Math.min(line.number, target.state.doc.lines)
  const next = target.state.doc.line(lineNumber)
  target.dispatch({ selection: { anchor: next.from + Math.min(column, next.length) }, scrollIntoView: true })
  emit('formatted', true)
  return true
}

onMounted(() => {
  view = new EditorView({
    parent: host.value,
    state: EditorState.create({
      doc: model.value,
      extensions: [
        completion.extension,
        lineNumbers(), history(), highlightActiveLine(), indentOnInput(), bracketMatching(), closeBrackets(),
        indentUnit.of(INDENT), EditorState.tabSize.of(4),
        syntaxHighlighting(highlightStyle),
        keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
        // Shift+Alt/Option+F by physical key: on macOS Option turns F into "Ï", which keymaps never match.
        EditorView.domEventHandlers({
          keydown(event, target) {
            if (event.code !== 'KeyF' || !event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey) return false
            event.preventDefault()
            return formatDocument(target)
          },
        }),
        placeholder('在这里编写代码'), languageExtension.of(syntax()), editingExtension.of(editing()),
        EditorView.contentAttributes.of({ 'aria-label': '代码编辑器', spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) model.value = update.state.doc.toString()
        }),
      ],
    }),
  })
})

watch(model, (value) => {
  if (view && view.state.doc.toString() !== value) {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } })
  }
})
watch(() => props.language, () => view?.dispatch({ effects: languageExtension.reconfigure(syntax()) }))
watch(() => props.disabled, () => view?.dispatch({ effects: editingExtension.reconfigure(editing()) }))
watch([() => props.assistEnabled, () => props.disabled, () => props.language, () => props.problem], () => {
  if (view) {
    closeCompletion(view)
    completion.dismiss(view)
  }
})
onBeforeUnmount(() => {
  completion.cancelPending()
  view?.destroy()
})

defineExpose({
  suggest: () => {
    if (!view || props.disabled) return
    view.focus()
    startCompletion(view)
  },
  gotoLine: (number: number) => {
    if (!view) return
    const line = view.state.doc.line(Math.min(Math.max(1, number), view.state.doc.lines))
    view.dispatch({ selection: { anchor: line.from, head: line.to }, scrollIntoView: true })
    view.focus()
  },
  format: () => {
    if (!view) return
    formatDocument(view)
    view.focus()
  },
  complete: () => {
    if (!view) return
    view.focus()
    void completion.request(view)
  },
  accept: () => {
    if (view && completion.accept(view)) view.focus()
  },
  dismiss: () => {
    if (view) completion.dismiss(view)
  },
})
</script>

<template><div ref="host" class="code-editor-host" /></template>
