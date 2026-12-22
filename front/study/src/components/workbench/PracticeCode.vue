<script setup lang="ts">
import { EditorState, Compartment, Transaction, type Extension } from '@codemirror/state'
import { EditorView, highlightActiveLine, keymap, lineNumbers, placeholder } from '@codemirror/view'
import { bracketMatching, defaultHighlightStyle, syntaxHighlighting, indentOnInput, indentUnit } from '@codemirror/language'
import { clearSnippet, closeBrackets, closeBracketsKeymap, closeCompletion, startCompletion } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { localCompletions } from '../../services/editor/codeCompletion'

const props = defineProps<{ name: string; locked: boolean; value: string; peers?: string; calculator?: boolean; inline?: boolean; fits?: (code: string) => boolean }>()
const emit = defineEmits<{ change: [text: string]; run: []; leave: [] }>()
const host = ref<HTMLElement>()
const tooLong = ref(false)
const mode = new Compartment()
const syntax = new Compartment()
const readOnly = () => [EditorState.readOnly.of(props.locked), EditorView.editable.of(!props.locked)]
let view: EditorView | undefined

async function language(): Promise<Extension> {
  switch (props.name.toLowerCase().split('.').pop()) {
    case 'xml': return (await import('@codemirror/lang-xml')).xml()
    case 'java': return (await import('@codemirror/lang-java')).java()
    case 'sql': return (await import('@codemirror/lang-sql')).sql()
    case 'py': return (await import('@codemirror/lang-python')).python()
    case 'js': return (await import('@codemirror/lang-javascript')).javascript()
    case 'cpp': case 'c': return (await import('@codemirror/lang-cpp')).cpp()
    default: return []
  }
}

onMounted(() => {
  view = new EditorView({ parent: host.value, state: EditorState.create({
    doc: props.value,
    extensions: [
      lineNumbers(), history(), highlightActiveLine(), indentOnInput(), bracketMatching(), closeBrackets(),
      ...(props.calculator ? [EditorView.lineWrapping] : []),
      ...(props.inline ? [placeholder('在这里写代码，或点「示例」试算')] : []),
      localCompletions(props.name, () => props.peers ?? ''),
      indentUnit.of(/\.(py|java|cpp)$/.test(props.name) ? '    ' : '  '), EditorState.tabSize.of(4), mode.of(readOnly()), syntax.of([]),
      keymap.of([{ key: 'Escape', run: () => {
        if (!props.inline || props.locked) return false
        emit('leave')
        return true
      } }, { key: 'Mod-Enter', run: () => {
        if (!props.calculator || props.locked) return false
        emit('run')
        return true
      } }]),
      syntaxHighlighting(defaultHighlightStyle),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
      EditorState.transactionFilter.of(tr => {
        if (!tr.docChanged) return tr
        tooLong.value = (tr.newDoc.length > 24_000 && tr.newDoc.length >= tr.startState.doc.length)
          || (props.fits ? !props.fits(tr.newDoc.toString()) : false)
        return tooLong.value ? [] : tr
      }),
      EditorView.contentAttributes.of({ 'aria-label': props.name, spellcheck: 'false', autocapitalize: 'off' }),
      EditorView.updateListener.of(update => {
        if (update.docChanged && update.state.doc.toString() !== props.value) emit('change', update.state.doc.toString())
      }),
    ],
  }) })
  void language().then(ext => view?.dispatch({ effects: syntax.reconfigure(ext) })).catch(() => { /* keep plain editing */ })
})

watch(() => props.locked, () => {
  if (view && props.locked) closeCompletion(view)
  view?.dispatch({ effects: mode.reconfigure(readOnly()) })
})
watch(() => props.value, value => {
  if (view && view.state.doc.toString() !== value) {
    tooLong.value = false
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value },
      annotations: Transaction.addToHistory.of(false), filter: false })
  }
})
onBeforeUnmount(() => { view?.destroy(); view = undefined })
defineExpose({
  finishCompletion() {
    if (!view) return
    closeCompletion(view)
    clearSnippet(view)
  },
  suggest() {
    if (!view || props.locked) return
    view.focus()
    startCompletion(view)
  },
  focus() { view?.focus() },
})
</script>

<template>
  <div ref="host" class="practice-code" @keydown.stop />
  <p v-if="tooLong" class="error-line" role="alert">{{ inline ? '本次输入超过作答长度上限，请精简代码或正文。' : '这次输入超过单文件 24,000 字符上限，已保留修改前的内容。' }}</p>
</template>

<style scoped>
.practice-code { background: #fcfdff; color: #202538; font-size: 13px; text-align: left; }
.practice-code :deep(.cm-editor) { height: clamp(300px, 44vh, 510px); }
.practice-code :deep(.cm-editor.cm-focused) { outline: 2px solid var(--blue); outline-offset: -2px; }
.practice-code :deep(.cm-scroller) { font-family: var(--mono); line-height: 1.7; overscroll-behavior: contain; }
.practice-code :deep(.cm-gutters) { color: #858c99; border-right: 1px solid #eaedf1; background: #f5f7fa; min-width: 38px; }
.practice-code :deep(.cm-line) { padding-inline: 12px; }
.practice-code :deep(.cm-content) { padding-block: 12px; }
.practice-code :deep(.cm-activeLine) { background: #ebeff983; }
:root[data-frameseek-theme='dark'] .practice-code { filter: invert(.89) hue-rotate(180deg); }
@media(max-width:650px) { .practice-code :deep(.cm-editor) { height: 310px; } }
</style>
