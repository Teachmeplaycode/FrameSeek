// Load the Word-specific readers together only when a DOCX is opened.
export { convertDocxMath } from './docxMath'
export { applyDocumentTextEdits } from './documentTextEdits'

/** The Word reader is the largest part of an import: fetched ahead, while a file is being chosen. */
export const warmDocx = () => import('mammoth')

type MammothNode = {
  type?: string
  value?: string
  isUnderline?: boolean
  colSpan?: number
  rowSpan?: number
  children?: MammothNode[]
}

const UNDERLINED_SPACE_SEG_RE = /(?:[ \t\u00a0\u2000-\u200a\u3000]{2,}|[\t\u3000])/g

function escapeMarkdownCell(text: string): string {
  return text.trim().replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|')
}

type WordCell = {
  text: string
  image?: boolean
  nested?: boolean
  colSpan?: number
  rowSpan?: number
}

const NUMBER_LABEL = /^(?:第\s*\d+\s*题[.、:]?|\d+\s*[.、:)])$/
const QUESTION_START = /^(?:第\s*\d+\s*题|\d+\s*(?:[.:](?!\d)|[、)]))\s*\S/
const ANSWER_LINE = /^(?:参考答案|正确答案|标准答案|答案|答|解|解析|answer|solution)\s*[:：]/im

// A layout cell can contain a whole question, including another data table.
// Only infer a number column from the first row, never from individual data values.
export function isWordLayout(rows: WordCell[][]) {
  if (rows.every(row => row.length <= 1 && (row[0]?.colSpan ?? 1) === 1)) return true
  const cells = rows.flat()
  if (cells.some(cell => cell.nested || ANSWER_LINE.test(cell.text))) return true
  const first = rows[0]?.[0]?.text.trim().normalize('NFKC') ?? ''
  if (QUESTION_START.test(first) || NUMBER_LABEL.test(first)) return true
  const labels = new Set(cells.map(cell => cell.text.trim().normalize('NFKC').match(/^([A-H])\s*[.、]/i)?.[1].toUpperCase()))
  return labels.has('A') && labels.has('B')
}

export function htmlTableRows(table: HTMLTableElement, readCell = (cell: HTMLTableCellElement) => cell.textContent ?? '') {
  return Array.from(table.rows, row => Array.from(row.cells, cell => ({
    text: readCell(cell),
    image: Boolean(cell.querySelector('img')),
    nested: Boolean(cell.querySelector('table')),
    colSpan: cell.colSpan,
    rowSpan: cell.rowSpan || table.rows.length - row.rowIndex,
  })))
}

export function formatWordTable(rows: WordCell[][]): string {
  if (!rows.length) return ''
  if (isWordLayout(rows)) {
    return rows.map(row => {
      const lines = row.map(cell => cell.text.trim()).filter(Boolean)
      if (lines.length === 2 && NUMBER_LABEL.test(lines[0].normalize('NFKC')) && !ANSWER_LINE.test(lines[1].split('\n')[0])) {
        return lines.join(' ')
      }
      return lines.join('\n')
    }).filter(Boolean).join('\n')
  }

  // Both Mammoth and HTML omit vertical continuations. Reinsert covered
  // columns and keep an image-only row in its original position.
  const occupiedUntil: number[] = []
  let width = 0
  const grid = rows.map((row, index) => {
    const values: string[] = []
    for (const cell of row) {
      while (occupiedUntil[values.length] > index) values.push('')
      const span = Math.min(63, Math.max(1, cell.colSpan || 1))
      for (let i = 0; i < span; i++) {
        occupiedUntil[values.length] = index + (cell.rowSpan || 1)
        values.push(i ? '' : cell.text.trim() || (cell.image ? '〔题图〕' : ''))
      }
    }
    width = Math.max(width, values.length)
    return values
  })
  if (!grid.some(row => row.some(Boolean))) return ''
  const lines = grid.map(row => '| ' + Array.from({ length: width }, (_, i) => escapeMarkdownCell(row[i] ?? '')).join(' | ') + ' |')
  lines.splice(1, 0, '| ' + Array(width).fill('---').join(' | ') + ' |')
  return lines.join('\n')
}

function containsImage(node: MammothNode): boolean {
  return node.type === 'image' || Boolean(node.children?.some(containsImage))
}

function formatMammothTable(table: MammothNode): string {
  const rows = (table.children ?? []).filter(row => row.type === 'tableRow').map(row =>
    (row.children ?? []).filter(cell => cell.type === 'tableCell').map(cell => ({
      text: (cell.children ?? []).map(child => collectMammothText(child, { prevBlank: false }).trim()).filter(Boolean).join('\n'),
      image: containsImage(cell),
      nested: cell.children?.some(child => child.type === 'table'),
      colSpan: cell.colSpan,
      rowSpan: cell.rowSpan,
    })))
  const text = formatWordTable(rows)
  return text ? text + '\n\n' : ''
}

function collectMammothText(node: MammothNode, state: { prevBlank: boolean }): string {
  if (node.type === 'table') {
    state.prevBlank = false
    return formatMammothTable(node)
  }
  if (node.type === 'run') {
    const raw = (node.children ?? []).map((child) => {
      if (child.type === 'text') return child.value ?? ''
      if (child.type === 'tab') return '\t'
      if (child.type === 'lineBreak' || child.type === 'break') return '\n'
      return ''
    }).join('')
    if (!raw) return ''
    if (node.isUnderline && !raw.trim()) {
      if (state.prevBlank) return ''
      state.prevBlank = true
      return '______'
    }
    if (node.isUnderline && UNDERLINED_SPACE_SEG_RE.test(raw)) {
      UNDERLINED_SPACE_SEG_RE.lastIndex = 0
      let replaced = raw.replace(UNDERLINED_SPACE_SEG_RE, '______')
      if (state.prevBlank && replaced.startsWith('______')) replaced = replaced.slice('______'.length)
      state.prevBlank = replaced.endsWith('______')
      return replaced
    }
    state.prevBlank = false
    return raw
  }
  if (node.type === 'text') {
    state.prevBlank = false
    return node.value ?? ''
  }
  if (node.type === 'tab') {
    state.prevBlank = false
    return '\t'
  }
  if (node.type === 'lineBreak' || node.type === 'break') {
    state.prevBlank = false
    return '\n'
  }
  if (node.type === 'paragraph') {
    state.prevBlank = false
    const inner = (node.children ?? []).map((child) => collectMammothText(child, state)).join('')
    state.prevBlank = false
    return `${inner}\n\n`
  }
  return (node.children ?? []).map((child) => collectMammothText(child, state)).join('')
}

export async function extractDocxRawTextPreservingBlanks(arrayBuffer: ArrayBuffer): Promise<string> {
  const { default: mammoth } = await import('mammoth')
  let extracted: string | null = null
  try {
    await mammoth.convertToHtml({ arrayBuffer }, {
      transformDocument: ((doc: MammothNode) => {
        extracted = collectMammothText(doc, { prevBlank: false })
        return { ...doc, children: [] }
      }) as never,
      includeEmbeddedStyleMap: false,
      externalFileAccess: false,
    })
  } catch {
    extracted = null
  }
  if (extracted !== null) return extracted
  const result = await mammoth.extractRawText({ arrayBuffer })
  return result.value
}
