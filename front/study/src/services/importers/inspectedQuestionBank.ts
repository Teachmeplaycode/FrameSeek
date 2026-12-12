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
import { choiceConflict, inspectImportedRow, planSourceRepair, quarantine, sourceCandidates, sourceFigureFields, stemKey as keyOf } from './sourceIntegrity'

const numberedLine = /^\s*(?:第\s*\d+\s*题|\d+\s*[.．、)）：:])/
const questionNumber = /^(?:第\s*[\d零〇一二三四五六七八九十百千两]+\s*题\s*[.、:)]?|\([\d零〇一二三四五六七八九十百千两]+\)|[\d零〇一二三四五六七八九十百千两]+\s*(?:[.](?!\d)|[、):]|$))\s*/
const punctuationOnly = /^[\s、。,.():;?!—-]*$/
const picturePlaceholder = /^\(?\s*(?:题目文字待核对|题干缺失|如图所示|(?:题目|题干)?(?:请)?[见看](?:原图|下图|题图|图)(?:\s*F?\d+)?(?:\s*\/\s*见题图\s*F?\d+)*)\s*\)?[。.]?$/i
const answerHeading = /^(?:(?:参考|标准)?答案(?:与解析|及解析|解析|部分|汇总|表)?|参考解析|answer key)(?:\s*\([^)]*\))?\s*:?$/i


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
  if (candidate.verification?.manuallyConfirmed) return candidate
  if (source.answerNeedsReview && !source.answer.trim() && source.figureAssetIds?.length && hasNoQuestionText(source.stem)) {
    // A diagram behind a bare number supplies neither a verified prompt nor a key.
    return { ...source, id: candidate.id }
  }
  if (source.type === 'choice' && source.answerNeedsReview && !source.answer.trim() && !source.optionNeedsReview) {
    question = { ...source, id: candidate.id }
    const proposed = candidate.suggestedAnswer || candidate.answer
    const options = candidate.suggestedOptions ?? candidate.options
    if (proposed && JSON.stringify(options) === JSON.stringify(source.options) &&
      canConfirmSuggestedAnswer({ ...source, suggestedAnswer: proposed })) {
      question.suggestedAnswer = proposed
      question.answerRepairNote = candidate.answerRepairNote || candidate.explanation
    }
  } else if (choiceConflict(candidate, source)) {
    question = quarantine(candidate, '选项答案与原件不一致，请核对后确认。')
    question.suggestedAnswer = source.answer
    question.suggestedOptions = source.options
  } else if (source.optionNeedsReview) {
    question = quarantine(candidate, '原件的选项标号不完整，请核对后确认。', true)
  } else if (hasSourceAnswer(source)) {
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
  // If the source has an image, both roles are authoritative, including an empty side.
  Object.assign(question, sourceFigureFields(questionFigureIds(source).length ? source : candidate))
  return question
}

function groupRows(rows: ParsedQuestion[]) {
  const grouped = new Map<string, ParsedQuestion[]>()
  for (const row of rows) {
    const key = keyOf(row)
    const items = grouped.get(key) ?? []
    items.push(row)
    grouped.set(key, items)
  }
  return grouped
}

/** Fill independently proven Word omissions only when all model rows have an exact unique source anchor. */
export function reconcileInspectedWord(result: ImportedText, source: ImportedText): ImportedText {
  const sourceRows = buildQuestionsFromImport(source)
  const sourceByStem = groupRows(sourceRows)
  const modelRows = (result.questions ?? []).map(row => {
    if (row.verification?.manuallyConfirmed || sourceByStem.has(keyOf(row)) || row.type !== 'choice') return row
    const matches = sourceCandidates(row, sourceRows)
    if (matches.length > 1) return quarantine(row, '原件中有多个候选，无法唯一定位。', true)
    if (!matches.length) return row
    const plan = planSourceRepair(row, matches[0])
    if (!plan) return row
    return plan.confirm ? quarantine(row, '题干或选项与原件不一致，请核对后确认。', true) : plan.next
  })
  const modelByStem = groupRows(modelRows)
  const omitted = [...sourceByStem].filter(([key, rows]) =>
    rows.length === 1 && !modelByStem.has(key) && !hasNoQuestionText(rows[0].stem))
  const covered = new Set<string>()
  const matched = new Map<ParsedQuestion, ParsedQuestion>()
  const candidates = modelRows.map(row => sourceCandidates(row, sourceByStem.get(keyOf(row)) ?? []))
  const claimed = new Map<ParsedQuestion, number>()
  for (const rows of candidates) {
    if (rows.length === 1) claimed.set(rows[0], (claimed.get(rows[0]) ?? 0) + 1)
  }
  const ordered = modelRows.map((question, index) => {
    const rows = sourceByStem.get(keyOf(question))
    if (!rows) return question
    const anchors = candidates[index]
    if (anchors.length > 1 || (anchors.length && claimed.get(anchors[0]) !== 1)) {
      return quarantine(question, '原件或导入结果中有重复题干，请核对题号与章节。')
    }
    const modelText = normalizeQuestionText([question.stem, question.raw, question.passage ?? '',
      ...question.options.map((item) => item.text)].join(' ')).replace(/\s+/g, '')
    const combined = omitted.flatMap(([stem, [row]]) => {
      if (!modelText.includes(stem)) return []
      covered.add(stem)
      return [row]
    })
    // A model merge can carry the next prompt as passage text, unlike a single source row.
    const original = anchors[0] ?? (combined.length && rows.length === 1 && modelByStem.get(keyOf(question))?.length === 1 ? rows[0] : undefined)
    if (!original) return question
    const recovered = combined.length ? { ...question, sourceSection: question.sourceSection ?? original.sourceSection,
      figureAssetIds: [...new Set([question, original, ...combined].flatMap((row) => row.figureAssetIds ?? []))],
      explanationFigureAssetIds: [...new Set([question, original, ...combined].flatMap((row) => row.explanationFigureAssetIds ?? []))],
    } : applySourceFields(question, original)
    matched.set(original, recovered)
    return recovered
  })
  if (!matched.size) return { ...result, questions: ordered }
  let questions = ordered
  if (matched.size === modelRows.length) {
    questions = sourceRows.flatMap((original) => {
      const kept = matched.get(original)
      if (kept) return [kept]
      const key = keyOf(original)
      const imageOnly = original.figureAssetIds?.length && hasNoQuestionText(original.stem)
      if (sourceByStem.get(key)?.length !== 1 || (!hasSourceAnswer(original) && !imageOnly) ||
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
    importWarnings: [...new Set([...(result.importWarnings ?? []), ...(source.importWarnings ?? [])])] }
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
        importWarnings: [...new Set([...(result.importWarnings ?? []), ...(source.importWarnings ?? [])])] }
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
    return [/\.docx$/i.test(original.name) ? inspectImportedRow(row) : row]
  })
  if (!questions.length) throw Object.assign(new Error('检查后未找到有题干或题图的题目，原文件已保留。'), { terminal: true })
  return { ...checked, questions }
}
