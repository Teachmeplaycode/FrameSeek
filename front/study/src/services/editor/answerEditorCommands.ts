// Offsets follow textarea selectionStart/selectionEnd (UTF-16, end exclusive).
export type SelectionRange = {
  text: string
  start: number
  end: number
}

export type EditorFormatCommand =
  | 'bold'
  | 'italic'
  | 'inlineCode'
  | 'codeBlock'
  | 'heading'
  | 'quote'
  | 'orderedList'
  | 'bulletList'
  | 'inlineMath'
  | 'blockMath'
  | 'table'
  | 'rule'
  | 'indent'
  | 'outdent'

function replace({ text, start, end }: SelectionRange, value: string, offset: number, length = 0): SelectionRange {
  return {
    text: text.slice(0, start) + value + text.slice(end),
    start: start + offset,
    end: start + offset + length,
  }
}

export function insertTextSnippet(state: SelectionRange, before: string, after = ''): SelectionRange {
  const selected = state.text.slice(state.start, state.end)
  const value = before + selected + after
  return replace(state, value, selected ? value.length : before.length)
}

function toggleInline(state: SelectionRange, marker: string): SelectionRange {
  const { text, start, end } = state
  const selected = text.slice(start, end)
  const size = marker.length
  if (!selected) return insertTextSnippet(state, marker, marker)

  // Check runs from each boundary so italic never strips half of bold,
  // and inline code/math leave fenced blocks intact.
  function matches(from: number, step: number, available: number) {
    let count = 0
    while (count < available && text[from + step * count] === marker[0]) count++
    if (marker === '**') return count >= 2
    if (marker === '*') return count % 2 === 1
    return count === 1
  }

  if (selected.length >= size * 2 && matches(start, 1, selected.length) && matches(end - 1, -1, selected.length)) {
    const content = selected.slice(size, -size)
    return replace(state, content, 0, content.length)
  }
  if (matches(start - 1, -1, start) && matches(end, 1, text.length - end)) {
    return replace({ text, start: start - size, end: end + size }, selected, 0, selected.length)
  }
  return replace(state, marker + selected + marker, size, selected.length)
}

const table = '| 项目 | 内容 |\n| --- | --- |\n|  |  |'

function insertBlock(state: SelectionRange, command: 'codeBlock' | 'blockMath' | 'table' | 'rule'): SelectionRange {
  const { text, start, end } = state
  const left = text.slice(0, start)
  const right = text.slice(end)
  const before = !left || left.endsWith('\n\n') ? '' : left.endsWith('\n') ? '\n' : '\n\n'
  const after = !right || right.startsWith('\n\n') ? '' : right.startsWith('\n') ? '\n' : '\n\n'
  if (command === 'rule') {
    const rule = before + '---'
    return replace(state, rule + (right ? after : '\n'), rule.length + 1)
  }
  if (command === 'table') {
    return replace(state, before + table + after, before.length + table.lastIndexOf('\n') + 3)
  }
  const fence = command === 'codeBlock' ? '```' : '$$'
  const body = text.slice(start, end)
  return replace(state, before + fence + '\n' + body + '\n' + fence + after, before.length + fence.length + 1, body.length)
}

const ordered = /^(\d+)(?:[.)](?:[ \t]+|$)|、[ \t]*)/
const prefixes = { heading: '### ', quote: '> ', bulletList: '- ' }
type LineCommand = keyof typeof prefixes | 'orderedList' | 'indent' | 'outdent'

function nextNumber(text: string) {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = ordered.exec(lines[i].trimStart())
    if (match) return Number(match[1]) + 1
  }
  return 1
}

function editLines(state: SelectionRange, command: LineCommand): SelectionRange {
  const { text, start, end } = state
  const first = text.slice(0, start).lastIndexOf('\n') + 1
  // Selecting through a newline does not select the next line's first character.
  const last = end > start && text[end - 1] === '\n' ? end - 1 : end
  const newline = text.indexOf('\n', last)
  const limit = newline < 0 ? text.length : newline
  const lines = text.slice(first, limit).split('\n')
  if (start === end && end === limit && (command === 'bulletList' || command === 'orderedList')) {
    const filled = lines[0].trim() !== ''
    const number = command === 'orderedList' && filled ? nextNumber(text.slice(0, start)) : 1
    const value = (filled ? '\n' : '') + (command === 'bulletList' ? '- ' : number + '. ')
    return insertTextSnippet(state, value)
  }

  const indentation = command === 'indent' || command === 'outdent'
  const prefix = indentation ? '  ' : command === 'orderedList' ? '' : prefixes[command]
  const existing = lines.map(line => {
    if (command === 'indent') return ''
    if (command === 'outdent') return /^ {1,2}/.exec(line)?.[0] ?? ''
    if (command === 'orderedList') return ordered.exec(line)?.[0] ?? ''
    return line.startsWith(prefix) ? prefix : ''
  })
  const skip = (line: string) => !indentation && lines.length > 1 && !line.trim()
  const remove = command === 'outdent' || (command !== 'indent' && lines.every((line, i) => skip(line) || existing[i]))
  let offset = first
  let nextStart = start
  let nextEnd = end
  let number = 1
  const result = lines.map((line, i) => {
    const old = existing[i]
    let added = ''
    if (!remove && !skip(line)) added = command === 'orderedList' ? number++ + '. ' : prefix
    // Map each endpoint independently, clamping positions inside a removed prefix.
    function shift(position: number) {
      return position < offset ? 0 : added.length - Math.min(old.length, position - offset)
    }
    nextStart += shift(start)
    nextEnd += shift(end)
    offset += line.length + 1
    return added + line.slice(old.length)
  })
  return { text: text.slice(0, first) + result.join('\n') + text.slice(limit), start: nextStart, end: nextEnd }
}

export function applyEditorCommand(state: SelectionRange, command: EditorFormatCommand): SelectionRange {
  switch (command) {
    case 'bold': return toggleInline(state, '**')
    case 'italic': return toggleInline(state, '*')
    case 'inlineCode': return toggleInline(state, '`')
    case 'inlineMath': return toggleInline(state, '$')
    case 'codeBlock':
    case 'blockMath':
    case 'table':
    case 'rule': return insertBlock(state, command)
    default: return editLines(state, command)
  }
}

function adjacentTyping(previous: SelectionRange, next: SelectionRange) {
  return previous.start === previous.end && next.start === next.end
    && next.start > previous.start
    && next.text.startsWith(previous.text.slice(0, previous.start))
    && next.text.slice(next.end) === previous.text.slice(previous.end)
}

export class EditorHistory {
  private entries: SelectionRange[]
  private index = 0
  private lastTyping: number | undefined
  private readonly maxEntries: number
  private readonly coalesceMs: number

  constructor(initial: SelectionRange, options: { maxEntries?: number; coalesceMs?: number } = {}) {
    this.entries = [{ ...initial }]
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 100))
    this.coalesceMs = options.coalesceMs ?? 600
  }

  record(next: SelectionRange, options: { force?: boolean; now?: number } = {}): void {
    const current = this.entries[this.index]
    if (next.text === current.text) {
      if (next.start !== current.start || next.end !== current.end || options.force) this.lastTyping = undefined
      this.entries[this.index] = { ...next }
      return
    }
    const now = options.now ?? Date.now()
    const typing = !options.force && adjacentTyping(current, next)
    const merge = typing && this.lastTyping !== undefined && now >= this.lastTyping
      && now - this.lastTyping < this.coalesceMs
    this.lastTyping = typing ? now : undefined
    this.entries.length = this.index + 1
    if (merge) {
      this.entries[this.index] = { ...next }
    } else {
      this.entries.push({ ...next })
      if (this.entries.length > this.maxEntries) this.entries.shift()
      this.index = this.entries.length - 1
    }
  }

  undo(): SelectionRange | null {
    if (!this.canUndo()) return null
    this.lastTyping = undefined
    return { ...this.entries[--this.index] }
  }

  redo(): SelectionRange | null {
    if (!this.canRedo()) return null
    this.lastTyping = undefined
    return { ...this.entries[++this.index] }
  }

  reset(initial: SelectionRange): void {
    this.entries = [{ ...initial }]
    this.index = 0
    this.lastTyping = undefined
  }

  canUndo(): boolean { return this.index > 0 }
  canRedo(): boolean { return this.index < this.entries.length - 1 }
}
