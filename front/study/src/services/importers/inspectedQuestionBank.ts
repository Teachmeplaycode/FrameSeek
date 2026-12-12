import type { ImportedText, ParsedQuestion } from '../../types'
import { withoutFencedCode } from '../parser/markdownFences'
import { annotatedAnswerMarker, annotatedQuestionSection } from '../parser/annotatedQuestions'
import { applyQuestionExplanation, normalizeQuestionText } from '../questions/questionExplanation'
import { questionFigureIds } from '../questions/questionFigureFields'
import { inspectBlankAnswer } from '../questions/blankAnswers'
import { canConfirmQuestionAnswer, canConfirmSuggestedAnswer, repairQuestionStructure } from '../questions/questionTypes'
import { importStudyFile } from './fileImporter'
import { buildQuestionsFromImport } from './importedQuestions'
import { validateIntakeQuestion } from './intakeQuestion'

const numberedLine = /^\s*(?:第\s*\d+\s*题|\d+\s*[.．、)）：:])/
const questionNumber = /^(?:第\s*[\d零〇一二三四五六七八九十百千两]+\s*题\s*[.、:)]?|\([\d零〇一二三四五六七八九十百千两]+\)|[\d零〇一二三四五六七八九十百千两]+\s*(?:[.](?!\d)|[、):]|$))\s*/
const punctuationOnly = /^[\s、。,.():;?!—-]*$/
const picturePlaceholder = /^\(?\s*(?:题目文字待核对|题干缺失|如图所示|(?:题目|题干)?(?:请)?[见看](?:原图|下图|题图|图)(?:\s*F?\d+)?(?:\s*\/\s*见题图\s*F?\d+)*)\s*\)?[。.]?$/i
const answerHeading = /^(?:(?:参考|标准)?答案(?:与解析|及解析|解析|部分|汇总|表)?|参考解析|answer key)(?:\s*\([^)]*\))?\s*:?$/i
const keyOf = (question: ParsedQuestion) => normalizeQuestionText(question.stem).replace(/_{2,}/g, '____').replace(/\s+/g, '')

function hasNoQuestionText(stem: string) {
  const body = normalizeQuestionText(stem).replace(questionNumber, '')
  return punctuationOnly.test(body) || picturePlaceholder.test(body) ||
    Boolean(annotatedQuestionSection(body)) || answerHeading.test(body) ||
    /^(?:参考答案|标准答案|答案|回答|答|answer)\s*[:;]/i.test(body)
}

function hasSourceAnswer(question: ParsedQuestion) {
  if (!question.sourceSection || !numberedLine.test(question.raw.normalize('NFKC'))) return false
  return withoutFencedCode(question.raw).split('\n').some((line) => annotatedAnswerMarker.test(line)) &&
    question.answerSource === 'source' && (canConfirmQuestionAnswer(question) || Boolean(inspectBlankAnswer(question)?.warning))
}

/** Trust unambiguous original fields, while retaining model corrections to malformed source rows. */
function applySourceFields(candidate: ParsedQuestion, source: ParsedQuestion) {
  let question: ParsedQuestion
  if (hasSourceAnswer(source)) {
    question = { ...source, id: candidate.id }
    // Keep an incomplete Word key visible. A model reconstruction is a proposal
    // until the learner accepts it, and can never displace a complete source key.
    if (inspectBlankAnswer(source)?.warning && candidate.type === 'blank') {
      const proposed = candidate.suggestedAnswer || candidate.answer
      if (proposed && canConfirmSuggestedAnswer({ ...source, suggestedAnswer: proposed })) {
        question.suggestedAnswer = proposed
        question.answerRepairNote = candidate.answerRepairNote
      }
    }
    applyQuestionExplanation(question, candidate)
  } else {
    question = { ...candidate, sourceSection: source.sourceSection ?? candidate.sourceSection }
    if (source.sourceSection && candidate.type !== source.type && !candidate.options.length && !source.options.length) {
      question.type = source.type
    }
  }
  question.figureAssetIds = source.figureAssetIds?.length ? source.figureAssetIds : candidate.figureAssetIds
  question.explanationFigureAssetIds = source.explanationFigureAssetIds?.length ? source.explanationFigureAssetIds : candidate.explanationFigureAssetIds
  return question
}

function indexUnique(rows: ParsedQuestion[]) {
  const byStem = new Map<string, ParsedQuestion | null>()
  for (const question of rows) {
    const key = keyOf(question)
    byStem.set(key, byStem.has(key) ? null : question)
  }
  return byStem
}

/** Fill independently proven Word omissions only when all model rows have an exact unique source anchor. */
export function reconcileInspectedWord(result: ImportedText, source: ImportedText): ImportedText {
  const modelRows = result.questions ?? []
  const sourceRows = buildQuestionsFromImport(source)
  const sourceByStem = indexUnique(sourceRows)
  const modelByStem = indexUnique(modelRows)
  const omitted = [...sourceByStem].filter(([key, row]) =>
    row && !modelByStem.has(key) && !hasNoQuestionText(row.stem))
  const covered = new Set<string>()
  const matched = new Map<string, ParsedQuestion>()
  const ordered = modelRows.map((question) => {
    const key = keyOf(question)
    const original = sourceByStem.get(key)
    if (!original || modelByStem.get(key) !== question) return question
    const modelText = normalizeQuestionText([question.stem, question.raw, question.passage ?? '',
      ...question.options.map((item) => item.text)].join(' ')).replace(/\s+/g, '')
    const combined = omitted.flatMap(([stem, row]) => {
      if (!row || !modelText.includes(stem)) return []
      covered.add(stem)
      return [row]
    })
    const recovered = combined.length ? { ...question, sourceSection: question.sourceSection ?? original.sourceSection,
      figureAssetIds: [...new Set([question, original, ...combined].flatMap((row) => row.figureAssetIds ?? []))],
      explanationFigureAssetIds: [...new Set([question, original, ...combined].flatMap((row) => row.explanationFigureAssetIds ?? []))],
    } : applySourceFields(question, original)
    matched.set(key, recovered)
    return recovered
  })
  if (!matched.size) return result
  let questions = ordered
  if (matched.size === modelRows.length) {
    questions = sourceRows.flatMap((original) => {
      const key = keyOf(original)
      const kept = matched.get(key)
      if (kept) return [kept]
      const imageOnly = original.figureAssetIds?.length && hasNoQuestionText(original.stem)
      if (sourceByStem.get(key) !== original || (!hasSourceAnswer(original) && !imageOnly) ||
        covered.has(key)) return []
      return [original]
    })
  }
  const assigned = new Set(questions.flatMap(questionFigureIds))
  const unassignedFigureAssetIds = [...new Set([...(result.unassignedFigureAssetIds ?? []), ...(source.unassignedFigureAssetIds ?? [])])].filter((id) => !assigned.has(id))
  const needed = new Set([...assigned, ...unassignedFigureAssetIds])
  const figureAssets = [...new Map([...(result.figureAssets ?? []), ...(source.figureAssets ?? [])]
    .filter((asset) => needed.has(asset.id)).map((asset) => [asset.id, asset])).values()]
  return { ...result, questions, figureAssets, unassignedFigureAssetIds,
    importWarnings: [...(result.importWarnings ?? []), ...(source.importWarnings ?? [])] }
}

export async function finishDocumentInspection(result: ImportedText, original: File, signal: AbortSignal): Promise<ImportedText> {
  let checked = result
  if (/\.docx$/i.test(original.name)) {
    if (result.sourceLayout?.kind === 'annotated-docx') {
      const source = await importStudyFile(original, { textOcrEnabled: false, documentEdits: result.sourceLayout.edits }, signal)
      const backendBlanks = result.text?.match(/_{2,}/g)?.length ?? 0
      const localBlanks = source.text.match(/_{2,}/g)?.length ?? 0
      const effectiveSource = result.text?.trim() && backendBlanks > localBlanks
        ? { ...source, text: result.text }
        : source
      checked = { ...effectiveSource, questions: buildQuestionsFromImport(effectiveSource),
        importWarnings: [...(result.importWarnings ?? []), ...(source.importWarnings ?? [])] }
    } else if (result.questions?.length) {
      try {
        const source = await importStudyFile(original, { textOcrEnabled: false }, signal)
        checked = reconcileInspectedWord(result, source)
      } catch {
        signal.throwIfAborted()
        // Other Word encodings can still have a valid, repaired server result.
      }
    }
  }
  signal.throwIfAborted()
  const available = new Set(checked.figureAssets?.map((asset) => asset.id))
  const questions = (checked.questions ?? []).flatMap((question) => {
    const row = repairQuestionStructure({ ...question, warnings: [...question.warnings] })
    if (hasNoQuestionText(question.stem)) {
      if (!question.figureAssetIds?.some((id) => available.has(id))) return []
      row.stem = '题目见原图'
    }
    if (!row.answerNeedsReview && !row.optionNeedsReview) validateIntakeQuestion(row)
    return [row]
  })
  if (!questions.length) throw Object.assign(new Error('检查后未找到有题干或题图的题目，原文件已保留。'), { terminal: true })
  return { ...checked, questions }
}
