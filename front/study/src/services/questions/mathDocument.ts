import { Fragment, Schema, type Node as DocNode } from 'prosemirror-model'
import { editableCalculations, formatCalculation, photoOffset, PHOTO_LINE } from '../editor/answerBlocks'
import { studyMathParts } from './mathText'

export const answerSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*', toDOM: () => ['p', 0] },
    text: { group: 'inline' },
    math: {
      inline: true, group: 'inline', atom: true,
      attrs: { latex: {}, display: { default: false } },
      toDOM: node => ['span', {}, formatLeaf(node)],
    },
    calculation: {
      group: 'block', atom: true, isolating: true,
      attrs: { lang: {}, code: {}, raw: { default: '' } },
      toDOM: node => ['pre', {}, formatLeaf(node)],
    },
    photo: {
      group: 'block', atom: true, isolating: true,
      attrs: { src: {} },
      toDOM: () => ['p', {}, PHOTO_LINE],
    },
  },
})

function formatLeaf(node: DocNode) {
  if (node.type === answerSchema.nodes.photo) return PHOTO_LINE
  if (node.type === answerSchema.nodes.calculation) return node.attrs.raw || formatCalculation(node.attrs.code, node.attrs.lang)
  const latex = node.attrs.latex as string
  if (!latex) return ''
  return node.attrs.display ? '\\[' + latex + '\\]' : '\\(' + latex + '\\)'
}

export function paragraphs(value: string, math: boolean) {
  const blocks: DocNode[] = []
  let line: DocNode[] = []
  const parts = math ? studyMathParts(value, false, false) : [{ type: 'text' as const, text: value }]
  for (const part of parts) {
    if (part.type === 'math') {
      line.push(answerSchema.nodes.math!.create({ latex: part.text, display: part.display === true }))
      continue
    }
    for (const [i, text] of part.text.split('\n').entries()) {
      if (i > 0) {
        blocks.push(answerSchema.nodes.paragraph!.create(null, line))
        line = []
      }
      if (text) line.push(answerSchema.text(text))
    }
  }
  blocks.push(answerSchema.nodes.paragraph!.create(null, line))
  return blocks
}

export function readAnswer(value: string, math = true, image = '') {
  const text = value.replace(/\r\n?/g, '\n')
  const parts = editableCalculations(text).map(({ start, end, lang, code }) => ({
    start, end, node: answerSchema.nodes.calculation!.create({ lang, code, raw: text.slice(start, end) }),
  }))
  const photo = image ? photoOffset(text) : -1
  if (photo >= 0) {
    parts.push({ start: photo, end: photo + PHOTO_LINE.length, node: answerSchema.nodes.photo!.create({ src: image }) })
    parts.sort((a, b) => a.start - b.start)
  }
  let cursor = 0
  const blocks: DocNode[] = []
  for (const { start, end, node } of parts) {
    if (cursor < start) blocks.push(...paragraphs(text.slice(cursor, start - 1), math))
    blocks.push(node)
    cursor = end + 1
  }
  if (cursor <= text.length) blocks.push(...paragraphs(text.slice(cursor), math))
  // Older drafts kept a standalone photo after the answer.
  if (image && photo < 0) blocks.push(answerSchema.nodes.photo!.create({ src: image }))
  return answerSchema.topNodeType.create(null, blocks)
}

export function writeAnswer(content: Fragment) {
  return content.textBetween(0, content.size, '\n', formatLeaf)
}

export function answerPhoto(doc: DocNode) {
  let image = ''
  doc.forEach(node => { if (node.type === answerSchema.nodes.photo) image = node.attrs.src })
  return image
}

// Keep a map from persisted-text offsets to ProseMirror positions. A paragraph break has
// different widths in the two models, and an existing formula occupies just one editor unit.
export function typesetEnteredMath(state: import('prosemirror-state').EditorState) {
  const literal: { start: number; end: number; pos: number }[] = []
  let source = ''
  state.doc.forEach((paragraph, pos, index) => {
    if (index) source += '\n'
    paragraph.forEach((child, offset) => {
      if (child.isText) {
        const start = source.length
        source += child.text
        literal.push({ start, end: source.length, pos: pos + 1 + offset })
      } else {
        source += formatLeaf(child)
      }
    })
  })
  const tr = state.tr
  if (!/\$|\\\\[)\]]/.test(source)) return tr
  const parts = studyMathParts(source, false, false)
  for (const part of parts.reverse()) {
    if (part.type !== 'math') continue
    const first = literal.find(span => span.start <= part.start && part.start < span.end)
    const last = literal.find(span => span.start < part.end && part.end <= span.end)
    if (!first || !last) continue
    const from = first.pos + part.start - first.start
    const to = last.pos + part.end - last.start
    let hasAtom = false
    state.doc.nodesBetween(from, to, node => { if (node.isLeaf && !node.isText) hasAtom = true })
    if (!hasAtom) tr.replaceWith(from, to, answerSchema.nodes.math!.create({ latex: part.text, display: part.display === true }))
  }
  return tr
}
