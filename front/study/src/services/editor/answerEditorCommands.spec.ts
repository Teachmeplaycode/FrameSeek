// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  applyEditorCommand, EditorHistory, insertTextSnippet,
  type EditorFormatCommand, type SelectionRange,
} from './answerEditorCommands'

// «» marks a caret, «text» a selection. Keep expected offsets visible in fixtures.
function range(marked: string): SelectionRange {
  const start = marked.indexOf('«')
  const end = marked.indexOf('»') - 1
  if (start < 0 || end < start) throw new Error(marked)
  return { text: marked.replace('«', '').replace('»', ''), start, end }
}

function check(command: EditorFormatCommand, before: string, after: string) {
  expect(applyEditorCommand(Object.freeze(range(before)), command)).toEqual(range(after))
}

describe('insertTextSnippet', () => {
  it('keeps the insertion point between paired delimiters or after a literal', () => {
    expect(insertTextSnippet(range('«»末'), '$\\frac{', '}{}$')).toEqual(range('$\\frac{«»}{}$末'))
    expect(insertTextSnippet(range('🌱«»'), '≤')).toEqual(range('🌱≤«»'))
    expect(insertTextSnippet(range('a«»b'), '', ')')).toEqual(range('a«»)b'))
  })

  it('preserves selected text and lands after the complete snippet', () => {
    expect(insertTextSnippet(range('甲«x\ny»乙'), '$', '$')).toEqual(range('甲$x\ny$«»乙'))
    expect(insertTextSnippet(range('«x»'), 'π')).toEqual(range('πx«»'))
  })
})

describe.each([
  ['bold', '**'], ['italic', '*'], ['inlineCode', '`'], ['inlineMath', '$'],
] as const)('%s', (command, marker) => {
  it('places an empty caret inside the new pair', () => {
    for (const input of ['«»', '«»末', '左«»右', '🌟«»']) {
      check(command, input, input.replace('«»', () => marker + '«»' + marker))
    }
  })

  it('toggles with markers outside or inside a nonempty selection', () => {
    for (const content of ['x', '🌟\n第二行']) {
      const plain = '左«' + content + '»右'
      const formatted = '左' + marker + '«' + content + '»' + marker + '右'
      check(command, plain, formatted)
      check(command, formatted, plain)
      check(command, '左«' + marker + content + marker + '»右', plain)
      check(command, marker + '«' + content + '»' + marker, '«' + content + '»')
    }
  })

  it('does not strip an unmatched delimiter', () => {
    check(command, '«x»' + marker, marker + '«x»' + marker + marker)
  })
})

it('distinguishes italic and bold in nested markup', () => {
  check('italic', '**«x»**', '***«x»***')
  check('italic', '***«x»***', '**«x»**')
  check('italic', '«**x**»', '*«**x**»*')
  check('bold', '***«x»***', '*«x»*')
  check('bold', '*«x»*', '***«x»***')
})

describe.each([['blockMath', '$$'], ['codeBlock', '```']] as const)('%s', (command, fence) => {
  it('starts on an editable line, including at document boundaries', () => {
    const block = fence + '\n«»\n' + fence
    check(command, '«»', block)
    check(command, '«»右', block + '\n\n右')
    check(command, '左«»', '左\n\n' + block)
    check(command, '左«»右', '左\n\n' + block + '\n\n右')
  })

  it('keeps the body selected and reuses existing paragraph breaks', () => {
    check(command, '«x»', fence + '\n«x»\n' + fence)
    check(command, '前\n«a\nb»\n\n后', '前\n\n' + fence + '\n«a\nb»\n' + fence + '\n\n后')
  })
})

it('inserts a two-column table with the first cell ready for typing', () => {
  const table = '| 项目 | 内容 |\n| --- | --- |\n| «» |  |'
  check('table', '«»', table)
  check('table', 'a«b»c', 'a\n\n' + table + '\n\nc')
  check('table', 'a\n\n«b\nc»', 'a\n\n' + table)
})

it('creates a rule with the caret at the beginning of the following line', () => {
  check('rule', '«»', '---\n«»')
  check('rule', 'a«»', 'a\n\n---\n«»')
  check('rule', 'a«b»c', 'a\n\n---\n«»\nc')
  check('rule', '«b\nc»\n\n后', '---\n«»\n后')
})

describe.each([
  ['heading', '### '], ['quote', '> '], ['bulletList', '- '], ['orderedList', '1. '],
] as const)('%s', (command, prefix) => {
  const second = command === 'orderedList' ? '2. ' : prefix
  it('toggles the current line without moving the caret relative to its content', () => {
    check(command, '«»', prefix + '«»')
    check(command, '\n左«»右', '\n' + prefix + '左«»右')
    check(command, prefix + '左«»右', '左«»右')
    check(command, '«abc»', prefix + '«abc»')
    check(command, '«' + prefix + 'abc»', '«abc»')
  })

  it('preserves the two partial endpoints, ignoring empty lines', () => {
    const plain = '前\na«bc\n\nde»f\n后'
    const formatted = '前\n' + prefix + 'a«bc\n\n' + second + 'de»f\n后'
    check(command, plain, formatted)
    check(command, formatted, plain)
  })

  it('excludes the next line when selection ends at its start', () => {
    check(command, '«x\n»y', prefix + '«x\n»y')
    check(command, prefix + '«x\n»y', '«x\n»y')
  })

  it('normalizes partially marked lines without doubling a prefix', () => {
    check(command, '«' + prefix + 'a\nb»', prefix + '«a\n' + second + 'b»')
  })
})

it('toggles headings and quotes even at end of line', () => {
  check('heading', '标题«»', '### 标题«»')
  check('quote', '> 引用«»', '引用«»')
})

it('creates list items at end of line and directly on empty lines', () => {
  check('bulletList', '内容«»\n后', '内容\n- «»\n后')
  check('bulletList', '- 内容\n«»', '- 内容\n- «»')
  check('orderedList', '首行«»', '首行\n1. «»')
  check('orderedList', '9. 上一项\n«»\n下', '9. 上一项\n1. «»\n下')
  check('orderedList', '3.14«»', '3.14\n1. «»')
  for (const line of ['9. 项', '9、项', '9) 项']) {
    check('orderedList', line + '«»', line + '\n10. «»')
    check('orderedList', '2. 首\n' + line + '\n说明«»', '2. 首\n' + line + '\n说明\n10. «»')
  }
})

it('renumbers mixed lines and strips different existing numbering styles', () => {
  check('orderedList', '«a\n7) b\nc»', '1. «a\n2. b\n3. c»')
  check('orderedList', '«1. a\n20、b\n30) c»', '«a\nb\nc»')
})

describe('indentation', () => {
  it('moves both endpoints over two spaces per line, including blank lines', () => {
    const plain = 'a\n🌱«x\n\ny»z\n后'
    const indented = 'a\n  🌱«x\n  \n  y»z\n后'
    check('indent', plain, indented)
    check('outdent', indented, plain)
    check('indent', '«a\n»b', '  «a\n»b')
    check('outdent', '  «a\n»  b', '«a\n»  b')
    check('indent', '«x»', '  «x»')
    check('outdent', '  «x»', '«x»')
  })

  it('clamps endpoints inside removed spaces and leaves other text intact', () => {
    check('indent', '«»', '  «»')
    check('indent', 'a«»b', '  a«»b')
    check('outdent', ' «» x', '«»x')
    check('outdent', '   x«»', ' x«»')
    check('outdent', '« x\n » y', '«x\n»y')
    check('outdent', '«»x', '«»x')
  })
})

describe('EditorHistory', () => {
  it('merges consecutive typing using the most recent time, preserving the initial snapshot', () => {
    const history = new EditorHistory(range('«»'))
    expect(history.undo()).toBeNull()
    expect(history.redo()).toBeNull()
    history.record(range('a«»'), { now: 0 })
    history.record(range('ab«»'), { now: 500 })
    history.record(range('abc«»'), { now: 1000 })
    history.record(range('abcd«»'), { now: 1700 })
    expect(history.canUndo()).toBe(true)
    expect(history.undo()).toEqual(range('abc«»'))
    expect(history.undo()).toEqual(range('«»'))
    expect(history.canUndo()).toBe(false)
    expect(history.canRedo()).toBe(true)
    expect(history.redo()).toEqual(range('abc«»'))
    expect(history.redo()).toEqual(range('abcd«»'))
    expect(history.canRedo()).toBe(false)
  })

  it('isolates a forced step on both sides and restores selections', () => {
    const history = new EditorHistory(range('«»'))
    history.record(range('x«»'), { now: 1 })
    history.record(range('xπ«»'), { now: 2, force: true })
    history.record(range('xπy«»'), { now: 3 })
    history.record(range('xπ«y»'))
    history.record(range('xπ**«y»**'), { now: 4, force: true })
    expect(history.undo()).toEqual(range('xπ«y»'))
    expect(history.undo()).toEqual(range('xπ«»'))
    expect(history.undo()).toEqual(range('x«»'))
    expect(history.undo()).toEqual(range('«»'))
  })

  it('starts a new step on a caret jump and discards redo on a new edit', () => {
    const history = new EditorHistory(range('«»'))
    history.record(range('ab«»'), { now: 1 })
    history.record(range('x«»ab'), { now: 2 })
    expect(history.undo()).toEqual(range('ab«»'))
    history.record(range('abc«»'), { now: 3 })
    expect(history.redo()).toBeNull()
    expect(history.undo()).toEqual(range('ab«»'))
  })

  it('bounds history, supports disabling coalescing and resets both directions', () => {
    const history = new EditorHistory(range('«»'), { maxEntries: 3, coalesceMs: 0 })
    for (const value of ['a', 'ab', 'abc']) history.record(range(value + '«»'), { now: 1 })
    expect(history.undo()).toEqual(range('ab«»'))
    expect(history.undo()).toEqual(range('a«»'))
    expect(history.undo()).toBeNull()
    history.redo()
    history.reset(range('新«题»'))
    expect(history.undo()).toBeNull()
    expect(history.redo()).toBeNull()
    history.record(range('新«题»'))
    expect(history.canUndo()).toBe(false)
  })

  it('retains the most recent 100 snapshots by default', () => {
    const history = new EditorHistory(range('«»'))
    for (let i = 1; i <= 105; i++) history.record(range(i + '«»'), { force: true })
    for (let i = 104; i >= 6; i--) expect(history.undo()).toEqual(range(i + '«»'))
    expect(history.undo()).toBeNull()
  })

  it('honors a custom typing window in the middle of a line', () => {
    const history = new EditorHistory(range('a«»z'), { coalesceMs: 50 })
    history.record(range('ab«»z'), { now: 0 })
    history.record(range('abc«»z'), { now: 49 })
    history.record(range('abcd«»z'), { now: 100 })
    expect(history.undo()).toEqual(range('abc«»z'))
    expect(history.undo()).toEqual(range('a«»z'))
  })

  it('does not expose mutable snapshots to the caller', () => {
    const initial = range('«x»')
    const next = range('xx«»')
    const history = new EditorHistory(initial)
    history.record(next)
    initial.text = next.text = 'changed'
    const restored = history.undo()!
    expect(restored).toEqual(range('«x»'))
    restored.start = 1
    expect(history.redo()).toEqual(range('xx«»'))
    expect(history.undo()).toEqual(range('«x»'))
  })
})
