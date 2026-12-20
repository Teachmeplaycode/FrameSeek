import { maskQuotedLiterals } from '../parser/quotedLiterals'
import { READING_WRITING_QUESTION_TYPES, type ImportMode, type ParsedQuestion, type QuestionOption, type QuestionType, type ReadingWritingQuestionType } from '../../types'
import { normalizeAnswer } from '../grading/normalize'
import { isChoiceQuestion, isVisualOnlyQuestion } from './visualQuestion'
import { normalizeRichQuestionText } from './richTextBlocks'
import { isCodeReferenceOnly } from './codeStatement'
import { inspectOrderedChoice, orderedChoice } from './orderedChoice'
import { inspectBlankAnswer, isExplicitBlankSuggestion, withBlankReview } from './blankAnswers'

export { countBlankSlots, normalizeBlankStem, resolveBlankAnswers, splitBlankAnswerGroups } from './blankAnswers'

export function isReadingWritingQuestionType(type: string | undefined): type is ReadingWritingQuestionType {
  return READING_WRITING_QUESTION_TYPES.some((candidate) => candidate === type)
}

export function needsReadingPassage(question: ParsedQuestion, origin?: ImportMode): boolean {
  if (origin !== 'material' || question.type !== 'reading' || isVisualOnlyQuestion(question)) return false

  const passage = question.passage?.trim()
  const segments = (passage || question.stem).trim().split(/\n+|(?<=[.!?。！？])\s+/).map((segment) => segment.trim()).filter(Boolean)
  // The last segment of a legacy stem is the prompt. Only prose before it counts.
  const candidates = passage ? segments : segments.slice(0, -1)
  const minimumWords = passage ? 35 : 50
  let words = 0
  let sentences = 0
  for (const segment of candidates) {
    if (/[?？:：]$/.test(segment) || /\p{Script=Han}/u.test(segment)
      || /^(?:\d+[.)]\s*)?(?:read|choose|select|identify|(?:according to|based on) the (?:passage|text|article))\b/i.test(segment)) {
      words = 0
      sentences = 0
      continue
    }
    words += segment.match(/\b[A-Za-z]+(?:['’][A-Za-z]+)*\b/g)?.length ?? 0
    if (/[.!]["'”’)]*$/.test(segment)) sentences++
    if (words >= minimumWords && sentences >= 2) return false
  }
  return true
}

// Old Word imports carried the preceding 判断题 heading into open questions.
// Never offer a binary control for a stored paragraph-length key.
export function suspectJudgment(q: ParsedQuestion) {
  return q.type === 'true_false' && q.sourceSection === '判断题' && q.answer.trim().length > 5
    && !isVisualOnlyQuestion(q) && !canConfirmQuestionAnswer(q)
}

export function isPracticeQuestion(question: ParsedQuestion, origin?: ImportMode): boolean {
  const ordered = orderedChoice(question)
  return question.ocrReviewState !== 'needs_review' && question.ocrReviewState !== 'ignored'
    && !isCodeReferenceOnly(question) && question.enabled && !question.ignored && !question.answerNeedsReview && !question.optionNeedsReview
    && !suspectJudgment(question) && (!ordered || Boolean(ordered.labels))
    && !inspectBlankAnswer(question)?.warning && !needsReadingPassage(question, origin)
}

export function canConfirmQuestionAnswer(question: ParsedQuestion): boolean {
  if (isCodeReferenceOnly(question)) return false
  const ordered = orderedChoice(question)
  if (ordered) return Boolean(ordered.labels)
  const answer = normalizeAnswer(question.answer).toUpperCase()
  if (isChoiceQuestion(question)) {
    return hasCompleteChoiceOptions(question.options) && /^[A-H]+$/.test(answer)
      && [...answer].every((label) => question.options.some((option) => option.label.trim().toUpperCase() === label))
  }
  if (question.optionNeedsReview) return false
  const blank = inspectBlankAnswer(question)
  if (blank) return blank.gradable
  if (question.type === 'true_false') return /^(?:√|×|TRUE|FALSE|T|F|对|错|正确|错误)$/.test(answer)
  return Boolean(question.answer.trim())
}

/** A gap is evidence of a possible omission. Never infer a fixed number of choices. */
export function hasChoiceLabelGap(options: QuestionOption[]): boolean {
  const labels = new Set(options.map(option => option.label.trim().toUpperCase()))
  return [...labels].some(label => /^[B-H]$/.test(label) && !labels.has(String.fromCharCode(label.charCodeAt(0) - 1)))
}

/** Only quarantine new imports. Opening a saved attempt must not invalidate a confirmed layout. */
export function inspectChoiceLabels(question: ParsedQuestion): ParsedQuestion {
  if (!isChoiceQuestion(question) || question.optionNeedsReview || question.verification?.manuallyConfirmed ||
    !hasChoiceLabelGap(question.options)) return question
  const issue = '选项标号不连续，请核对原件，已保留现有选项。'
  return { ...question, optionNeedsReview: true, answerNeedsReview: true,
    verification: { ...question.verification, status: 'needs_review', issues: [...new Set([...(question.verification?.issues ?? []), issue])] },
    warnings: [...new Set([issue, ...question.warnings])] }
}

export function hasCompleteChoiceOptions(options: QuestionOption[]): boolean {
  const labels = options.map((option) => option.label.trim().toUpperCase())
  return labels.length >= 2 && new Set(labels).size === labels.length
    && labels.every((label, index) => /^[A-H]$/.test(label) && options[index].text.trim())
}

/** Deterministically split sequential choice options glued onto a prior option (e.g. "等待时间   D触发时间"). */
export function splitGluedChoiceOptions(options: QuestionOption[]): QuestionOption[] {
  if (!options.length) return options
  const result = options.map((option) => ({ ...option }))
  let changed = true
  while (changed) {
    changed = false
    const existing = new Set(result.map((opt) => opt.label.trim().toUpperCase()).filter(Boolean))
    for (let idx = 0; idx < result.length; idx += 1) {
      const label = result[idx].label.trim().toUpperCase()
      const text = result[idx].text
      if (!/^[A-G]$/.test(label) || !text) continue
      const nextLabel = String.fromCharCode(label.charCodeAt(0) + 1)
      if (existing.has(nextLabel)) continue
      const pattern = new RegExp(
        `(?:(?:\\s{2,}|\\t|\\n)\\s*(?:[（(]?${nextLabel}[)）.．、:：]\\s*|${nextLabel}\\s+|${nextLabel}(?=[\\u4e00-\\u9fff]))|(?<=\\s)[（(]?${nextLabel}[)）.．、:：]\\s*)(?=\\S)`,
      )
      const match = pattern.exec(maskQuotedLiterals(text))
      if (!match) continue
      const left = text.slice(0, match.index).trim()
      const right = text.slice(match.index + match[0].length).trim()
      if (!left || !right) continue
      result[idx] = { label, text: left }
      result.splice(idx + 1, 0, { label: nextLabel, text: right })
      changed = true
      break
    }
  }
  return result
}

/** Repair glued choice options, rich tables/code blocks, and unnormalized blank stems/answers on stored or imported questions. */
export function repairQuestionStructure<T extends ParsedQuestion>(question: T): T {
  let updated: T = question
  if (isChoiceQuestion(updated) && updated.options.length) {
    const fixedOptions = splitGluedChoiceOptions(updated.options)
    if (fixedOptions.length !== updated.options.length) {
      updated = { ...updated, options: fixedOptions }
    }
  }
  if (updated.type !== 'code') {
    const richStem = normalizeRichQuestionText(updated.stem)
    const richAnswer = normalizeRichQuestionText(updated.answer)
    const richExplanation = updated.explanation ? normalizeRichQuestionText(updated.explanation) : updated.explanation
    if (richStem !== updated.stem || richAnswer !== updated.answer || richExplanation !== updated.explanation) {
      updated = { ...updated, stem: richStem, answer: richAnswer, explanation: richExplanation }
    }
  }
  if (updated.type === 'choice') return inspectOrderedChoice(updated)
  const blank = inspectBlankAnswer(updated)
  if (blank) {
    if (blank.stem !== updated.stem) updated = { ...updated, stem: blank.stem }
    if (blank.groups.length >= 2 && blank.groups.length !== updated.blankAnswers?.length) {
      updated = { ...updated, blankAnswers: blank.groups }
    }
    return withBlankReview(updated, blank)
  }
  return updated
}

export function canConfirmSuggestedAnswer(question: ParsedQuestion): boolean {
  const answer = question.suggestedAnswer
  if (!(question.answerNeedsReview || question.optionNeedsReview) || !answer) return false
  const blank = inspectBlankAnswer(question)
  if ((question.answer.trim() || blank?.groups.length) && !blank?.warning) return false
  if (blank && !isExplicitBlankSuggestion(question, answer)) return false
  const proposal = { ...question, options: question.suggestedOptions ?? question.options, answer, blankAnswers: undefined }
  return canConfirmQuestionAnswer(proposal)
}

// Keep banks and in-progress rounds created with the early grouped type usable.
export function restoreQuestionType<T extends ParsedQuestion>(question: T): T {
  if (String(question.type) !== 'english') return question
  const { english, ...rest } = question as T & { english?: { kind?: string; acceptedAnswers?: string[][] } }
  const kind = english?.kind
  const type = kind === 'cloze' ? 'passage_cloze' : isReadingWritingQuestionType(kind) ? kind : question.options.length >= 2 ? 'reading' : 'writing'
  const sourceType = 'sourceType' in rest && String(rest.sourceType) === 'english' ? { sourceType: type } : {}
  return { ...rest, ...sourceType, type, blankAnswers: english?.acceptedAnswers ?? question.blankAnswers } as T
}

export function restorePracticeTypes(types: QuestionType[]): QuestionType[] {
  return [...new Set(types.flatMap((type) => String(type) === 'english' ? READING_WRITING_QUESTION_TYPES : [type]))]
}
