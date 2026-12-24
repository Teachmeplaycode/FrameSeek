import { htmlTableRows, isWordLayout } from './docxText'
import { quarantine } from './sourceIntegrity'
import { maskPromptReferences } from '../parser/quotedLiterals'
import type { ImportedOcrAsset, ParsedQuestion } from '../../types'
import { annotatedChapterHeading, annotatedQuestionSection } from '../parser/annotatedQuestions'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'])
const FIGURE_SOURCE = 'data:,'
const MAX_FIGURE_BASE64_LENGTH = Math.ceil(25 * 1024 * 1024 / 3) * 4
const BLOCK_SELECTOR = 'p,div,section,article,blockquote,li,td,th,caption,pre,h1,h2,h3,h4,h5,h6'
const ANSWER_HEADING = /^(?:第?[一二三四五六七八九十\d]+[.．、)）]\s*)?(?:(?:参考|标准)?答案(?:与解析|及解析|解析|部分|汇总|表)?|解析|参考解析|答案及评分标准|answers?|answer key)(?:\s*[（(][^）)]*[）)])?\s*[:：]?$/i
const QUESTION_HEADING = /^(?:[一二三四五六七八九十\d]+[.．、)）]\s*)?(?:试题|题目(?:部分)?|(?:单项|多项)?选择题|填空题|判断题|简答题|计算题|作图题|证明题|编程题)(?:[（(][^）)]*[）)])?\s*[:：]?$/
const ANSWER_START = /(^|[\s。；;])(?:参考答案|正确答案|标准答案|答案|参考解析|解题思路|解析|解答|回答|答|解|(?:reference\s+)?answer|explanation|solution)\s*[:：;；，]/i
export const isSolutionHeading = (text: string) => ANSWER_HEADING.test(text.trim().replace(/^#{1,6}\s+/, '').replace(/^【(.+)】$/, '$1'))
const NUMBERED_QUESTION = /^\s*(?:#{1,6}\s*)?(?:(?:第\s*\d+\s*题)[.．、:：]?|\d+\s*(?:[.．:：](?!\d)|[、)）]))\s*/
const NUMBER_ONLY = /^(?:第\s*)?(\d{1,4})(?:\s*题)?\s*[.、):]?$/

type FigureBlock = {
  text: string
  figures: { id: string; offset: number }[]
  missing: number[]
  dataCell: boolean
  cell?: Element | null
}

// Mammoth never calls convertImage for an OLE object without a preview.
// Preserve its location in the image pass only, without opening the payload.
async function markMissingObjects(arrayBuffer: ArrayBuffer) {
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(arrayBuffer)
  const path = 'word/document.xml'
  const xml = await zip.file(path)?.async('string')
  if (!xml?.includes('object')) return { arrayBuffer }
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const objects = Array.from(doc.getElementsByTagNameNS(word, 'object')).filter(object => {
    const vml = object.getElementsByTagNameNS('urn:schemas-microsoft-com:vml', 'imagedata')
    const bitmap = object.getElementsByTagNameNS('http://schemas.openxmlformats.org/drawingml/2006/main', 'blip')
    return !Array.from(vml).some(node => node.getAttributeNS(rel, 'id')) &&
      !Array.from(bitmap).some(node => node.getAttributeNS(rel, 'embed'))
  })
  if (!objects.length) return { arrayBuffer }
  const marker = 'missing_' + crypto.randomUUID()
  for (const object of objects) {
    const text = doc.createElementNS(word, 'w:t')
    text.textContent = marker
    object.replaceWith(text)
  }
  zip.file(path, new XMLSerializer().serializeToString(doc))
  return { arrayBuffer: await zip.generateAsync({ type: 'arraybuffer' }), marker }
}

export async function extractDocxFigures(arrayBuffer: ArrayBuffer, signal?: AbortSignal) {
  const { default: mammoth } = await import('mammoth')
  const figureAssets: ImportedOcrAsset[] = []
  let retainedLength = 0
  let unreadable = 0
  const convertImage = mammoth.images.imgElement(async (image) => {
    signal?.throwIfAborted()
    try {
      const mimeType = image.contentType === 'image/jpg' ? 'image/jpeg' : image.contentType
      if (!IMAGE_TYPES.has(mimeType)) throw new Error('Unsupported image type')
      const base64 = await image.readAsBase64String()
      if (!base64 || retainedLength + base64.length > MAX_FIGURE_BASE64_LENGTH) {
        throw new Error('Document image size limit exceeded')
      }
      const dataUrl = `data:${mimeType};base64,${base64}`
      const probe = new Image()
      probe.src = dataUrl
      await probe.decode()
      const { naturalWidth: width, naturalHeight: height } = probe
      if (!width || !height) throw new Error('Image dimensions unavailable')
      signal?.throwIfAborted()
      const id = `docx_${crypto.getRandomValues(new Uint32Array(3)).join('_')}`
      figureAssets.push({ id, mimeType, dataUrl, width, height })
      retainedLength += base64.length
      return { src: FIGURE_SOURCE + id }
    } catch {
      signal?.throwIfAborted()
      unreadable += 1
      return { src: FIGURE_SOURCE }
    }
  })
  const input = await markMissingObjects(arrayBuffer)
  signal?.throwIfAborted()
  const rendered = await mammoth.convertToHtml({ arrayBuffer: input.arrayBuffer }, {
    convertImage,
    includeEmbeddedStyleMap: false,
    externalFileAccess: false,
  })
  signal?.throwIfAborted()
  const parts = input.marker ? rendered.value.split(input.marker) : [rendered.value]
  return { html: parts.join('<img src="data:,">'), figureAssets, unreadable: unreadable + parts.length - 1 }
}

function readBlocks(html: string | DocumentFragment, assetIds: Set<string>): FigureBlock[] {
  // Keep parsed HTML inert. Only text and the image IDs emitted by the converter are read.
  const template = document.createElement('template')
  if (typeof html === 'string') template.innerHTML = html
  const tree = document.createTreeWalker(typeof html === 'string' ? template.content : html, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
  const blocks: FigureBlock[] = []
  const dataTables = new Map<HTMLTableElement, boolean>()
  let owner: Element | null | undefined
  let active: FigureBlock | undefined
  for (let node = tree.nextNode(); node; node = tree.nextNode()) {
    const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : undefined
    if (element?.tagName === 'BR') {
      active = undefined
      continue
    }
    if (node.nodeType !== Node.TEXT_NODE && element?.tagName !== 'IMG') continue
    const block = (element ?? node.parentElement)?.closest(BLOCK_SELECTOR) ?? null
    if (!active || owner !== block) {
      const cell = block?.closest('td,th')
      const table = cell?.closest('table')
      if (table && !dataTables.has(table)) dataTables.set(table, !isWordLayout(htmlTableRows(table)))
      active = { text: '', figures: [], missing: [], cell, dataCell: Boolean(table && dataTables.get(table)) }
      blocks.push(active)
      owner = block
    }
    const id = element?.getAttribute('src')?.slice(FIGURE_SOURCE.length)
    if (id && assetIds.has(id) && element?.getAttribute('src') === FIGURE_SOURCE + id) {
      active.figures.push({ id, offset: active.text.length })
    } else if (element?.getAttribute('src') === FIGURE_SOURCE) {
      active.missing.push(active.text.length)
    } else if (!element) {
      active.text += node.textContent ?? ''
    }
  }
  return blocks.filter(block => block.text.trim() || block.figures.length || block.missing.length)
}

function firstCell(text: string) {
  return text.trim().split('\n')[0].replace(/^\|\s*([^|]*)\|.*$/, '$1').trim().normalize('NFKC')
}

function sourceKey(text: string) {
  return text.normalize('NFKC').replace(/^\s*#{1,6}\s*/, '').replace(/_{2,}/g, '')
    .replace(/〔原件附图〕/g, '').replace(/\s+/g, '')
}

function anchorKey(text: string) {
  // Normalize presentation differences, preserving signs and the order of operands.
  return sourceKey(text.normalize('NFKC').replace(NUMBERED_QUESTION, '').replace(/^\s*\(\d+\)\s*/, ''))
    .replace(/\\[()[\]]|\$|[{}^]|[，,。！？?!:：;；、]|[.]+$/g, '')
}

// Some Word exports drop a whole equation in the HTML representation.
// Permit this fallback only for a numbered, unique and substantive prose match.
function proseKey(text: string) {
  const stripped = text.replace(/\\\(.+?\\\)|\\\[.+?\\\]|\$[^$]+\$/g, '')
  if (stripped === text) return ''
  const prose = anchorKey(stripped)
  return (prose.match(/\p{L}/gu)?.length ?? 0) >= 4 ? prose : ''
}

function promptNumber(text: string) {
  return text.match(NUMBERED_QUESTION)?.[0].match(/\d+/)?.[0]
}

function claimAnchor(index: Map<string, number | null>, key: string, position: number) {
  if (!key) return
  const previous = index.get(key)
  index.set(key, previous === undefined || previous === position ? position : null)
}

function imageOnlyQuestion(number: string, id: string, sourceSection?: string): ParsedQuestion {
  const issue = '仅题号和图，缺少题干或标答。请对照原件补充，未推测答案。'
  return {
    id,
    type: 'short',
    stem: `第 ${number} 题（题目见原图）`,
    options: [],
    answer: '',
    raw: number,
    ...(sourceSection ? { sourceSection, sourceLabel: `${sourceSection} ${number}` } : {}),
    confidence: 0.75,
    answerSource: 'missing',
    answerNeedsReview: true,
    verification: { status: 'needs_review', issues: [issue] },
    warnings: [issue],
    enabled: true,
  }
}

export function bindDocxFigures(html: string | DocumentFragment, figureAssets: ImportedOcrAsset[], questions: ParsedQuestion[]) {
  const exactAnchors = new Map<string, number | null>()
  const numberedAnchors = new Map<string, number | null>()
  const textAnchors = new Map<string, number | null>()
  const proseAnchors = new Map<string, number | null>()
  const numbers = questions.map(question => promptNumber(firstCell(question.raw)))
  questions.forEach((question, position) => {
    const first = firstCell(question.raw)
    claimAnchor(exactAnchors, sourceKey(first), position)
    for (const candidate of [first, firstCell(question.stem), question.stem]) {
      const key = anchorKey(candidate)
      if (key && numbers[position]) claimAnchor(numberedAnchors, numbers[position] + ':' + key, position)
      claimAnchor(textAnchors, key, position)
      const prose = numbers[position] && proseKey(candidate)
      if (prose) claimAnchor(proseAnchors, numbers[position] + ':' + prose, position)
    }
  })

  function findAnchor(prompt: string) {
    const first = firstCell(prompt)
    const exact = exactAnchors.get(sourceKey(first))
    if (exact !== undefined) return exact
    const number = promptNumber(first)
    const key = anchorKey(first)
    if (number) {
      const numbered = numberedAnchors.get(number + ':' + key)
      if (numbered !== undefined) return numbered
      const prose = proseAnchors.get(number + ':' + key)
      if (prose !== undefined) return prose
    }
    const match = textAnchors.get(key)
    if (typeof match === 'number' && number && numbers[match] && numbers[match] !== number) return
    return match
  }

  const remaining = new Set(figureAssets.map(({ id }) => id))
  const byQuestion = new Map<string, { question: string[]; explanation: string[] }>()
  const solutions = new Set<string>()
  const missing = new Set<string>()
  const optionImages = new Map<string, Map<string, number[]>>()
  const imageOnlyByPosition = new Map<number, ParsedQuestion[]>()
  let current: ParsedQuestion | undefined
  let lastPosition = -1
  let sourceSection: string | undefined
  let inSolution = false
  let answerSection = false
  const replacements = new Map<number, ParsedQuestion>()
  const blocks = readBlocks(html, remaining)
  for (const [blockIndex, block] of blocks.entries()) {
    // A data value (e.g. "59." or "答案") is not a new question or section.
    const content = block.dataCell ? '' : block.text
    const text = content.trim()
    if (current && /^(?:【解析】|解析)\s*[:：]?$/.test(text)) {
      // An explanation beneath an individual question ends at the next
      // question anchor. An independent answer appendix has no such owner.
      inSolution = true
    } else if (isSolutionHeading(text)) {
      block.figures.forEach(({ id }) => solutions.add(id))
      answerSection = true
      current = undefined
      continue
    }
    const section = annotatedQuestionSection(text)
    if (section || QUESTION_HEADING.test(text)) {
      answerSection = false
      sourceSection = section?.label
      inSolution = false
      current = undefined
      continue
    }
    if (annotatedChapterHeading.test(text)) {
      answerSection = false
      sourceSection = undefined
      inSolution = false
      current = undefined
      continue
    }
    if (answerSection) {
      block.figures.forEach(({ id }) => solutions.add(id))
      continue
    }

    const answerStart = maskPromptReferences(content).match(ANSWER_START)
    const answerAt = answerStart?.index === undefined ? -1 : answerStart.index + answerStart[1].length
    const prompt = (answerAt < 0 ? content : content.slice(0, answerAt)).trim().normalize('NFKC')
    const number = prompt.match(NUMBER_ONLY)?.[1]
    const next = blocks[blockIndex + 1]
    const sameBlock = block.figures.some(f => answerAt < 0 || f.offset <= answerAt) ||
      block.missing.some(offset => answerAt < 0 || offset <= answerAt)
    const imagePrompt = sameBlock ? block : answerAt < 0 && next && !next.text.trim() ? next : undefined
    // The number and stem can occupy separate cells of the same layout row.
    const combined = number && !imagePrompt && next && block.cell && !next.dataCell && !NUMBERED_QUESTION.test(next.text)
      ? findAnchor(prompt + ' ' + next.text) : undefined
    const position = combined ?? findAnchor(prompt)
    const onlyImage = number && imagePrompt && !inSolution
    if (onlyImage && position === undefined) {
      const id = imagePrompt.figures[0]?.id ?? crypto.randomUUID()
      current = imageOnlyQuestion(number, 'q_' + id, sourceSection)
      const at = lastPosition + 1
      imageOnlyByPosition.set(at, [...(imageOnlyByPosition.get(at) ?? []), current])
    } else if (typeof position === 'number' && position > lastPosition && !(number && inSolution && imagePrompt)) {
      current = questions[position]
      lastPosition = position
      inSolution = false
      // The generic parser can interpret "59." as a question whose stem is ".".
      if (onlyImage && NUMBER_ONLY.test(current.raw.trim().normalize('NFKC'))) {
        current = imageOnlyQuestion(number, current.id, sourceSection)
        replacements.set(position, current)
      }
    } else if (NUMBERED_QUESTION.test(prompt) || onlyImage) {
      current = undefined
    }
    for (const { id, offset } of block.figures) {
      if (inSolution || (answerAt >= 0 && offset > answerAt)) solutions.add(id)
    }
    if (current) {
      if (!inSolution && block.missing.some(offset => answerAt < 0 || offset <= answerAt)) missing.add(current.id)
      for (const figure of block.figures) {
        const attached = byQuestion.get(current.id) ?? { question: [], explanation: [] }
        // The offset counts preceding text. At equality the image comes BEFORE the answer marker.
        const target = inSolution || (answerAt >= 0 && figure.offset > answerAt) ? 'explanation' : 'question'
        attached[target].push(figure.id)
        // Mammoth omits images from the plain text. Only fill options whose own
        // label directly precedes this image, never infer a mapping by total count.
        const previous = blocks[blockIndex - 1]
        const adjacent = block.cell && previous?.cell && (previous.cell === block.cell || previous.cell.nextElementSibling === block.cell)
        const prefix = block.text.slice(0, figure.offset).normalize('NFKC')
        const optionText = !prefix.trim() && adjacent && !previous.figures.length && !previous.missing.length
          ? previous.text.normalize('NFKC') : prefix
        const label = target === 'question' && !block.dataCell && optionText.match(/(?:^|\s)([A-H])[.、]\s*$/i)?.[1].toUpperCase()
        if (label) {
          const labels = optionImages.get(current.id) ?? new Map<string, number[]>()
          labels.set(label, [...(labels.get(label) ?? []), attached.question.length])
          optionImages.set(current.id, labels)
        }
        byQuestion.set(current.id, attached)
        remaining.delete(figure.id)
      }
    }
    if (answerAt >= 0) inSolution = true
  }
  const attach = (question: ParsedQuestion) => {
    const figures = byQuestion.get(question.id)
    const checked = missing.has(question.id) ? quarantine(question, '部分 Word 题图无法读取，请核对原件。') : question
    if (!figures) return checked
    const labels = optionImages.get(question.id)
    const options = !labels ? question.options : question.options.map(option => {
      const positions = labels.get(option.label)
      if (!positions?.length || option.text.trim()) return option
      return { ...option, text: '见题图 ' + positions.join('、') }
    })
    return {
      ...checked, options,
      ...(figures.question.length ? { figureAssetIds: figures.question } : {}),
      ...(figures.explanation.length ? { explanationFigureAssetIds: figures.explanation } : {}),
    }
  }
  return {
    questions: [
      ...questions.flatMap((question, at) => [...(imageOnlyByPosition.get(at) ?? []), replacements.get(at) ?? question]),
      ...(imageOnlyByPosition.get(questions.length) ?? []),
    ].map(attach),
    unassignedFigureAssetIds: [...remaining],
    ...(solutions.size && { solutionFigureAssetIds: [...solutions] }),
  }
}
