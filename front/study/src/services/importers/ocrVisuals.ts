import { maskPromptReferences } from '../parser/quotedLiterals'
import type { ImportedOcrAsset, OcrBox, OcrLine, OcrPage, ParsedQuestion, QuestionVisual, StudyAsset } from '../../types'
import { promptNeedsImage } from './conditionReference'
import { hasCompleteChoiceOptions, repairQuestionStructure, canConfirmQuestionAnswer } from '../questions/questionTypes'
import { visualQuestionStem } from '../questions/visualQuestion'

type PositionedLine = OcrLine & {
  page: OcrPage
}

export function attachOcrVisuals(questions: ParsedQuestion[], pages: OcrPage[], source: QuestionVisual['source']): ParsedQuestion[] {
  if (!pages.length) return questions

  const lines = pages.flatMap((page) => page.lines.map((line) => ({ ...line, page })))
  let cursor = 0

  return questions.map((question) => {
    const matched = matchLinesForQuestion(question, lines, cursor)
    if (matched.length) {
      const lastIndex = lines.findIndex((line) => line.page.pageNumber === matched[matched.length - 1].page.pageNumber && line.id === matched[matched.length - 1].id)
      cursor = Math.max(cursor, lastIndex + 1)
    }

    const visual = createQuestionVisual(matched, source)
    if (!visual) return question

    return {
      ...question,
      visual,
      confidence: Math.max(question.confidence, visual.confidence),
    }
  })
}

// Match a printed label, not the first word of a prompt such as “解析几何” or “Answering”.
const answerLine = /(?:^|[^a-zA-Z])[【\[]?\s*(?:(?:参考|标准|正确)?答案(?:与解析|及解析)?|解析|解答|答|answers?(?:\s*&\s*explanation)?|solution|explanation)(?:\s*[:：】\]]|\s*$|\s*[A-H√×对错]\s*$)/iu

function validBox(box: OcrBox) {
  return box && [box.x, box.y, box.width, box.height].every(Number.isFinite)
    && box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0
    && box.x + box.width <= 1.000001 && box.y + box.height <= 1.000001
}

function containsCenter(box: OcrBox, target: OcrBox) {
  const x = target.x + target.width / 2
  const y = target.y + target.height / 2
  return x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height
}

// Do not infer column order here. A crop should not swallow the centre of a
// different prompt or a printed answer, even on older unsegmented responses.
export function cropConflict(visual: QuestionVisual, page: OcrPage, others: QuestionVisual[]) {
  if (!validBox(visual.box)) return '题框范围无效，请重新框选。'
  if (others.some(other => other.assetId === page.assetId && containsCenter(visual.box, other.box))) {
    return '题框包含其他题目，请调整范围。'
  }
  if (page.lines.some(line => containsCenter(visual.box, line.box) && answerLine.test(maskPromptReferences(line.text)))) {
    return '题框可能包含答案或解析，请调整范围。'
  }
  return ''
}

export function questionsFromOcrPages(pages: OcrPage[], source: 'pdf' | 'image' = 'pdf'): ParsedQuestion[] {
  return pages.flatMap(page => {
    if (page.engine === 'pending') return []
    const candidates = page.candidates ?? []
    if (!candidates.length) {
      // Keep a failed or textless scan alongside well-formed pages. A temporary
      // first-page render does not become a permanent full-page question.
      const [row] = imagePagesToQuestions([page])
      if (source === 'pdf' || page.pageReviewState !== 'confirmed') {
        row.ignored = false
        row.enabled = true
        row.ocrReviewState = 'needs_review'
        row.warnings = ['未能分出单题。请对照原页调整题框，或添加框选后忽略整页。']
      }
      return [row]
    }
    return candidates.map((c, index): ParsedQuestion => {
      const ignored = c.ignored || c.reviewState === 'ignored'
      const structured = Boolean(c.stem.trim() || c.options.length || c.answer.trim())
      const visual: QuestionVisual = {
        ...c.visual, engine: c.engine, assetId: page.assetId, pageNumber: page.pageNumber,
        pageWidth: page.width, pageHeight: page.height,
        ...(structured && { structured: true }),
        ...(c.hidePreview && { hidePreview: true }),
        ...(c.engine === 'pdf_text' && c.hasPromptFigure === false && { textOnly: true }),
      }
      const warning = new Set(c.warnings)
      if (structured && !c.stem.trim()) warning.add('题框缺少文字题干，请核对原页。')
      if (c.visual.assetId !== page.assetId || c.visual.pageNumber !== page.pageNumber || c.pageNumber !== page.pageNumber) {
        warning.add('题框与原页不一致，请核对题目范围。')
      }
      if (!validBox(visual.box)) {
        warning.add('题框超出原页，请重新框选。')
        visual.box = { x: 0, y: 0, width: 1, height: 1 }
      }
      const conflict = cropConflict(visual, page, candidates.filter(other => other !== c && !other.ignored).map(other => other.visual))
      if (conflict) warning.add(conflict)
      if (!c.hasPromptFigure && !c.figureAssetIds?.length && promptNeedsImage(c)) {
        warning.add('题干提到图表，但没有定位到对应图表。请核对题框是否包含完整条件。')
      }
      if (c.engine !== 'pdf_text' && !ignored) warning.add('请对照原页核对识别结果和题框。')
      const row: ParsedQuestion = {
        id: `q_${page.pageNumber}_${c.id}`,
        type: structured ? c.type : 'short',
        stem: c.stem.trim() ? c.stem : visualQuestionStem(page.pageNumber, index + 1),
        options: c.options.map(option => ({ ...option })),
        answer: c.answer, ...(c.answer.trim() && { answerSource: 'source' }),
        explanation: c.explanation, figureAssetIds: c.figureAssetIds, explanationFigureAssetIds: c.explanationFigureAssetIds,
        raw: c.raw, confidence: c.confidence, warnings: [...warning], enabled: !ignored, ignored, visual,
        ocrReviewState: ignored ? 'ignored' : warning.size || c.hidePreview || c.reviewState !== 'confirmed' ? 'needs_review' : 'confirmed',
      }
      if (structured && c.type === 'choice' && !canConfirmQuestionAnswer(row)) {
        if (!hasCompleteChoiceOptions(c.options)) row.optionNeedsReview = true
        row.answerNeedsReview = true
      }
      return repairQuestionStructure(row)
    })
  })
}

export function imagePagesToQuestions(pages: OcrPage[]): ParsedQuestion[] {
  return pages.map((page) => {
    const ignored = page.pageReviewState === 'ignored'

    return {
      id: `q_${page.pageNumber}_image`,
      type: 'short',
      stem: `第 ${page.pageNumber} 页图片题`,
      options: [],
      answer: '',
      raw: '',
      confidence: 1,
      warnings: [],
      enabled: !ignored,
      ignored,
      ocrReviewState: ignored ? 'ignored' : 'confirmed',
      visual: {
        source: 'ocr',
        assetId: page.assetId,
        pageNumber: page.pageNumber,
        pageWidth: page.width,
        pageHeight: page.height,
        box: { x: 0, y: 0, width: 1, height: 1 },
        lineIds: [],
        confidence: 1,
        engine: page.engine ?? 'manual',
      },
    } satisfies ParsedQuestion
  })
}

export function importedAssetsToStudyAssets(assets: ImportedOcrAsset[], studySetId: string, createdAt = Date.now()): StudyAsset[] {
  return assets.map((asset) => ({
    id: asset.id,
    studySetId,
    mimeType: asset.mimeType,
    width: asset.width,
    height: asset.height,
    blob: dataUrlToBlob(asset.dataUrl),
    createdAt,
  }))
}

export function unionBoxes(boxes: OcrBox[], padding = 0.012): OcrBox {
  if (!boxes.length) return { x: 0, y: 0, width: 1, height: 1 }
  const left = Math.max(0, Math.min(...boxes.map((box) => box.x)) - padding)
  const top = Math.max(0, Math.min(...boxes.map((box) => box.y)) - padding)
  const right = Math.min(1, Math.max(...boxes.map((box) => box.x + box.width)) + padding)
  const bottom = Math.min(1, Math.max(...boxes.map((box) => box.y + box.height)) + padding)

  return {
    x: round(left),
    y: round(top),
    width: round(Math.max(0.01, right - left)),
    height: round(Math.max(0.01, bottom - top)),
  }
}

function matchLinesForQuestion(question: ParsedQuestion, lines: PositionedLine[], startIndex: number): PositionedLine[] {
  const target = searchableQuestionText(question)
  if (!target || !question.stem.trim()) return []
  const stem = normalize(question.stem)
  const anchors = lines.slice(startIndex).filter(line => {
    const text = normalize(line.text)
    return text && (text.includes(stem) || (text.length >= 5 && stem.startsWith(text)))
  })
  if (anchors.length !== 1) return []
  startIndex = lines.indexOf(anchors[0])
  const matches: PositionedLine[] = []

  for (let index = startIndex; index < lines.length; index += 1) {
    const lineText = normalize(lines[index].text)
    if (!lineText) continue

    if (index === startIndex || target.includes(lineText)) {
      matches.push(lines[index])
      continue
    }

    if (matches.length > 0) break
  }

  return samePageLines(matches)
}

function searchableQuestionText(question: ParsedQuestion): string {
  return normalize([
    question.stem,
    question.options.map((option) => `${option.label}${option.text}`).join(' '),
  ].filter(Boolean).join(' '))
}

function samePageLines(lines: PositionedLine[]): PositionedLine[] {
  const pageNumber = lines[0]?.page.pageNumber
  return lines.filter((line) => line.page.pageNumber === pageNumber)
}

function createQuestionVisual(lines: PositionedLine[], source: QuestionVisual['source']): QuestionVisual | undefined {
  const page = lines[0]?.page
  if (!page) return undefined

  const confidence = lines.reduce((sum, line) => sum + line.confidence, 0) / Math.max(1, lines.length)

  return {
    source,
    assetId: page.assetId,
    pageNumber: page.pageNumber,
    pageWidth: page.width,
    pageHeight: page.height,
    box: unionBoxes(lines.map((line) => line.box)),
    lineIds: lines.map((line) => line.id),
    confidence: Number(confidence.toFixed(2)),
  }
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [meta, data] = dataUrl.split(',')
  const mimeType = meta.match(/^data:([^;]+)/)?.[1] ?? 'application/octet-stream'

  if (meta.includes(';base64')) {
    const bytes = atob(data)
    const buffer = new Uint8Array(bytes.length)
    for (let index = 0; index < bytes.length; index += 1) {
      buffer[index] = bytes.charCodeAt(index)
    }
    return new Blob([buffer], { type: mimeType })
  }

  return new Blob([decodeURIComponent(data ?? '')], { type: mimeType })
}

function normalize(value: string): string {
  return value.replace(/\s+/g, '').replace(/[：:。.)）(（、]/g, '').toLowerCase()
}

function round(value: number): number {
  return Number(value.toFixed(6))
}
