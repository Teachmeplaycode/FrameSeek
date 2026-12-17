import type { StudySet } from '../../types'
import { restoreDocxChoiceQuestion } from '../importers/docxChoiceRecovery'
import { explanationVersion, invalidateGenerated } from '../importers/questionExplanation'
import { explanationComplete } from '../questions/choiceReasons'
import { applyQuestionExplanation } from '../questions/questionExplanation'
import { questionFigureFields, questionFigureIds } from '../questions/questionFigureFields'

/** Adopt background additions without replacing edits in an open question bank. */
export function applyOrganizationSnapshot(current: StudySet, stored: StudySet) {
  if (!current.questions.length) {
    current.questions = stored.questions
    current.ocr = stored.ocr
    current.unassignedFigureAssetIds = stored.unassignedFigureAssetIds
    current.typeReview = stored.typeReview
    current.importWarnings = stored.importWarnings
    return
  }
  const byId = new Map(stored.questions.map((question) => [question.id, question]))
  if (stored.aiOrganization?.recoveredIds?.length && current.aiOrganization?.status !== 'complete') {
    const existing = new Set(current.questions.map(q => q.id))
    for (const id of stored.aiOrganization.recoveredIds) {
      const added = byId.get(id)
      if (added && !existing.has(id)) current.questions.push(added)
    }
  }
  const assigned = new Set(current.questions.flatMap(questionFigureIds))
  for (const question of current.questions) {
    const saved = byId.get(question.id)
    if (!saved || question.type !== saved.type || question.stem !== saved.stem || question.ignored) continue
    if (saved.answerLayout && !question.answerLayout) question.answerLayout = saved.answerLayout
    for (const field of questionFigureFields) {
      const figures = (saved[field] ?? []).filter((id) => !assigned.has(id))
      if (!figures.length) continue
      question[field] = [...(question[field] ?? []), ...figures]
      for (const id of figures) assigned.add(id)
    }
    if (!question.explanationEdited) {
      invalidateGenerated(question)
      applyQuestionExplanation(question, saved)
      if (saved.explanationTask && saved.explanationTask.version === explanationVersion(question) &&
        (!explanationComplete(question) || saved.explanationTask.status === 'complete')) {
        question.explanationTask = saved.explanationTask
      }
    }
    if (!question.answer.trim() && saved.answerNeedsReview && saved.suggestedAnswer &&
      question.passage === saved.passage && JSON.stringify(question.options) === JSON.stringify(saved.options) &&
      (!question.suggestedAnswer || (question.suggestedAnswer === saved.suggestedAnswer && !question.answerRepairNote))) {
      question.answerNeedsReview = true
      question.suggestedAnswer = saved.suggestedAnswer
      question.suggestedOptions = saved.suggestedOptions
      question.answerRepairNote = saved.answerRepairNote
    }
  }
  const unassigned = new Set([...(current.unassignedFigureAssetIds ?? []), ...(stored.unassignedFigureAssetIds ?? [])])
  current.unassignedFigureAssetIds = [...unassigned].filter((id) => !assigned.has(id))
}

export function applyOrganizationExplanations(current: StudySet, stored: StudySet) {
  const byId = new Map(stored.questions.map((question) => [question.id, question]))
  for (const question of current.questions) {
    const saved = byId.get(question.id)
    if (saved && !question.explanationEdited) applyQuestionExplanation(question, saved)
  }
}

/** Retain section labels when synchronizing an open or older saved copy of the same bank. */
export function applyDocxSectionSnapshot(current: StudySet, stored: StudySet) {
  if (!stored.docxSectionsRecovered) return
  const byId = new Map(stored.questions.map((question) => [question.id, question.sourceSection]))
  for (const question of current.questions) {
    const section = byId.get(question.id)
    if (section && !question.sourceSection) question.sourceSection = section
  }
  current.docxSectionsRecovered = true
}

/** Replay source-backed structural repairs without overwriting an edited row. */
export function applyDocxChoiceSnapshot(current: StudySet, stored: StudySet) {
  if (!stored.docxChoicesRecovered || current.docxChoicesRecovered) return
  const byId = new Map(stored.questions.map((question) => [question.id, question]))
  const previous = current.questions
  current.questions = previous.map((question) => {
    const source = byId.get(question.id)
    if (!source) return question
    const repaired = restoreDocxChoiceQuestion(question, source)
    if (repaired !== question) applyQuestionExplanation(repaired, source)
    return repaired
  })
  if (current.questions.some((question, index) => question !== previous[index])) {
    current.aiSupplemented = stored.aiSupplemented
  }
  current.docxChoicesRecovered = true
}

/** Copy the original Word layout onto the same question IDs, preserving all other edits. */
export function applyDocxFigureSnapshot(current: StudySet, saved: StudySet) {
  if (!saved.docxFigureRecovery) return
  const additions = new Set(saved.docxFigureRecovery.addedQuestionIds)
  const byId = new Map(saved.questions.map((question) => [question.id, question]))
  for (const question of current.questions) {
    const original = byId.get(question.id)
    if (!original) continue
    for (const field of questionFigureFields) question[field] = original[field]
  }
  for (const [index, question] of saved.questions.entries()) {
    if (!additions.has(question.id) || current.questions.some(({ id }) => id === question.id)) continue
    const nextId = saved.questions[index + 1]?.id
    const insertion = current.questions.findIndex(({ id }) => id === nextId)
    current.questions.splice(insertion < 0 ? current.questions.length : insertion, 0, question)
  }
  current.unassignedFigureAssetIds = saved.unassignedFigureAssetIds
  current.importWarnings = saved.importWarnings
  current.docxFigureRecovery = saved.docxFigureRecovery
}
