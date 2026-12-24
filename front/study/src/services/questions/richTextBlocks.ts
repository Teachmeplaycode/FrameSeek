import { fencedBlocks } from '../parser/markdownFences'
import { studyMathParts } from './mathText'

export type RichBlock =
  | { kind: 'text'; text: string }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'table'; headers: string[]; rows: string[][] }

const PIPE = /[|｜]/
const TABLE_SEP_RE = /^\s*[|｜]?\s*:?-+:?\s*(?:[|｜]\s*:?-+:?\s*)*[|｜]?\s*$/

function splitTableRow(line: string): string[] {
  if (!PIPE.test(line)) return []
  const trimmed = line.trim()
  const cells: string[] = []
  let current = ''
  // A bar inside a delimited formula belongs to TeX, including the norm command \|.
  for (const part of studyMathParts(trimmed, false, false)) {
    if (part.type === 'math') {
      current += part.source
      continue
    }
    const value = part.source
    for (let i = 0; i < value.length; i += 1) {
      if (value[i] === '\\' && value[i + 1] === '\\') {
        current += '\\\\'
        i += 1
      } else if (value[i] === '\\' && PIPE.test(value[i + 1])) {
        current += value[++i]
      } else if (PIPE.test(value[i])) {
        if (part.start + i > 0) cells.push(current.trim())
        current = ''
      } else {
        current += value[i]
      }
    }
  }
  if (current) cells.push(current.trim())
  // A single column needs explicit borders. A formula or an escaped bar alone is prose.
  return cells.length > 1 || /^[|｜].*[|｜]$/.test(trimmed) ? cells : []
}

function tableHeader(line: string, separator?: string) {
  if (!separator || !PIPE.test(separator) || !TABLE_SEP_RE.test(separator)) return
  const width = splitTableRow(separator).length
  const headers = splitTableRow(line)
  // Some Word exports concatenate the last sentence and the opening border.
  const prefix = headers.length === width + 1 && /(?:[：:。！？!?]|下表(?:所示)?)$/.test(headers[0])
    ? headers.shift() : undefined
  if (width && headers.length === width) return { headers, prefix }
}

function parsePlainAndTables(segment: string): RichBlock[] {
  const lines = segment.split(/\r\n?|\n/)
  const blocks: RichBlock[] = []
  const textBuf: string[] = []
  const flushText = () => {
    const joined = textBuf.join('\n')
    if (joined.trim()) blocks.push({ kind: 'text', text: joined })
    textBuf.length = 0
  }

  let idx = 0
  while (idx < lines.length) {
    const header = tableHeader(lines[idx], lines[idx + 1])
    if (!header) {
      textBuf.push(lines[idx++])
      continue
    }
    if (header.prefix) textBuf.push(header.prefix)
    flushText()
    const rows: string[][] = []
    idx += 2
    while (idx < lines.length && !tableHeader(lines[idx], lines[idx + 1])) {
      const cells = splitTableRow(lines[idx])
      if (!cells.length) break
      rows.push(header.headers.map((_, i) => cells[i] ?? ''))
      idx += 1
    }
    blocks.push({ kind: 'table', headers: header.headers, rows })
  }
  flushText()
  return blocks
}

export function hasRichMarkdownBlocks(text: string): boolean {
  return parseRichTextBlocks(text).some(block => block.kind !== 'text')
}

/** Parse fenced code blocks and GFM Markdown tables while preserving prose segments for KaTeX rendering. */
export function parseRichTextBlocks(text: string): RichBlock[] {
  if (!text) return []
  if (!/[|｜]|`{3}|~{3}/.test(text)) return [{ kind: 'text', text }]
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
  if (/^[|｜]/.test(trimmed) || trimmed.startsWith('```')) return { strong: false, ok: false }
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
  const hasTable = PIPE.test(text) && hasRichMarkdownBlocks(text)
  const checkLine = (line: string) => hasTable && PIPE.test(line)
    ? { strong: false, ok: false } : isCodeLikeLine(line)
  const out: string[] = []
  let idx = 0
  let changed = false

  while (idx < lines.length) {
    const startCheck = checkLine(lines[idx])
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
        if (end + 1 < lines.length && checkLine(lines[end + 1]).ok) {
          end += 1
          continue
        }
        break
      }
      const check = checkLine(lines[end])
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

// Text alone gives no row boundaries. Require a recognizable comparison schema
// before accepting short phrases, never infer a width just from divisibility.
const COMPARISON_SUBJECT = /^(?:(?:OSI|网络)?层(?:次|号|名|名称)?|层次名称|层次结构|名称|(?:调度|进程调度|作业调度)?算法(?:名称)?|(?:网络|传输层)?协议(?:名称)?|类型|方式|(?:对比|比较)?(?:项目|项|维度|内容)|特性|特点|属性|指标|比较|对比|序号|编号)$/i
const COMPARISON_ATTRIBUTE = /^(?:(?:主要|基本|核心|典型|代表|对应|常用|具体)?(?:功能|作用|特点|特性|协议|协议示例|设备|任务|服务|优点|缺点|优缺点|原理|思想|名称|层名|层次|算法|调度算法|应用|应用场景)|数据单元|传输单元|数据传输单元|适用(?:范围|场景|情况|环境|对象)|连接(?:性|方式|类型)?|是否(?:面向连接|连接|可靠|抢占|可抢占)|连接建立|传输可靠性|面向连接|可靠性|传输方式|效率|速度|开销|时间复杂度|空间复杂度|说明|描述|示例|举例|含义)$/
const SHORT_CELL = /^[\u4e00-\u9fffA-Za-z0-9（）()/_·+、 -]{1,24}$/
const OPTION_LABEL = /^(?:[（(]?[A-HＡ-Ｈ](?:[)）.．、:：]|\s|$)|[（(]\d+[)）]|\d+[、)）])/i
const TABLE_INTRO = /(?:下表(?:所示)?|如下)$/

function comparisonWidth(cells: string[]) {
  if (!COMPARISON_SUBJECT.test(cells[0])) return 0
  if (/^TCP$/i.test(cells[1]) && /^UDP$/i.test(cells[2])) return 3
  let width = 1
  while (width < 8 && COMPARISON_ATTRIBUTE.test(cells[width])) width += 1
  return width >= 2 ? width : 0
}

/** Recover complete, row-major tables from old Word imports with one cell per paragraph. */
export function reconstructFlattenedTables(text: string): string {
  if (!text || !text.includes('\n') || hasRichMarkdownBlocks(text)) return text
  const lines = text.split('\n')
  const out: string[] = []
  let idx = 0
  while (idx < lines.length) {
    if (!isFlatTableHeaderLine(lines[idx]) || TABLE_INTRO.test(lines[idx].trim())) {
      out.push(lines[idx++])
      continue
    }
    // Mammoth may insert a blank line between cells. Keep source positions to
    // preserve all surrounding whitespace, including any rejected candidate.
    const cells: string[] = []
    let end = idx
    let cursor = idx
    while (cursor < lines.length) {
      const cell = lines[cursor].trim()
      if (!cell && lines[cursor + 1]?.trim()) {
        cursor += 1
        continue
      }
      if (/^(?:请|试述|试比较|求出|根据下表)/.test(cell) && cells.length) break
      if (!SHORT_CELL.test(cell) && !FLAT_DATA_CELL_RE.test(cell)) break
      cells.push(cell)
      cursor += 1
      end = cursor
    }

    const comparison = comparisonWidth(cells)
    let width = comparison
    if (!width) {
      while (width < cells.length && isFlatTableHeaderLine(cells[width])) width += 1
    }
    const data = cells.slice(width)
    if (width >= 2 && width <= 8 && data.length >= 2 * width && data.length % width === 0
      && !cells.some(cell => OPTION_LABEL.test(cell))
      && !cells.slice(0, width).some(cell => /^(?:选项|答案|选项内容)$/.test(cell))
      && (comparison || data.every(cell => FLAT_DATA_CELL_RE.test(cell)))) {
      const row = (values: string[]) => `| ${values.join(' | ')} |`
      out.push(row(cells.slice(0, width)), row(Array(width).fill('---')))
      for (let i = 0; i < data.length; i += width) out.push(row(data.slice(i, i + width)))
      idx = end
    } else {
      while (idx < cursor) out.push(lines[idx++])
    }
  }
  return out.join('\n')
}

/** Normalize rich question text (stem/answer/explanation): reconstruct flattened tables & wrap multi-line pseudocode blocks. */
export function normalizeRichQuestionText(text: string): string {
  if (!text) return text
  const withTables = reconstructFlattenedTables(text)
  return wrapCodeBlocksInText(withTables)
}
