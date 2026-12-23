import { publicStudyMode } from '../studyIdentity'
import { ExplanationImageError } from '../questions/questionFigureFields'
import { studyFetch } from '../studyFetch'
import { allBlocks, materialText, supportsWorkbench } from '../workbench/spec'
import { isMathQuestionType, isMathImage, mathResponse } from '../questions/mathResponse'
import { isChoiceQuestion } from '../questions/visualQuestion'
import { parseRichTextBlocks } from '../questions/richTextBlocks'
import type { GradeStatus, OcrBox, ParsedQuestion, QuizQuestion } from '../../types'

export type SearchMode = 'local' | 'auto' | 'verify'
type Evidence = { status: string; message: string; sources: { title: string; url: string }[] }

export type TutorMessage = {
  revealed?: boolean
  evidence?: Evidence
  id: string
  role: 'user' | 'assistant'
  content: string
  model?: string
  provider?: string
}

export type TutorImagePayload = {
  label: string
  dataUrl: string
}

export type TutorAskRequest = {
  question: QuizQuestion | ParsedQuestion
  assetUrls?: Record<string, string>
  userAnswer?: string | string[]
  expectedAnswer?: string
  explanation?: string
  status?: GradeStatus
  revealAnswer: boolean
  context?: string
  searchMode?: SearchMode
  prompt: string
  history: Pick<TutorMessage, 'role' | 'content'>[]
  model?: string
  signal?: AbortSignal
}

export type TutorAskResult = {
  evidence?: Evidence
  answer: string
  provider?: string
  model?: string
}

export type TutorInlineSeg =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'code'; text: string }

export type TutorRenderedBlock =
  | { kind: 'heading'; level: number; runs: TutorInlineSeg[] }
  | { kind: 'list'; ordered: boolean; items: TutorInlineSeg[][] }
  | { kind: 'paragraph'; runs: TutorInlineSeg[] }
  | { kind: 'rich'; raw: string }

const SUPPORTED_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,/i
const MAX_TUTOR_IMAGES = 4
const MAX_IMAGE_SIDE = 1600
const MAX_EXPLANATION_IMAGES = 1 + 8 // One prompt and choices A–H.
const MAX_EXPLANATION_PIXELS = 4 * MAX_IMAGE_SIDE ** 2
type ImageRef = { label: string; url: string; crop?: OcrBox }

export function formatUserAnswerForTutor(question: QuizQuestion | ParsedQuestion, value: string | string[] | undefined): string {
  if (value === undefined) return ''
  if (question.workbench && Array.isArray(value)) return value[1] ?? ''
  if (isMathQuestionType(question.type) || (question.type === 'short' && Array.isArray(value) && isMathImage(value[2] ?? ''))) {
    const [, working, image] = mathResponse(value, isMathQuestionType(question.type) ? question.type : 'proof')
    const parts = [working.trim()]
    if (isMathImage(image)) parts.push('（含作答手写图）')
    return parts.filter(Boolean).join(' ')
  }
  const text = Array.isArray(value) ? value.map((item, idx) => `第${idx + 1}空：${item || '（空）'}`).join('；') : value
  if (!text.trim()) return ''
  if (question.type === 'true_false') {
    if (text === '√') return '正确'
    if (text === '×') return '错误'
  }
  if (isChoiceQuestion(question) && question.options.length) {
    const labels = /^[A-H]+$/i.test(text.trim()) ? [...text.trim().toUpperCase()] : [text.trim()]
    return labels
      .map((label) => {
        const option = question.options.find((item) => item.label.toUpperCase() === label.toUpperCase())
        return option ? `${option.label}. ${option.text}` : label
      })
      .join('；')
  }
  return text
}

function promptImageRefs(
  question: QuizQuestion | ParsedQuestion,
  assetUrls: Record<string, string> | undefined,
): ImageRef[] {
  const refs: ImageRef[] = []
  const visual = question.visual
  const solutions = new Set(question.explanationFigureAssetIds)
  if (visual && !visual.hidePreview && visual.source !== 'synthetic_text' && assetUrls?.[visual.assetId] && !solutions.has(visual.assetId)) {
    refs.push({ label: '题干截图', url: assetUrls[visual.assetId], crop: visual.box })
  }
  const seenUrls = new Set<string>(refs.map((item) => item.url))
  const figIds = question.figureAssetIds ?? []
  figIds.forEach((id, idx) => {
    const url = assetUrls?.[id]
    if (url && !solutions.has(id) && !seenUrls.has(url)) {
      seenUrls.add(url)
      refs.push({ label: figIds.length === 1 ? '题干附图' : `题干附图 ${idx + 1}`, url })
    }
  })
  return refs
}

export function listQuestionImageRefs(
  question: QuizQuestion | ParsedQuestion,
  assetUrls: Record<string, string> | undefined,
  userAnswer: string | string[] | undefined,
  revealAnswer: boolean,
): ImageRef[] {
  const refs = promptImageRefs(question, assetUrls)
  const visual = question.visual
  const seenUrls = new Set(refs.map(item => item.url))
  if (revealAnswer) {
    const expIds = question.explanationFigureAssetIds ?? []
    expIds.forEach((id, idx) => {
      const url = assetUrls?.[id]
      if (url && !seenUrls.has(url)) {
        seenUrls.add(url)
        refs.push({ label: expIds.length === 1 ? '解析附图' : `解析附图 ${idx + 1}`, url })
      }
    })
  }
  if (question.workbench && Array.isArray(userAnswer)) {
    allBlocks(question.workbench).forEach((block, i) => {
      const url = userAnswer[i + 2]
      if (block.kind === 'text' && url && isMathImage(url)) refs.push({ label: Array.from('学生作答图 · ' + block.label).slice(0, 60).join(''), url })
    })
  } else if (isMathQuestionType(question.type) || (visual && visual.source !== 'synthetic_text') ||
    (question.type === 'short' && Array.isArray(userAnswer) && isMathImage(userAnswer[2] ?? ''))) {
    const [, , attachment] = mathResponse(userAnswer, isMathQuestionType(question.type) ? question.type : 'proof')
    if (isMathImage(attachment) && !seenUrls.has(attachment)) {
      seenUrls.add(attachment)
      refs.push({ label: '学生作答图', url: attachment })
    }
  }
  return refs.slice(0, MAX_TUTOR_IMAGES)
}

export function countQuestionImages(
  question: QuizQuestion | ParsedQuestion,
  assetUrls: Record<string, string> | undefined,
  userAnswer: string | string[] | undefined,
  revealAnswer: boolean,
): number {
  return listQuestionImageRefs(question, assetUrls, userAnswer, revealAnswer).length
}

export async function encodeImageUrlToDataUrl(url: string, crop?: OcrBox, maxSide = MAX_IMAGE_SIDE): Promise<string | null> {
  if (!url) return null
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const natW = image.naturalWidth
    const natH = image.naturalHeight
    if (!natW || !natH) {
      return !crop && SUPPORTED_DATA_URL_RE.test(url) ? url : null
    }
    const left = crop ? Math.max(0, Math.floor(crop.x * natW)) : 0
    const top = crop ? Math.max(0, Math.floor(crop.y * natH)) : 0
    const cw = crop ? Math.min(Math.ceil(crop.width * natW), natW - left) : natW
    const ch = crop ? Math.min(Math.ceil(crop.height * natH), natH - top) : natH
    if (cw <= 0 || ch <= 0) return null
    const scale = Math.min(1, maxSide / Math.max(cw, ch))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(cw * scale))
    canvas.height = Math.max(1, Math.round(ch * scale))
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) {
      return !crop && SUPPORTED_DATA_URL_RE.test(url) ? url : null
    }
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(image, left, top, cw, ch, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', 0.92)
  } catch {
    return !crop && SUPPORTED_DATA_URL_RE.test(url) ? url : null
  }
}

export async function collectQuestionImages(
  question: QuizQuestion | ParsedQuestion,
  assetUrls: Record<string, string> | undefined,
  userAnswer: string | string[] | undefined,
  revealAnswer: boolean,
): Promise<TutorImagePayload[]> {
  return encodeRefs(listQuestionImageRefs(question, assetUrls, userAnswer, revealAnswer))
}

/** A blind explanation needs every prompt image, without the tutor's four-image truncation. */
export async function collectExplanationImages(question: ParsedQuestion, assetUrls: Record<string, string>) {
  const refs = promptImageRefs(question, assetUrls)
  if (!refs.length) return []
  if (refs.length > MAX_EXPLANATION_IMAGES) throw new ExplanationImageError('单题解析最多支持 9 张题图')
  // Share the original pixel budget. Do not decode nine full-size originals simultaneously.
  const side = Math.min(MAX_IMAGE_SIDE, Math.floor(Math.sqrt(MAX_EXPLANATION_PIXELS / refs.length)))
  const images: TutorImagePayload[] = []
  for (let i = 0; i < refs.length; i += MAX_TUTOR_IMAGES) {
    const group = refs.slice(i, i + MAX_TUTOR_IMAGES)
    const encoded = await encodeRefs(group, side)
    if (encoded.length !== group.length) return []
    images.push(...encoded)
  }
  return images
}

async function encodeRefs(refs: ImageRef[], maxSide = MAX_IMAGE_SIDE): Promise<TutorImagePayload[]> {
  const resolved = await Promise.all(
    refs.map(async (item) => {
      const dataUrl = await encodeImageUrlToDataUrl(item.url, item.crop, maxSide)
      return dataUrl ? { label: item.label, dataUrl } : null
    }),
  )
  return resolved.filter((item): item is TutorImagePayload => item !== null)
}

export function parseTutorInline(text: string): TutorInlineSeg[] {
  if (!text) return []
  const segs: TutorInlineSeg[] = []
  const tokenRe = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*/g
  let last = 0
  for (const match of text.matchAll(tokenRe)) {
    const start = match.index ?? 0
    if (start > last) segs.push({ kind: 'text', text: text.slice(last, start) })
    if (match[1] !== undefined) segs.push({ kind: 'code', text: match[1] })
    else if (match[2] !== undefined) segs.push({ kind: 'bold', text: match[2] })
    last = start + match[0].length
  }
  if (last < text.length) segs.push({ kind: 'text', text: text.slice(last) })
  return segs
}

export function parseTutorMarkdown(raw: string): TutorRenderedBlock[] {
  if (!raw.trim()) return []
  const richBlocks = parseRichTextBlocks(raw)
  const out: TutorRenderedBlock[] = []

  for (const block of richBlocks) {
    if (block.kind === 'code') {
      out.push({ kind: 'rich', raw: `\`\`\`${block.language}\n${block.code}\n\`\`\`` })
      continue
    }
    if (block.kind === 'table') {
      const header = `| ${block.headers.join(' | ')} |`
      const sep = `| ${block.headers.map(() => '---').join(' | ')} |`
      const rows = block.rows.map((r) => `| ${r.join(' | ')} |`)
      out.push({ kind: 'rich', raw: [header, sep, ...rows].join('\n') })
      continue
    }

    const lines = block.text.split('\n')
    let paraLines: string[] = []
    let listState: { ordered: boolean; items: TutorInlineSeg[][] } | null = null

    const flushPara = () => {
      if (!paraLines.length) return
      const joined = paraLines.join('\n').trim()
      if (joined) out.push({ kind: 'paragraph', runs: parseTutorInline(joined) })
      paraLines = []
    }
    const flushList = () => {
      if (listState && listState.items.length) out.push({ kind: 'list', ...listState })
      listState = null
    }

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) {
        flushPara()
        flushList()
        continue
      }
      const heading = trimmed.match(/^(#{1,4})\s+(.+)$/)
      if (heading) {
        flushPara()
        flushList()
        out.push({ kind: 'heading', level: heading[1].length, runs: parseTutorInline(heading[2].trim()) })
        continue
      }
      const ul = trimmed.match(/^[-*•]\s+(.+)$/)
      if (ul) {
        flushPara()
        if (!listState || listState.ordered) {
          flushList()
          listState = { ordered: false, items: [] }
        }
        listState.items.push(parseTutorInline(ul[1].trim()))
        continue
      }
      const ol = trimmed.match(/^\d+[.、)]\s+(.+)$/)
      if (ol) {
        flushPara()
        if (!listState || !listState.ordered) {
          flushList()
          listState = { ordered: true, items: [] }
        }
        listState.items.push(parseTutorInline(ol[1].trim()))
        continue
      }
      if (listState) flushList()
      paraLines.push(line)
    }
    flushPara()
    flushList()
  }
  return out
}

export async function askQuestionTutor(request: TutorAskRequest): Promise<TutorAskResult> {
  const { question } = request
  const cloze = 'cloze' in question ? question.cloze : undefined
  const fallbackReference = cloze ? cloze.blanks.map((blank) => blank.answer).join('；') : question.answer
  const reference = request.expectedAnswer?.trim() || fallbackReference || ''
  const explanation = request.explanation?.trim() || question.explanation || ''
  const isCorrect = request.status === 'correct' ? true : request.status === 'wrong' || request.status === 'partial' ? false : null
  const images = await collectQuestionImages(question, request.assetUrls, request.userAnswer, request.revealAnswer)

  let response: Response
  try {
    response = await studyFetch('/api/assist/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: request.signal,
      body: JSON.stringify({
        type: question.type,
        stem: question.stem.slice(0, 4000),
        options: question.options.slice(0, 12).map((opt) => `${opt.label}. ${opt.text}`.slice(0, 500)),
        passage: question.passage?.slice(0, 6000) ?? '',
        materials: supportsWorkbench(question, question.workbench) ? materialText(question.workbench) : undefined,
        reference: request.revealAnswer ? reference.slice(0, 4000) : '',
        explanation: request.revealAnswer ? explanation.slice(0, 4000) : '',
        searchMode: request.searchMode ?? 'local',
        userAnswer: formatUserAnswerForTutor(question, request.userAnswer).slice(0, 4000),
        isCorrect: request.revealAnswer ? isCorrect : null,
        revealAnswer: request.revealAnswer,
        context: request.revealAnswer ? (request.context ?? '').slice(0, 2000) : '',
        question: request.prompt.trim().slice(0, 1000),
        history: request.history.slice(-10).map((turn) => ({ role: turn.role, content: turn.content.slice(0, 4000) })),
        images,
        model: request.model ?? '',
      }),
    })
  } catch (cause) {
    if (request.signal?.aborted) throw cause
    throw new Error(publicStudyMode() ? '连接不到帧寻，请检查网络后重试' : '连接不到本地后端，请确认服务已启动')
  }

  if (response.status === 404) {
    throw new Error(publicStudyMode() ? '学习服务暂不可用，请刷新后重试' : '后端还是旧版本，请重启服务后重试')
  }
  const payload = await response.json().catch(() => null)
  if (!response.ok || typeof payload?.answer !== 'string') {
    throw new Error(typeof payload?.detail === 'string' ? payload.detail : 'AI 答疑暂时不可用')
  }
  return {
    answer: payload.answer,
    evidence: payload.evidence && typeof payload.evidence.message === 'string' && Array.isArray(payload.evidence.sources)
      ? { ...payload.evidence, sources: payload.evidence.sources.filter((item: unknown) => {
        if (!item || typeof item !== 'object' || !('url' in item) || typeof item.url !== 'string') return false
        try {
          const url = new URL(item.url)
          return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
        } catch { return false }
      }) } : undefined,
    provider: typeof payload.provider === 'string' ? payload.provider : undefined,
    model: typeof payload.model === 'string' ? payload.model : undefined,
  }
}
