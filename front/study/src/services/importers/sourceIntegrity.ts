import type { ParsedQuestion } from '../../types'
import { annotatedAnswerMarker } from '../parser/annotatedQuestions'
import { canConfirmQuestionAnswer, hasChoiceLabelGap, inspectChoiceLabels } from '../questions/questionTypes'
import { isPromptCrop, questionFigureFields, questionFigureIds } from '../questions/questionFigureFields'
import { restoreDocxChoiceQuestion } from './docxChoiceRecovery'
import { CHART_MISSING, CHART_TABLE_ONLY, promptNeedsImage } from './conditionReference'
import { orderedChoice } from '../questions/orderedChoice'

const compact = (s = '') => s.normalize('NFKC').replace(/\s+/g, '')
export const stemKey = (row: ParsedQuestion) => compact(row.stem).replace(/_{2,}/g, '____')
export const sourceNumber = (row: ParsedQuestion) => row.raw.normalize('NFKC').match(/^\s*(?:#{1,6}\s*)?(\d{1,4})\s*(?:[.:](?!\d)|[、)])/u)?.[1]
const samePosition = (a: ParsedQuestion, b: ParsedQuestion) =>
  (!a.sourceSection || !b.sourceSection || a.sourceSection === b.sourceSection) &&
  (!sourceNumber(a) || !sourceNumber(b) || sourceNumber(a) === sourceNumber(b)) && compact(a.passage) === compact(b.passage)

/** Only strip a suffix if every line is an actual option from before the original key. */
function absorbedOptions(row: ParsedQuestion, original: ParsedQuestion) {
  if (row.type !== 'choice' || original.type !== 'choice' || !original.options.length) return false
  const lines = row.stem.split('\n').map(compact).filter(Boolean)
  const raw = original.raw.split('\n')
  const marker = raw.findIndex(line => annotatedAnswerMarker.test(line))
  if (marker <= 0) return false
  const options = raw.slice(1, marker).map(compact).filter(line => /^[A-H][.、]/.test(line))
  let start = options.length
  while (lines.length > 1) {
    const i = options.lastIndexOf(lines.pop()!, start - 1)
    if (start === 0 || i < 0) return false
    if (lines.join('') === compact(original.stem)) return true
    start = i
  }
  return false
}

/** A number alone never identifies a question. Refuse ties across chapters. */
export function sourceCandidates(row: ParsedQuestion, originals: ParsedQuestion[]) {
  const key = stemKey(row)
  if (!key) return []
  const possible = originals.filter(original => samePosition(row, original) &&
    (stemKey(original) === key || absorbedOptions(row, original) ||
      (sourceNumber(original) && compact(row.raw) === compact(original.raw))))
  const exact = possible.filter(original => sourceNumber(original) && compact(row.raw) === compact(original.raw))
  return exact.length ? exact : possible
}

export function quarantine(row: ParsedQuestion, reason: string, options = false): ParsedQuestion {
  return { ...row, answerNeedsReview: true, ...(options && { optionNeedsReview: true }),
    verification: { ...row.verification, status: 'needs_review', issues: [...new Set([...(row.verification?.issues ?? []), reason])] },
    warnings: [...new Set([reason, ...row.warnings])] }
}

export function missingCondition(row: ParsedQuestion) {
  if ([row.stem, row.passage, ...row.options.map(o => o.text)].some(text => text?.includes(CHART_MISSING) || text?.includes(CHART_TABLE_ONLY))) return true
  return !row.figureAssetIds?.length && !isPromptCrop(row.visual) &&
    promptNeedsImage(row)
}

// Match the entire placeholder, not a real question discussing encoding errors.
function missingStemText(stem: string) {
  const text = compact(stem).replace(/^(?:第?\d+题|\d+[.、)])/, '').replace(/[()【】\[\]。，,、.：:;；/]/g, '')
  return /^(?:(?:原题(?:文字)?|题干(?:文字)?|题目(?:文字)?)?(?:缺失(?:或?乱码)?|乱码)(?:略|省略)?|�{2,})$/.test(text)
}

export function inspectImportedRow(row: ParsedQuestion, lostFigure = false) {
  if (row.verification?.manuallyConfirmed || row.ignored || row.ocrReviewState === 'ignored') return row
  let checked = inspectChoiceLabels(row)
  if (lostFigure || missingCondition(checked)) checked = quarantine(checked, '题干引用的图表没有定位到，请核对原件。')
  return missingStemText(checked.stem)
    ? quarantine(checked, '原题文字疑似缺失或乱码，请对照原件补录或忽略。')
    : checked
}

function choiceKey(row: ParsedQuestion) {
  const ordered = orderedChoice(row)
  if (ordered) return 'ordered:' + (ordered.labels?.join('') ?? row.answer)
  return [...compact(row.answer).toUpperCase()].sort().join('')
}
export const choiceConflict = (row: ParsedQuestion, original: ParsedQuestion) =>
  row.type === 'choice' && original.type === 'choice' && Boolean(row.answer.trim() && original.answer.trim()) &&
  choiceKey(row) !== choiceKey(original)

function onlyOmissions(row: ParsedQuestion, original: ParsedQuestion) {
  const missing = original.options.filter(option => !row.options.some(item => item.label === option.label))
  if (!missing.length || row.options.length + missing.length !== original.options.length) return false
  return row.options.every(({ label, text }) => {
    const item = original.options.find(option => option.label === label)
    if (!item) return false
    if (item.text === text) return true
    // Before mixed-width support an unrecognized label could also trail the previous option.
    return missing.some(extra => compact(text) === compact(item.text + extra.label + '.' + extra.text))
  })
}

function sameOptions(a: ParsedQuestion, b: ParsedQuestion) {
  return a.options.length === b.options.length && a.options.every((o, i) =>
    o.label === b.options[i].label && o.text === b.options[i].text)
}

export function sameFigures(a: ParsedQuestion, b: ParsedQuestion) {
  return questionFigureFields.every(k => JSON.stringify(a[k] ?? []) === JSON.stringify(b[k] ?? []))
}

export function sourceFigureFields(original: ParsedQuestion) {
  return { figureAssetIds: original.figureAssetIds, explanationFigureAssetIds: original.explanationFigureAssetIds }
}

/** Rebuild only proven fields. A different answer or a user edit requires explicit consent. */
export function planSourceRepair(row: ParsedQuestion, original: ParsedQuestion) {
  if (row.type !== original.type || !samePosition(row, original) || missingCondition(original)) return
  let next = restoreDocxChoiceQuestion(row, original)
  let confirm = Boolean(row.verification?.manuallyConfirmed || row.verification?.status === 'needs_review' || row.ignored)
  const figures = questionFigureIds(original)
  const changeFigures = figures.length > 0 && !sameFigures(row, original)
  if (changeFigures) {
    if (original.figureAssetIds?.some(id => original.explanationFigureAssetIds?.includes(id))) return
    confirm ||= questionFigureIds(row).some(id => !figures.includes(id))
    next = { ...next, ...sourceFigureFields(original) }
  }
  if (row.type === 'choice' && (!sameOptions(next, original) || choiceConflict(next, original) || absorbedOptions(next, original))) {
    if (original.answerSource !== 'source' || original.optionNeedsReview || hasChoiceLabelGap(original.options) ||
      !canConfirmQuestionAnswer(original)) return
    const absorbed = absorbedOptions(next, original)
    confirm ||= choiceConflict(next, original) || !next.answer || !onlyOmissions(next, original) ||
      (next.stem !== original.stem && !absorbed) || Boolean(next.suggestedAnswer || next.suggestedOptions)
    next = { ...next, stem: original.stem, options: original.options, answer: original.answer, answerSource: 'source',
      optionNeedsReview: undefined, answerNeedsReview: undefined, suggestedAnswer: undefined, suggestedOptions: undefined,
      answerRepairNote: undefined,
      warnings: next.warnings.filter(s => !/^(?:选项标号不连续|选择项不完整或重复|答案与选项不匹配|未识别到标准答案)/.test(s)) }
  }
  if (next === row) return
  const verification = row.verification
  if (verification?.status === 'needs_review') {
    const resolved = /^(?:选项标号不连续|题干引用的图表没有定位到|选项答案与原件不一致|题干或选项与原件不一致)/
    const issues = verification.issues?.filter(reason => !resolved.test(reason))
    const complete = Boolean(verification.issues?.length && !issues?.length && canConfirmQuestionAnswer(next))
    next = { ...next, verification: { ...verification, issues, ...(complete && { status: 'verified', manuallyConfirmed: true }) },
      answerNeedsReview: complete ? undefined : true,
      warnings: next.warnings.filter(reason => !resolved.test(reason)) }
  }
  confirm ||= stemKey(next) !== stemKey(original)
  // Repeat the structural checks before offering a change. Unknown review reasons must survive.
  if (changeFigures && !sameFigures(next, original)) return
  if (row.type === 'choice' && (!sameOptions(next, original) || !canConfirmQuestionAnswer(next) ||
    choiceConflict(next, original) || hasChoiceLabelGap(next.options))) return
  if (missingCondition(next)) return
  return { next, confirm, figuresOnly: next.stem === row.stem && sameOptions(row, next) && next.answer === row.answer }
}
