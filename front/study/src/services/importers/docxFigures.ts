import { quarantine } from './sourceIntegrity'
import { maskPromptReferences } from '../parser/quotedLiterals'
import type { ImportedOcrAsset, ParsedQuestion } from '../../types'
import { annotatedChapterHeading, annotatedQuestionSection } from '../parser/annotatedQuestions'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'])
const FIGURE_SOURCE = 'data:,'
const MAX_FIGURE_BASE64_LENGTH = Math.ceil(25 * 1024 * 1024 / 3) * 4
const BLOCK_SELECTOR = 'p,li,td,th,caption,pre,h1,h2,h3,h4,h5,h6'
const ANSWER_HEADING = /^(?:第?[一二三四五六七八九十\d]+[.．、)）]\s*)?(?:(?:参考|标准)?答案(?:与解析|及解析|解析|部分|汇总|表)?|解析|参考解析|答案及评分标准|answers?|answer key)(?:\s*[（(][^）)]*[）)])?\s*[:：]?$/i
const QUESTION_HEADING = /^(?:[一二三四五六七八九十\d]+[.．、)）]\s*)?(?:试题|题目(?:部分)?|(?:单项|多项)?选择题|填空题|判断题|简答题|计算题|作图题|证明题|编程题)(?:[（(][^）)]*[）)])?\s*[:：]?$/
const ANSWER_START = /(^|[\s。；;])(?:参考答案|正确答案|标准答案|答案|参考解析|解题思路|解析|解答|回答|答|解|(?:reference\s+)?answer|explanation|solution)\s*[:：;；，]/i
export const isSolutionHeading = (text: string) => ANSWER_HEADING.test(text.trim().replace(/^#{1,6}\s+/, '').replace(/^【(.+)】$/, '$1'))
const NUMBERED_QUESTION = /^\s*(?:#{1,6}\s*)?(?:(?:第\s*\d+\s*题)[.．、:：]?|\d+\s*(?:[.．:：](?!\d)|[、)）]))\s*/
const NUMBER_ONLY = /^(?:第\s*)?(\d{1,3})(?:\s*题|[.．、)])?$/

type FigureBlock = {
  text: string
  figures: { id: string; offset: number }[]
  missing: number[]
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
  const rendered = await mammoth.convertToHtml({ arrayBuffer }, {
    convertImage,
    includeEmbeddedStyleMap: false,
    externalFileAccess: false,
  })
  signal?.throwIfAborted()
  return { html: rendered.value, figureAssets, unreadable }
}

function readBlocks(html: string | DocumentFragment, assetIds: Set<string>): FigureBlock[] {
  // Keep parsed HTML inert. Only text and the image IDs emitted by the converter are read.
  const template = document.createElement('template')
  if (typeof html === 'string') template.innerHTML = html
  const tree = document.createTreeWalker(typeof html === 'string' ? template.content : html, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
  const blocks: FigureBlock[] = []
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
      active = { text: '', figures: [], missing: [] }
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
  return blocks
}

function sourceKey(text: string) {
  return text.normalize('NFKC').replace(/^\s*#{1,6}\s*/, '').replace(/_{2,}/g, '').replace(/[|\-]+/g, '').replace(/\s+/g, '')
}

function anchorKey(text: string) {
  return sourceKey(text.normalize('NFKC').replace(NUMBERED_QUESTION, '').replace(/^\s*\(\d+\)\s*/, ''))
}

function claimAnchor(index: Map<string, number | null>, key: string, position: number) {
  if (!key) return
  const previous = index.get(key)
  index.set(key, previous === undefined || previous === position ? position : null)
}

function imageOnlyQuestion(number: string, figures: string[], sourceSection?: string): ParsedQuestion {
  const issue = '仅题号和图，缺少题干或标答。请对照原件补充，未推测答案。'
  return {
    id: `q_${figures[0]}`,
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
  const numberedAnchors = new Map<string, number | null>()
  const textAnchors = new Map<string, number | null>()
  questions.forEach((question, position) => {
    const first = question.raw.split('\n')[0]
    claimAnchor(numberedAnchors, sourceKey(first), position)
    claimAnchor(textAnchors, anchorKey(first), position)
    claimAnchor(textAnchors, anchorKey(question.stem), position)
  })

  const remaining = new Set(figureAssets.map(({ id }) => id))
  const byQuestion = new Map<string, { question: string[]; explanation: string[] }>()
  const solutions = new Set<string>()
  const missing = new Set<string>()
  const optionImages = new Map<string, Map<string, number[]>>()
  const imageOnlyByPosition = new Map<number, ParsedQuestion[]>()
  let current: ParsedQuestion | undefined
  let lastPosition = -1
  let questionSection = false
  let sourceSection: string | undefined
  let inSolution = false
  let answerSection = false
  const blocks = readBlocks(html, remaining)
  for (const [blockIndex, block] of blocks.entries()) {
    const text = block.text.trim()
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
      questionSection = true
      sourceSection = section?.label
      inSolution = false
      current = undefined
      continue
    }
    if (annotatedChapterHeading.test(text)) {
      answerSection = false
      questionSection = false
      sourceSection = undefined
      inSolution = false
      current = undefined
      continue
    }
    if (answerSection) {
      block.figures.forEach(({ id }) => solutions.add(id))
      continue
    }

    const answerStart = maskPromptReferences(block.text).match(ANSWER_START)
    const answerAt = answerStart?.index === undefined ? -1 : answerStart.index + answerStart[1].length
    const prompt = (answerAt < 0 ? block.text : block.text.slice(0, answerAt)).trim()
    const exact = numberedAnchors.get(sourceKey(prompt))
    const position = exact ?? textAnchors.get(anchorKey(prompt))
    if (typeof position === 'number' && position > lastPosition) {
      current = questions[position]
      lastPosition = position
      inSolution = false
    } else if (prompt) {
      const number = prompt.normalize('NFKC').match(NUMBER_ONLY)?.[1]
      const next = blocks[blockIndex + 1]
      const imagePrompt = block.figures.length ? block : next && !next.text.trim() ? next : undefined
      if (questionSection && !inSolution && number && imagePrompt?.figures.length) {
        current = imageOnlyQuestion(number, imagePrompt.figures.map(({ id }) => id), sourceSection)
        const at = lastPosition + 1
        imageOnlyByPosition.set(at, [...(imageOnlyByPosition.get(at) ?? []), current])
      } else if (NUMBERED_QUESTION.test(prompt.normalize('NFKC'))) {
        current = undefined
      }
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
        const prefix = block.text.slice(0, figure.offset).normalize('NFKC')
        const label = target === 'question' && prefix.match(/(?:^|\s)([A-H])[.、]\s*$/i)?.[1].toUpperCase()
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
      ...questions.flatMap((question, at) => [...(imageOnlyByPosition.get(at) ?? []), question]),
      ...(imageOnlyByPosition.get(questions.length) ?? []),
    ].map(attach),
    unassignedFigureAssetIds: [...remaining],
    ...(solutions.size && { solutionFigureAssetIds: [...solutions] }),
  }
}
