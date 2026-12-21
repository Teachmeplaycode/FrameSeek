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
import { choiceConflict, inspectImportedRow, planSourceRepair, quarantine, sourceCandidates, sourceFigureFields, sourceNumber, stemKey as keyOf } from './sourceIntegrity'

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

function hasNumberedKeyMarker(question: ParsedQuestion) {
  if (!question.sourceSection || !numberedLine.test(question.raw.normalize('NFKC'))) return false
  return withoutFencedCode(question.raw).split('\n').some((line) => annotatedAnswerMarker.test(line))
}

function hasSourceAnswer(question: ParsedQuestion) {
  return hasNumberedKeyMarker(question) && question.answerSource === 'source' && (canConfirmQuestionAnswer(question) || Boolean(inspectBlankAnswer(question)?.warning))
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
      const candidateAnswer = candidate.answer.trim()
      const booleanKey = /^(?:[√×对错]|正确|错误|true|false)$/i.test(candidateAnswer)
      if (source.type === 'true_false' && candidateAnswer && !booleanKey) {
        question.suggestedType = question.type
        question.warnings = [...new Set([...question.warnings, '原文分节与题目答案格式冲突，已保留非判断题型，请核对'])]
      } else {
        question.type = source.type
      }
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
  const modelStems = new Set(modelRows.map(keyOf))
  const positions = new Map(sourceRows.map((row, i) => [row, i]))
  const matched = new Map<ParsedQuestion, ParsedQuestion>()
  const covered = new Set<ParsedQuestion>()
  const claims = new Map<ParsedQuestion, number>()
  const candidates = modelRows.map(question => {
    const rows = sourceByStem.get(keyOf(question)) ?? []
    const anchors = sourceCandidates(question, rows)
    // Accept a merge only when the model added the next, distinct prompt as
    // a passage. An option or a substring of the raw text is never a merge.
    if (!anchors.length && question.passage && question.type !== 'choice' && !question.verification?.manuallyConfirmed) {
      const first = sourceCandidates({ ...question, passage: undefined }, rows)
      if (first.length === 1 && !first[0].passage && first[0].type === question.type) {
        const next = sourceRows[positions.get(first[0])! + 1]
        if (next && !next.passage && next.type === first[0].type && next.sourceSection === first[0].sourceSection &&
          !hasNoQuestionText(next.stem) &&
          !modelStems.has(keyOf(next)) && sourceByStem.get(keyOf(next))?.length === 1 &&
          normalizeQuestionText(question.passage) === normalizeQuestionText(next.stem)) {
          return { anchors: first, combined: next }
        }
      }
    }
    return { anchors, combined: undefined }
  })
  for (const { anchors } of candidates) {
    if (anchors.length === 1) claims.set(anchors[0], (claims.get(anchors[0]) ?? 0) + 1)
  }
  const ordered = modelRows.map((question, index) => {
    const { anchors, combined } = candidates[index]
    const original = anchors[0]
    if (!original) {
      if (!question.verification?.manuallyConfirmed && sourceByStem.has(keyOf(question))) {
        return quarantine(question, '题号、章节或材料与原件未能对齐，请核对。')
      }
      return question
    }
    if (anchors.length > 1 || claims.get(original) !== 1) {
      return question.verification?.manuallyConfirmed ? question :
        quarantine(question, '原件或导入结果中有重复题干，请核对题号与章节。')
    }
    if (combined) covered.add(combined)
    let recovered: ParsedQuestion
    if (combined) {
      const parts = [original, combined]
      // Keep a model-only attachment when neither part has a Word image.
      // Never promote an original solution image to a visible condition.
      const images = parts.some(row => questionFigureIds(row).length) ? parts : [question]
      recovered = { ...question, sourceSection: question.sourceSection ?? original.sourceSection,
        figureAssetIds: [...new Set(images.flatMap(row => row.figureAssetIds ?? []))],
        explanationFigureAssetIds: [...new Set(images.flatMap(row => row.explanationFigureAssetIds ?? []))] }
    } else recovered = applySourceFields(question, original)
    matched.set(original, recovered)
    return recovered
  })

  const notices = new Set([...(result.importWarnings ?? []), ...(source.importWarnings ?? [])])
  const missing: number[] = []
  const ids = new Set(modelRows.map(row => row.id))
  const aligned = matched.size > 0 && matched.size === modelRows.length
  let restored = 0
  const rebuilt: ParsedQuestion[] = []
  const unclaimed: string[] = []
  sourceRows.forEach((original, index) => {
    const kept = matched.get(original)
    if (kept) { rebuilt.push(kept); return }
    if (covered.has(original)) return
    const imageOnly = original.figureAssetIds?.length && hasNoQuestionText(original.stem)
    const group = sourceByStem.get(keyOf(original))!
    const unique = group.length === 1 || (sourceNumber(original) && group.every(other =>
      other === original || (sourceNumber(other) && sourceNumber(other) !== sourceNumber(original))))
    const emptyKey = original.answerNeedsReview && !original.answer.trim() && hasNumberedKeyMarker(original)
    if (!aligned || !unique || (!hasSourceAnswer(original) && !imageOnly && !emptyKey)) {
      if (!hasNoQuestionText(original.stem) || imageOnly) missing.push(index + 1)
      unclaimed.push(...questionFigureIds(original))
      return
    }
    let id = original.id
    while (ids.has(id)) id += '_source'
    ids.add(id)
    rebuilt.push({ ...original, id })
    restored++
  })
  const questions = aligned ? rebuilt : ordered
  if (restored) notices.add('已按 Word 原件补回 ' + restored + ' 道整理时遗漏的题目，请按原题顺序查看。')
  if (missing.length) {
    const sample = missing.slice(0, 8).join('、')
    notices.add('Word 原件第 ' + sample + ' 题' + (missing.length > 8 ? '等 ' + missing.length + ' 道题' : '') +
      '未能唯一对齐，可能已改写、合并或漏导，请对照原件核对。')
  }
  const assigned = new Set(questions.flatMap(questionFigureIds))
  // Frontend and backend extractions have different IDs for the same bytes.
  const sourceImages = new Set(source.figureAssets?.map(asset => asset.dataUrl))
  const extra = result.figureAssets?.filter(asset => !sourceImages.has(asset.dataUrl)).map(asset => asset.id) ?? []
  const unassignedFigureAssetIds = [...new Set([...extra, ...(result.unassignedFigureAssetIds ?? []),
    ...(source.unassignedFigureAssetIds ?? []), ...unclaimed])].filter(id => !assigned.has(id))
  const needed = new Set([...assigned, ...unassignedFigureAssetIds])
  const figureAssets = [...new Map([...(result.figureAssets ?? []), ...(source.figureAssets ?? [])]
    .filter((asset) => needed.has(asset.id)).map((asset) => [asset.id, asset])).values()]
  return { ...result, questions, figureAssets, unassignedFigureAssetIds,
    importWarnings: [...notices] }
}

export async function finishDocumentInspection(result: ImportedText, original: File, signal: AbortSignal): Promise<ImportedText> {
  let checked = result
  if (/\.docx?$/i.test(original.name)) {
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
        checked = { ...result, importWarnings: [...(result.importWarnings ?? []),
          '未能读取 Word 原件进行逐题核对，已保留整理结果，请确认题数与图表。'] }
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
    return [inspectImportedRow(row)]
  })
  if (!questions.length) throw Object.assign(new Error('检查后未找到有题干或题图的题目，原文件已保留。'), { terminal: true })
  return { ...checked, questions }
}
