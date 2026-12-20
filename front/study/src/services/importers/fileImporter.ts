import { studyFetch } from '../studyFetch'
import { publicStudyMode, publicStudySignedIn, studyRequestHeaders } from '../studyIdentity'
import type { ImportedOcr, ImportedText, ImportOptions, OcrLine, OcrPage } from '../../types'
import { parseImportedQuestions } from './importedQuestions'

const TEXT_EXTENSIONS = new Set(['md', 'markdown', 'txt'])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff'])
const OCR_EXTENSIONS = new Set(['pdf', ...IMAGE_EXTENSIONS])
const PPT_EXTENSIONS = new Set(['ppt', 'pptx'])
const MODULE_LOAD_ERROR_RE = /importing a module script failed|failed to fetch dynamically imported module|error loading dynamically imported module|chunkloaderror|loading (?:css )?chunk/i
const MODULE_LOAD_ERROR_MESSAGE = '文档解析组件加载失败（站点可能刚更新或网络波动），请刷新页面后重新导入。'

export function isDynamicModuleLoadError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '')
  return MODULE_LOAD_ERROR_RE.test(message)
}

async function loadImporterModule<T>(loader: () => Promise<T>): Promise<T> {
  try {
    return await loader()
  } catch (error) {
    if (isDynamicModuleLoadError(error)) {
      throw new Error(MODULE_LOAD_ERROR_MESSAGE)
    }
    throw error
  }
}

export async function importStudyFile(file: File, options: ImportOptions = { textOcrEnabled: false }, signal?: AbortSignal): Promise<ImportedText> {
  const extension = getExtension(file.name)

  if (PPT_EXTENSIONS.has(extension)) {
    throw new Error('PPT/PPTX 第一版暂缓支持，请先导出为 PDF 后再导入。')
  }

  if (OCR_EXTENSIONS.has(extension)) {
    return importOcrFile(file, signal)
  }

  if (extension === 'docx') {
    const { convertDocxMath, extractDocxRawTextPreservingBlanks, applyDocumentTextEdits } = await loadImporterModule(
      () => import('./docxText'),
    )
    const arrayBuffer = await convertDocxMath(await file.arrayBuffer())
    const rawText = await loadImporterModule(() => extractDocxRawTextPreservingBlanks(arrayBuffer))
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
      ? await (await loadImporterModule(() => import('./legacyDoc'))).readLegacyDoc(file, signal)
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
