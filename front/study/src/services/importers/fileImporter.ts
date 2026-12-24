import { studyFetch } from '../studyFetch'
import { publicStudyMode, publicStudySignedIn, studyRequestHeaders } from '../studyIdentity'
import { isDynamicModuleLoadError, MODULE_LOAD_ERROR_MESSAGE } from '../moduleLoadError'
import type { ImportedOcr, ImportedText, ImportOptions, OcrLine, OcrPage } from '../../types'
import { parseImportedQuestions } from './importedQuestions'
import type { OnStep } from './importStep'
import { isHeic, shrinkPicture } from './shrinkPicture'
import { uploadDocument } from './uploadDocument'

const TEXT_EXTENSIONS = new Set(['md', 'markdown', 'txt'])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff', 'heic', 'heif'])
const OCR_EXTENSIONS = new Set(['pdf', ...IMAGE_EXTENSIONS])
const PPT_EXTENSIONS = new Set(['ppt', 'pptx'])
const FIRST_BYTES = { '25504446': 'pdf', ffd8ff: 'jpg', '89504e47': 'png', '504b0304': 'docx', d0cf11e0: 'doc' }
const UPLOAD_MB = 20 // the public site's limit for a PDF or a picture (public_documents.py)

export { isDynamicModuleLoadError }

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
  file = await withItsName(file)
  const extension = getExtension(file.name)

  if (PPT_EXTENSIONS.has(extension)) {
    throw new Error('这里还打不开 PPT。请在 PPT 里导出为 PDF 再传。')
  }

  if (OCR_EXTENSIONS.has(extension)) {
    return importOcrFile(file, signal, options.onStep)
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

  throw new Error(`${file.name.includes('.') ? `.${extension} 文件` : '这个文件'}打不开。请另存为 Word、PDF、TXT 或图片再传。`)
}

export function isOcrAutoFile(fileName: string): boolean {
  return OCR_EXTENSIONS.has(getExtension(fileName))
}

/** Never send a file while the host identity is still unknown, or for somebody who is not signed in. */
function requireUploader() {
  studyRequestHeaders()
  if (publicStudyMode() && !publicStudySignedIn()) throw new Error('请先登录再导入 PDF 或图片。')
}

async function importOcrFile(file: File, signal?: AbortSignal, onStep?: OnStep): Promise<ImportedText> {
  requireUploader()
  const sent = publicStudyMode() || isHeic(file.name) ? await shrinkPicture(file, onStep) : file
  signal?.throwIfAborted()
  if (isHeic(sent.name)) throw new Error('这张照片是 HEIC 格式，这个浏览器打不开。请在相册里另存为 JPG，或截一张图再传。')
  if (publicStudyMode() && sent.size > UPLOAD_MB << 20) {
    throw new Error(`这个文件有 ${Math.ceil(sent.size / (1 << 20))} MB，一份最多 ${UPLOAD_MB} MB。请拆成几份再传。`)
  }
  const payload = await uploadDocument<ImportedText>('/api/ocr/import', sent, signal, onStep)
  return {
    ...payload,
    title: payload.title || withoutExtension(file.name),
    sourceFile: sent === file && payload.sourceFile || file.name,
    text: normalizeText(payload.text),
  }
}

export async function fetchOcrUpdate(jobId: string, afterPage: number, signal?: AbortSignal): Promise<ImportedText> {
  requireUploader()
  const response = await studyFetch(`/api/ocr/jobs/${encodeURIComponent(jobId)}?afterPage=${afterPage}`, { signal })
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { detail?: string } | null
    throw new Error(payload?.detail ?? '文字识别的进度读取失败，请稍后重试。')
  }
  const payload = await response.json() as ImportedText
  studyRequestHeaders() // The account may have changed while reading a large response body.
  return payload
}

export function readTextFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(file, 'utf-8')
  })
}

/** Some pickers on Android hand a file over without the end of its name: its first bytes say what it is. */
async function withItsName(file: File): Promise<File> {
  if (/\.\w+$/.test(file.name)) return file
  const start = [...new Uint8Array(await file.slice(0, 4).arrayBuffer())].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  const kind = Object.entries(FIRST_BYTES).find(([bytes]) => start.startsWith(bytes))?.[1] ?? (file.type.startsWith('text/') ? 'txt' : '')
  return kind ? new File([file], `${file.name}.${kind}`, { type: file.type }) : file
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
