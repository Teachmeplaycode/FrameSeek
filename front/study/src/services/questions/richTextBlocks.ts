import { fencedBlocks } from '../parser/markdownFences'

export type RichBlock =
  | { kind: 'text'; text: string }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'table'; headers: string[]; rows: string[][] }

const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
    } else if (trimmed[i] === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += trimmed[i]
    }
  }
  cells.push(current.trim())
  return cells
}

function isTableRowLine(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.includes('|') && splitTableRow(trimmed).length >= 2
}

function parsePlainAndTables(segment: string): RichBlock[] {
  const lines = segment.split('\n')
  const blocks: RichBlock[] = []
  let textBuf: string[] = []

  const flushText = () => {
    if (!textBuf.length) return
    const joined = textBuf.join('\n')
    if (joined.trim()) blocks.push({ kind: 'text', text: joined })
    textBuf = []
  }

  let idx = 0
  while (idx < lines.length) {
    if (
      idx + 1 < lines.length
      && isTableRowLine(lines[idx])
      && TABLE_SEP_RE.test(lines[idx + 1])
    ) {
      const headers = splitTableRow(lines[idx])
      const sepCols = splitTableRow(lines[idx + 1]).length
      if (headers.length >= 2 && sepCols >= 2) {
        flushText()
        const colCount = Math.max(headers.length, sepCols)
        const paddedHeaders = [...headers, ...Array.from({ length: colCount - headers.length }, () => '')]
        const rows: string[][] = []
        idx += 2
        while (idx < lines.length && isTableRowLine(lines[idx])) {
          const cells = splitTableRow(lines[idx])
          rows.push([...cells.slice(0, colCount), ...Array.from({ length: Math.max(0, colCount - cells.length) }, () => '')])
          idx += 1
        }
        blocks.push({ kind: 'table', headers: paddedHeaders, rows })
        continue
      }
    }
    textBuf.push(lines[idx])
    idx += 1
  }
  flushText()
  return blocks
}

/** Check quickly whether text contains a Markdown table or fenced code block that needs block rendering. */
export function hasRichMarkdownBlocks(text: string): boolean {
  if (!text) return false
  if (/^[ \t]*(?:```|~~~)/m.test(text) && fencedBlocks(text).length) return true
  if (text.includes('|') && /\n\s*\|?\s*:?-{2,}:?\s*\|/.test(text)) return true
  return false
}

/** Parse fenced code blocks and GFM Markdown tables while preserving prose segments for KaTeX rendering. */
export function parseRichTextBlocks(text: string): RichBlock[] {
  if (!text) return []
  const blocks: RichBlock[] = []
  let cursor = 0
  for (const { start, end, code, language } of fencedBlocks(text)) {
    if (start > cursor) blocks.push(...parsePlainAndTables(text.slice(cursor, start)))
    blocks.push({ kind: 'code', language, code })
    cursor = end
  }
  if (cursor < text.length) {
    blocks.push(...parsePlainAndTables(text.slice(cursor)))
  }
  return blocks
}

const CODE_LINE_STRONG_RE = /^(?:\s*(?:cobegin|coend|begin|end\b|PROCESS\b|procedure\b|function\b|var\b|const\b|type\b|repeat\b|until\b|while\b|for\b|if\b|else\b|elif\b|switch\b|case\b|return\b|def\b|class\b|struct\b|typedef\b|public\b|private\b|static\b|void\b|int\b|float\b|double\b|char\b|bool\b|import\b|from\b|#include\b|#define\b)|.*\b(?:Semaphore|mutex|signal|wait)\b.*|.*:=.*|.*\b[PV]\s*\([^)]+\).*|.*;\s*$|.*[{}]\s*$)/i
const CODE_LINE_CONT_RE = /^(?:\s*[A-Za-z_][A-Za-z0-9_]*\s*\([^)]*\)\s*;?\s*|\s*(?:read|write|print|printf|scanf|cin|cout|push|pop)\b.*|\s*\/\/.*|\s*\/\*.*|\s*\*.*|\s*--.*|\s*[A-Za-z_][A-Za-z0-9_\[\].]*\s*(?:=|\+=|-=)\s*.*)$/i
const PROSE_CUE_END_RE = /[：:？?。！!]$/

function isCodeLikeLine(line: string): { strong: boolean; ok: boolean } {
  const trimmed = line.trim()
  if (!trimmed) return { strong: false, ok: false }
  if (trimmed.startsWith('|') || trimmed.startsWith('```')) return { strong: false, ok: false }
  if (PROSE_CUE_END_RE.test(trimmed) && /[\u4e00-\u9fff]{3,}/.test(trimmed)) return { strong: false, ok: false }
  // Mostly Chinese prose sentences are not code
  const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length
  if (cjkCount >= 6 && !/[:=();{}]|\/\/|\/\*/.test(trimmed)) return { strong: false, ok: false }
  if (CODE_LINE_STRONG_RE.test(trimmed)) return { strong: true, ok: true }
  if (CODE_LINE_CONT_RE.test(trimmed)) return { strong: false, ok: true }
  return { strong: false, ok: false }
}

/** Auto-wrap contiguous multi-line pseudocode / program blocks (>= 4 lines) in ``` fences without altering prose. */
export function wrapCodeBlocksInText(text: string): string {
  if (!text || fencedBlocks(text).length || !text.includes('\n')) return text
  const lines = text.split('\n')
  const out: string[] = []
  let idx = 0
  let changed = false

  while (idx < lines.length) {
    const startCheck = isCodeLikeLine(lines[idx])
    if (!startCheck.ok) {
      out.push(lines[idx])
      idx += 1
      continue
    }
    let end = idx
    let codeCount = 0
    let strongCount = 0
    let lastCodeIdx = idx
    while (end < lines.length) {
      const trimmed = lines[end].trim()
      if (!trimmed) {
        // Allow a single blank line inside a code block if the following line is also code
        if (end + 1 < lines.length && isCodeLikeLine(lines[end + 1]).ok) {
          end += 1
          continue
        }
        break
      }
      const check = isCodeLikeLine(lines[end])
      if (!check.ok) break
      codeCount += 1
      if (check.strong) strongCount += 1
      lastCodeIdx = end
      end += 1
    }
    if (codeCount >= 4 && strongCount >= 2) {
      out.push('```text')
      for (let k = idx; k <= lastCodeIdx; k += 1) {
        out.push(lines[k])
      }
      out.push('```')
      idx = lastCodeIdx + 1
      changed = true
    } else {
      out.push(lines[idx])
      idx += 1
    }
  }
  return changed ? out.join('\n') : text
}

const FLAT_HEADER_RE = /^[\u4e00-\u9fffA-Za-z0-9()（）/_·-]{1,14}$/
const FLAT_DATA_CELL_RE = /^(?:[+-]?\d+(?:\.\d+)?(?:\s*\/\s*\d+)?%?|P\d+|J\d+|T\d+|[A-Za-z]\d*|—|-|无|是|否)$/

function isFlatTableHeaderLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || !FLAT_HEADER_RE.test(trimmed)) return false
  if (FLAT_DATA_CELL_RE.test(trimmed)) return false
  if (/^\d+[.、)）]|^[（(]\d+[)）]|^[A-H][.、]/.test(trimmed)) return false
  return /[\u4e00-\u9fffA-Za-z]/.test(trimmed)
}

function isFlatTableDataLine(line: string): boolean {
  const trimmed = line.trim()
  return Boolean(trimmed) && FLAT_DATA_CELL_RE.test(trimmed)
}

/** Reconstruct legacy flattened single-cell-per-line numeric tables (from older Word imports) back into GFM Markdown tables. */
export function reconstructFlattenedTables(text: string): string {
  if (!text || text.includes('| --- |') || fencedBlocks(text).length || !text.includes('\n')) return text
  const rawLines = text.split('\n')
  const out: string[] = []
  let idx = 0
  let changed = false

  while (idx < rawLines.length) {
    // Collect a run of non-empty lines (skipping blank lines between cells if mammoth inserted double newlines)
    if (!isFlatTableHeaderLine(rawLines[idx])) {
      out.push(rawLines[idx])
      idx += 1
      continue
    }

    // Scan consecutive header lines (allowing single blank line between cells from legacy mammoth output)
    const headerIndices: number[] = []
    let cursor = idx
    while (cursor < rawLines.length && headerIndices.length < 10) {
      if (!rawLines[cursor].trim()) {
        if (cursor + 1 < rawLines.length && isFlatTableHeaderLine(rawLines[cursor + 1])) {
          cursor += 1
          continue
        }
        break
      }
      if (!isFlatTableHeaderLine(rawLines[cursor])) break
      headerIndices.push(cursor)
      cursor += 1
    }

    const colCount = headerIndices.length
    if (colCount < 2 || colCount > 8) {
      out.push(rawLines[idx])
      idx += 1
      continue
    }

    // Advance past optional blank separator line before data cells
    while (cursor < rawLines.length && !rawLines[cursor].trim()) cursor += 1

    const dataIndices: number[] = []
    let dataCursor = cursor
    while (dataCursor < rawLines.length) {
      if (!rawLines[dataCursor].trim()) {
        if (dataCursor + 1 < rawLines.length && isFlatTableDataLine(rawLines[dataCursor + 1])) {
          dataCursor += 1
          continue
        }
        break
      }
      if (!isFlatTableDataLine(rawLines[dataCursor])) break
      dataIndices.push(dataCursor)
      dataCursor += 1
    }

    const rowCount = Math.floor(dataIndices.length / colCount)
    if (rowCount >= 2 && dataIndices.length === rowCount * colCount) {
      const headers = headerIndices.map((i) => rawLines[i].trim().replace(/\|/g, '\\|'))
      out.push(`| ${headers.join(' | ')} |`)
      out.push(`| ${headers.map(() => '---').join(' | ')} |`)
      for (let r = 0; r < rowCount; r += 1) {
        const rowCells = dataIndices
          .slice(r * colCount, (r + 1) * colCount)
          .map((i) => rawLines[i].trim().replace(/\|/g, '\\|'))
        out.push(`| ${rowCells.join(' | ')} |`)
      }
      idx = dataIndices[dataIndices.length - 1] + 1
      changed = true
      continue
    }

    out.push(rawLines[idx])
    idx += 1
  }

  return changed ? out.join('\n') : text
}

/** Normalize rich question text (stem/answer/explanation): reconstruct flattened tables & wrap multi-line pseudocode blocks. */
export function normalizeRichQuestionText(text: string): string {
  if (!text) return text
  const withTables = reconstructFlattenedTables(text)
  return wrapCodeBlocksInText(withTables)
}
