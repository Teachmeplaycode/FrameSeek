import { Fragment, Slice, type Node as DocNode } from 'prosemirror-model'
import { TextSelection, type EditorState } from 'prosemirror-state'
import { closeHistory } from 'prosemirror-history'
import { answerSchema, paragraphs, writeAnswer } from '../questions/mathDocument'
import type { SelectionRange } from './answerEditorCommands'

const paragraph = () => answerSchema.nodes.paragraph!.create()

// The open ends join the two halves of the current paragraph to the slice.
// Even a first/last block gets a real caret position on either side.
export function insertAnswerBlock(state: EditorState, node: DocNode) {
  const { $from, empty } = state.selection
  const tr = closeHistory(state.tr)
  if (empty && $from.parent.isTextblock) {
    const left = $from.before()
    const right = $from.after()
    const atStart = !$from.parentOffset && state.doc.resolve(left).nodeBefore?.isTextblock
    const atEnd = $from.parentOffset === $from.parent.content.size && state.doc.nodeAt(right)?.isTextblock
    // Reuse existing paragraphs at a line break. Keep a caret on both sides
    // when inserting at the outer boundaries of the document.
    if (atStart || atEnd) {
      const pos = atStart ? left : right
      tr.replaceWith(pos, atEnd ? right : left, node)
      return tr.setSelection(TextSelection.create(tr.doc, pos + node.nodeSize + 1))
    }
  }
  return tr.replaceSelection(new Slice(Fragment.from([paragraph(), node, paragraph()]), 1, 1))
}

export function continueAfterBlock(state: EditorState, pos: number, output?: string) {
  const end = pos + 1
  const next = state.doc.nodeAt(end)
  const tr = closeHistory(state.tr)
  let caret = end + 1
  if (output) {
    const content = Fragment.from(paragraphs(output, false))
    const replaceEmpty = next?.isTextblock && !next.content.size
    tr.replaceWith(end, end + (replaceEmpty ? next.nodeSize : 0), content)
    caret = end + content.size - 1
  } else if (!next?.isTextblock) tr.insert(end, paragraph())
  return tr.setSelection(TextSelection.create(tr.doc, caret)).scrollIntoView()
}

// Existing Markdown format commands operate in UTF-16 coordinates. Apply one
// to just the selected run of prose, without flattening live code or pictures.
export function formatProse(state: EditorState, apply: (range: SelectionRange) => SelectionRange) {
  const { $from, $to } = state.selection
  if (!$from.parent.isTextblock || !$to.parent.isTextblock) return
  const from = $from.before()
  const to = $to.after()
  const section = state.doc.content.cut(from, to)
  if (section.content.some(node => !node.isTextblock)) return
  const text = writeAnswer(section)
  const start = $from.pos - from - 1
  const end = $to.pos - from - 1 - ($to.index(0) - $from.index(0))
  const next = apply({ text, start, end })
  const lines = paragraphs(next.text, false)
  const tr = closeHistory(state.tr).replaceWith(from, to, lines)
  const position = (n: number) => from + n + next.text.slice(0, n).split('\n').length
  return tr.setSelection(TextSelection.create(tr.doc, position(next.start), position(next.end))).scrollIntoView()
}
