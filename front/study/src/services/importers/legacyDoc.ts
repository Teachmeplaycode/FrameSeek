import * as CFB from 'cfb'
import type { ImportedOcrAsset, ImportedText } from '../../types'
import { parseQuestions } from '../parser/questionParser'
import { bindDocxFigures } from './docxFigures'

const signature = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
const unreadable = '无法读取此 DOC 的正文。请用 Word 或 WPS 打开原件，另存为 DOCX 后重试。'
const encrypted = '此 DOC 已加密，请先解除密码保护并另存为 DOCX。'
const picture = '〔原件附图〕'

function stream(container: CFB.CFB$Container, name: string) {
  // Resolve only root streams, never the document of an embedded OLE object.
  const entry = CFB.find(container, '/' + name)
  if (!entry || entry.type !== 2 || !entry.size || entry.size !== entry.content.length) throw new Error(unreadable)
  return Uint8Array.from(entry.content)
}

// Some teaching platforms package their HTML export in a WordDocument stream.
// A detached template keeps scripts, links and image requests inactive.
async function extractHtml(bytes: Uint8Array, signal?: AbortSignal) {
  const prefix = new TextDecoder().decode(bytes.subarray(0, 2048))
  const charset = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be'
    : /charset\s*=\s*["']?(?:gbk|gb2312|gb18030)/i.test(prefix) ? 'gb18030' : 'utf-8'
  const html = new TextDecoder(charset, { fatal: true }).decode(bytes).replace(/\0+$/, '')
  if (!/^\s*<(?:!doctype\s+html|html|head|body|meta|div|p|table)\b/i.test(html)) throw new Error(unreadable)
  const template = document.createElement('template')
  template.innerHTML = html
  const root = template.content
  root.querySelectorAll('style,title,script,noscript,iframe,template,[hidden]').forEach(n => n.remove())
  root.querySelectorAll('svg,object,embed').forEach(n => n.replaceWith(picture))
  const figures: ImportedOcrAsset[] = []
  for (const img of Array.from(root.querySelectorAll('img'))) {
    signal?.throwIfAborted()
    const dataUrl = img.getAttribute('src')?.trim() ?? ''
    const mimeType = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(dataUrl)?.[1]
    if (mimeType) {
      const probe = new Image()
      probe.src = dataUrl
      try {
        await probe.decode()
        const { naturalWidth: width, naturalHeight: height } = probe
        if (width && height) {
          const id = 'doc_' + crypto.randomUUID()
          figures.push({ id, width, height, dataUrl, mimeType })
          img.setAttribute('src', 'data:,' + id)
          continue
        }
      } catch { /* Report the missing image in place, never dereference a link. */ }
    }
    img.replaceWith(picture)
  }
  root.querySelectorAll('u').forEach(n => { if (n.textContent && !n.textContent.trim()) n.textContent = '______' })
  const blocks = 'p,div,tr,h1,h2,h3,h4,h5,h6,li,section,article,pre,blockquote'
  const parts: string[] = []
  function visit(node: Node) {
    if (node.nodeType === 3) {
      const raw = node.textContent ?? ''
      parts.push(node.parentElement?.closest('pre') ? raw : raw.replace(/\s+/g, ' '))
      return
    }
    if (node.nodeType !== 1) return
    const element = node as Element
    // Distinguish rectangular data tables from layout grids used for choices.
    if (element.tagName === 'TABLE' && !element.querySelector('table,img,[colspan],[rowspan]')) {
      const rows = Array.from((element as HTMLTableElement).rows, row =>
        Array.from(row.cells, cell => (cell.textContent ?? '').trim().replace(/\s+/g, ' ').replace(/\|/g, '\\|')))
      if (rows.length > 1 && rows[0].length >= 2 && rows.every(row => row.length === rows[0].length) &&
        !rows.flat().some(v => /^(?:[A-H][.、．]|(?:正确)?答案[:：]|\d+[、．])/.test(v))) {
        const caption = element.querySelector('caption')?.textContent?.trim()
        if (caption) parts.push('\n', caption)
        rows.splice(1, 0, rows[0].map(() => '---'))
        parts.push('\n', ...rows.map(row => '| ' + row.join(' | ') + ' |\n'))
        return
      }
    }
    const block = element.matches(blocks)
    if (block || element.tagName === 'BR') parts.push('\n')
    element.childNodes.forEach(visit)
    if (block) parts.push('\n')
    if (element.matches('th,td')) parts.push('\t')
  }
  root.childNodes.forEach(visit)
  const text = parts.join('').split('\n').map(line => line.trim()).filter(Boolean).join('\n')
  if (!figures.length) return { text }
  // Only read positions from the inert tree. Never render imported HTML.
  return { text, figureAssets: figures, ...bindDocxFigures(root, figures, parseQuestions(text)) }
}

/** MS-DOC FibRgLw97.ccpText and FibRgFcLcb97.fcClx describe the main story.
 * Use the piece table rather than scanning bytes (which includes revisions, metadata and notes). */
function binaryText(word: Uint8Array, container: CFB.CFB$Container) {
  const fib = new DataView(word.buffer, word.byteOffset, word.length)
  if (word.length < 426 || fib.getUint16(2, true) < 0xc1) throw new Error(unreadable)
  const flags = fib.getUint16(10, true)
  if (flags & 0x8100) throw new Error(encrypted)
  const table = stream(container, flags & 0x0200 ? '1Table' : '0Table')
  const count = fib.getUint32(76, true)
  const start = fib.getUint32(418, true)
  const size = fib.getUint32(422, true)
  if (!count || count > word.length || start + size > table.length) throw new Error(unreadable)
  const clx = new DataView(table.buffer, table.byteOffset + start, size)
  let at = 0
  // Skip the optional Prc records preceding the Pcdt.
  while (clx.getUint8(at) === 1) at += 3 + clx.getUint16(at + 1, true)
  if (clx.getUint8(at) !== 2) throw new Error(unreadable)
  const length = clx.getUint32(at + 1, true)
  const pieces = (length - 4) / 12
  at += 5
  if (length + at > size || !Number.isInteger(pieces) || pieces < 1 || clx.getUint32(at, true) !== 0) throw new Error(unreadable)
  const utf16 = new TextDecoder('utf-16le', { fatal: true })
  const compressed = new TextDecoder('windows-1252')
  const parts: string[] = []
  let position = 0
  for (let i = 0; i < pieces && position < count; i++) {
    const end = Math.min(count, clx.getUint32(at + (i + 1) * 4, true))
    const fc = clx.getUint32(at + (pieces + 1) * 4 + i * 8 + 2, true)
    const single = (fc & 0x40000000) !== 0
    const offset = (fc & 0x3fffffff) / (single ? 2 : 1)
    const limit = offset + (end - position) * (single ? 1 : 2)
    if (!Number.isInteger(offset) || end <= position || limit > word.length) throw new Error(unreadable)
    parts.push((single ? compressed : utf16).decode(word.subarray(offset, limit)))
    position = end
  }
  if (position !== count) throw new Error(unreadable)
  // Remove field instructions (such as a hyperlink URL), keeping the rendered value.
  return parts.join('').replace(/\x13[^\x14\x15]*[\x14\x15]/g, '')
    .replace(/[\x01\x08]/g, picture).replace(/[\x07\x0b-\x0d]/g, '\n')
    .replace(/[\x00-\x06\x0e-\x1f]/g, '')
}

export async function readLegacyDoc(file: File, signal?: AbortSignal) {
  if (file.size > 25 * 1024 * 1024) throw new Error('文件不能超过 25MB')
  signal?.throwIfAborted()
  const bytes = new Uint8Array(await file.arrayBuffer())
  signal?.throwIfAborted()
  let content: Pick<ImportedText, 'text' | 'figureAssets' | 'unassignedFigureAssetIds' | 'solutionFigureAssetIds' | 'questions'>
  try {
    if (signature.every((b, i) => bytes[i] === b)) {
      if (bytes.length < 512 || ![3, 4].includes(bytes[26])) throw new Error(unreadable)
      const container = CFB.parse(bytes)
      const body = stream(container, 'WordDocument')
      content = body[0] === 0xec && body[1] === 0xa5 ? { text: binaryText(body, container) } : await extractHtml(body, signal)
    } else {
      content = await extractHtml(bytes, signal)
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && error.message === encrypted) throw error
    throw new Error(unreadable)
  }
  signal?.throwIfAborted()
  const text = content.text.trim()
  if (!content.figureAssets?.length && !text.replaceAll(picture, '').trim()) throw new Error(unreadable)
  const warnings = []
  if (text.includes(picture)) warnings.push('DOC 中部分图片或对象未导入。请另存为 DOCX 以保留题图。')
  if (content.unassignedFigureAssetIds?.length) warnings.push('部分原图无法可靠定位到题目，原图仍随题库保存。')
  return { ...content, text, ...(warnings.length && { importWarnings: warnings }) }
}
