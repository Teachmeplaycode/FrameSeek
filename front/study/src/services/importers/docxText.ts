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

function formatMammothTable(tableNode: MammothNode): string {
  const rows: string[][] = []
  // Mammoth removes vertical continuation cells. Keep covered columns empty
  // so a later value cannot slide under the wrong heading.
  const occupiedUntil: number[] = []
  let row = 0
  for (const rowNode of tableNode.children ?? []) {
    if (rowNode.type !== 'tableRow') continue
    const cells: string[] = []
    const skipCovered = () => {
      while (occupiedUntil[cells.length] > row) cells.push('')
    }
    for (const cellNode of rowNode.children ?? []) {
      if (cellNode.type !== 'tableCell') continue
      const cellText = (cellNode.children ?? [])
        .map((child) => collectMammothText(child, { prevBlank: false }).trim())
        .filter(Boolean)
        .join(' ')
      skipCovered()
      const width = Math.min(63, Math.max(1, cellNode.colSpan || 1))
      for (let i = 0; i < width; i++) {
        occupiedUntil[cells.length] = row + (cellNode.rowSpan || 1)
        cells.push(i ? '' : cellText)
      }
    }
    row++
    if (cells.some((cell) => cell.trim())) rows.push(cells)
  }
  if (!rows.length) return ''
  // A Word layout grid containing just choice labels loses its images when
  // flattened to text. Keep the labels parseable; bindDocxFigures resolves
  // each picture by its position relative to its own label in the HTML.
  const cells = rows.flat().filter(Boolean)
  if (cells.length >= 2 && cells.every(cell => /^[A-H][.、]$/i.test(cell.normalize('NFKC')))) {
    return cells.join('\n') + '\n\n'
  }
  const colCount = Math.max(...rows.map((row) => row.length))
  if (colCount < 2) {
    return `${rows.flat().filter(Boolean).join('\n\n')}\n\n`
  }
  const padded = rows.map((row) => [...row, ...Array.from({ length: colCount - row.length }, () => '')])
  const header = `| ${padded[0].map(escapeMarkdownCell).join(' | ')} |`
  const separator = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`
  const body = padded.slice(1).map((row) => `| ${row.map(escapeMarkdownCell).join(' | ')} |`)
  return `${[header, separator, ...body].join('\n')}\n\n`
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
