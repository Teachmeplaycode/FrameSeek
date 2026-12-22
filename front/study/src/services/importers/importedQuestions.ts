import type { ImportedText, OcrPage, ParsedQuestion } from '../../types'
import { supportsWorkbench } from '../workbench/schema'
import { parseQuestions } from '../parser/questionParser'
import { questionFigureFields } from '../questions/questionFigureFields'
import { canConfirmQuestionAnswer, repairQuestionStructure, restoreQuestionType } from '../questions/questionTypes'
import { inspectImportedRow } from './sourceIntegrity'
import {
  attachOcrVisuals,
  questionsFromOcrPages,
} from './ocrVisuals'

/** Check new bank rows against the figures that will actually be available for practice. */
export function buildQuestionsFromImport(
  imported: ImportedText,
  resolveFigureId?: (id: string) => string | undefined,
  existingPageIds: string[] = [],
): ParsedQuestion[] {
  const pending = new Set(imported.unassignedFigureAssetIds)
  const pages = imported.ocr && new Set([...existingPageIds, ...imported.ocr.assets.map(asset => asset.id)])
  const available = !resolveFigureId && (imported.figureAssets || imported.ocr)
    ? new Set(imported.figureAssets?.map(asset => asset.id)) : undefined
  const resolve = resolveFigureId ?? ((id: string) => available && !available.has(id) ? undefined : id)
  return parseImportedQuestions(imported).map((row) => {
    const question = { ...row }
    if (row.workbench && !supportsWorkbench(row)) delete question.workbench
    let lostFigure = false
    if (pages && row.visual && !pages.has(row.visual.assetId) && !row.ignored) {
      question.ocrReviewState = 'needs_review'
      question.warnings = [...new Set(['原页图像缺失，请重新导入。', ...question.warnings])]
    }
    for (const field of questionFigureFields) {
      const ids = row[field]
      if (!ids) continue
      const mapped = new Set<string>()
      for (const id of ids) {
        const stored = pending.has(id) ? undefined : resolve(id)
        if (stored) mapped.add(stored)
        else if (field === 'figureAssetIds') lostFigure = true
        else question.warnings = [...new Set(['解析图未能载入，请对照原文核对。', ...question.warnings])]
      }
      question[field] = [...mapped]
    }
    return imported.knowledge?.length && !question.noteSource ? question : inspectImportedRow(question, lostFigure)
  })
}

/** Recognize explicit Word exports without treating every numbered handout as a question bank. */
export function isAnnotatedWordBank(imported: ImportedText): boolean {
  if (!/\.docx?$/i.test(imported.sourceFile)) return false
  const marker = /^[^\S\r\n]*(?:正确答案|标准答案|参考答案|答案)[^\S\r\n]*[:：]/gm
  const count = imported.text.match(marker)?.length
  if (!count || imported.importWarnings?.length || imported.unassignedFigureAssetIds?.length) return false
  const rows = buildQuestionsFromImport(imported)
  return rows.length === count && rows.every(row =>
    !row.optionNeedsReview && row.verification?.status !== 'needs_review' &&
    ((row.type === 'choice' && !row.answerNeedsReview && canConfirmQuestionAnswer(row)) || row.type === 'blank') && row.answerSource === 'source' &&
    row.answer.trim() && row.raw.match(marker)?.length === 1)
}

export function parseImportedQuestions(imported: ImportedText): ParsedQuestion[] {
  if (imported.questions) return imported.questions.map((question) => repairQuestionStructure(restoreQuestionType(question)))
  if (!imported.ocr) return parseQuestions(imported.text)
  if (imported.ocr.sourceKind === 'image') return questionsFromOcrPages(imported.ocr.pages, 'image')
  return buildQuestionsFromOcrPages(
    imported.ocr.pages,
    imported.ocr.sourceKind === 'text' ? 'synthetic_text' : 'ocr',
    imported.text,
  )
}

export function buildQuestionsFromOcrPages(
  pages: OcrPage[],
  source: 'ocr' | 'synthetic_text',
  fallbackText = '',
): ParsedQuestion[] {
  if (source === 'ocr' && pages.length) return questionsFromOcrPages(pages)

  const parsed = parseQuestions(fallbackText || textFromOcrPages(pages))
  return attachOcrVisuals(parsed, pages, source)
}

function textFromOcrPages(pages: OcrPage[]): string {
  return pages
    .map((page) => page.lines
      .filter((line) => line.text.trim() && line.confidence >= 0.35)
      .map((line) => line.text)
      .join('\n'))
    .filter(Boolean)
    .join('\n\n')
}
