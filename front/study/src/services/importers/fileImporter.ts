import { studyFetch } from '../studyFetch'
import { publicStudyMode, publicStudySignedIn, studyRequestHeaders } from '../studyIdentity'
import type { ImportedOcr, ImportedText, ImportOptions, OcrLine, OcrPage } from '../../types'
import { parseImportedQuestions } from './importedQuestions'
import { applyDocumentTextEdits } from './documentTextEdits'

const TEXT_EXTENSIONS = new Set(['md', 'markdown', 'txt'])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff'])
const OCR_EXTENSIONS = new Set(['pdf', ...IMAGE_EXTENSIONS])
const PPT_EXTENSIONS = new Set(['ppt', 'pptx'])

export async function importStudyFile(file: File, options: ImportOptions = { textOcrEnabled: false }, signal?: AbortSignal): Promise<ImportedText> {
  const extension = getExtension(file.name)

  if (PPT_EXTENSIONS.has(extension)) {
    throw new Error('PPT/PPTX 第一版暂缓支持，请先导出为 PDF 后再导入。')
  }

  if (OCR_EXTENSIONS.has(extension)) {
    return importOcrFile(file, signal)
  }

  if (extension === 'docx') {
    const { convertDocxMath } = await import('./docxMath')
    const arrayBuffer = await convertDocxMath(await file.arrayBuffer())
    const rawText = await extractDocxRawTextPreservingBlanks(arrayBuffer)
    const original = normalizeText(rawText)
    const { text, unmatched } = options.documentEdits?.length
      ? applyDocumentTextEdits(original, options.documentEdits)
      : { text: original, unmatched: 0 }

    const imported: ImportedText = {
      title: withoutExtension(file.name),
      sourceFile: file.name,
      text,
      ocr: options.textOcrEnabled ? createSyntheticTextOcr(text) : undefined,
    }
    if (options.textOnly) return imported
    try {
      const { bindDocxFigures, extractDocxFigures } = await import('./docxFigures')
      const { html, figureAssets, unreadable } = await extractDocxFigures(arrayBuffer, signal)
      const importWarnings = unreadable ? [`${unreadable} 张 Word 内嵌图片无法读取或超过导入容量。`] : []
      if (figureAssets.length || unreadable) {
        const bindings = bindDocxFigures(html, figureAssets, parseImportedQuestions(imported))
        if (bindings.unassignedFigureAssetIds.length) {
          importWarnings.push(`${bindings.unassignedFigureAssetIds.length} 张原图无法可靠定位到题目，原图仍随题库保存。`)
        }
        Object.assign(imported, bindings, { figureAssets })
      }
      if (importWarnings.length) imported.importWarnings = importWarnings
    } catch {
      signal?.throwIfAborted()
      imported.importWarnings = ['未能提取 Word 内嵌图片，已保留可读取的文字。']
    }
    if (unmatched) {
      imported.importWarnings = [...(imported.importWarnings ?? []), `${unmatched} 处修复无法唯一定位，已保留对应原文。`]
    }
    return imported
  }

  if (extension === 'doc' || TEXT_EXTENSIONS.has(extension)) {
    const content = extension === 'doc'
      ? await (await import('./legacyDoc')).readLegacyDoc(file, signal)
      : { text: await readTextFile(file) }
    const text = normalizeText(content.text)
    return {
      ...content,
      title: withoutExtension(file.name),
      sourceFile: file.name,
      text,
      ocr: options.textOcrEnabled ? createSyntheticTextOcr(text) : undefined,
    }
  }

  throw new Error('暂时只支持 doc、docx、md、markdown、txt、pdf 和图片文件')
}

export function isOcrAutoFile(fileName: string): boolean {
  return OCR_EXTENSIONS.has(getExtension(fileName))
}

async function requestOcr(path: string, init: RequestInit, fallback: string): Promise<ImportedText> {
  studyRequestHeaders() // Do not send a file while the host identity is still unknown.
  if (publicStudyMode() && !publicStudySignedIn()) throw new Error('请先登录再导入 PDF 或图片。')
  const response = await studyFetch(path, init)
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { detail?: string } | null
    throw new Error(payload?.detail ?? fallback)
  }
  const payload = await response.json() as ImportedText
  studyRequestHeaders() // The account may have changed while reading a large response body.
  return payload
}

async function importOcrFile(file: File, signal?: AbortSignal): Promise<ImportedText> {
  if (publicStudyMode() && file.size > 8 * 1024 * 1024) throw new Error('单个 PDF 或图片不能超过 8 MiB。')
  const body = new FormData()
  body.append('file', file)
  const payload = await requestOcr('/api/ocr/import', { method: 'POST', body, signal },
    publicStudyMode() ? '文档导入失败，请稍后重试。' : 'OCR 识别失败，请确认本地后端已启动')
  return {
    ...payload,
    title: payload.title || withoutExtension(file.name),
    sourceFile: payload.sourceFile || file.name,
    text: normalizeText(payload.text),
  }
}

export async function fetchOcrUpdate(jobId: string, afterPage: number, signal?: AbortSignal): Promise<ImportedText> {
  return requestOcr(`/api/ocr/jobs/${encodeURIComponent(jobId)}?afterPage=${afterPage}`, { signal }, 'OCR 轮询失败')
}

export function readTextFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(file, 'utf-8')
  })
}

function getExtension(name: string): string {
  return name.split('.').pop()?.toLowerCase() ?? ''
}

function withoutExtension(name: string): string {
  return name.replace(/\.[^.]+$/, '')
}

function normalizeText(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
}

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

function createSyntheticTextOcr(text: string): ImportedOcr | undefined {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
  if (!lines.length) return undefined

  const pageWidth = 1440
  const pageHeight = 1920
  const marginX = 72
  const marginY = 86
  const lineHeight = 34
  const maxLinesPerPage = Math.floor((pageHeight - marginY * 2) / lineHeight)
  const pages: OcrPage[] = []
  const assets = []

  for (let pageStart = 0; pageStart < lines.length; pageStart += maxLinesPerPage) {
    const pageNumber = pages.length + 1
    const pageLines = lines.slice(pageStart, pageStart + maxLinesPerPage)
    const assetId = `asset_text_${Date.now().toString(36)}_${pageNumber}_${Math.random().toString(36).slice(2, 7)}`
    const ocrLines: OcrLine[] = pageLines.map((line, index) => {
      const y = marginY + index * lineHeight
      const width = Math.min(pageWidth - marginX * 2, Math.max(160, line.length * 22))

      return {
        id: `p${pageNumber}_l${index + 1}`,
        text: line,
        confidence: 1,
        box: {
          x: marginX / pageWidth,
          y: y / pageHeight,
          width: width / pageWidth,
          height: lineHeight / pageHeight,
        },
      }
    })

    pages.push({
      pageNumber,
      assetId,
      width: pageWidth,
      height: pageHeight,
      lines: ocrLines,
    })

    assets.push({
      id: assetId,
      mimeType: 'image/svg+xml',
      width: pageWidth,
      height: pageHeight,
      dataUrl: createTextPageSvgDataUrl(pageLines, pageWidth, pageHeight, marginX, marginY, lineHeight),
    })
  }

  return {
    mode: 'manual_text',
    sourceKind: 'text',
    pages,
    assets,
  }
}

function createTextPageSvgDataUrl(lines: string[], width: number, height: number, marginX: number, marginY: number, lineHeight: number): string {
  const textNodes = lines.map((line, index) => (
    `<text x="${marginX}" y="${marginY + index * lineHeight}" font-family="Arial, 'Microsoft YaHei', sans-serif" font-size="22" fill="#1f2933">${escapeSvg(line)}</text>`
  )).join('')
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    '<rect width="100%" height="100%" fill="#fbfaf7"/>',
    '<rect x="42" y="42" width="1356" height="1836" rx="18" fill="#ffffff" stroke="#e5e0d8"/>',
    textNodes,
    '</svg>',
  ].join('')

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

function escapeSvg(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
