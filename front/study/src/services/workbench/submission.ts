import type { QuizQuestion } from '../../types'
import { withoutEmptyCalculations } from '../editor/answerBlocks'
import type { Work, Workbench } from './schema'

// Freeze the exact set of questions that were answered for grading, retry
// and review. Visibility is a draft preference and never controls scoring.
export function submittedSheet(sheet: Workbench, work?: Work): Workbench {
  if (!sheet.followUp) return sheet
  const { followUp, ...base } = sheet
  const cells = work?.[base.blocks.length]
  if (cells?.[1] || withoutEmptyCalculations(cells?.[0] ?? '').trim()) {
    base.blocks = [...base.blocks, followUp]
  }
  return base
}

export function submittedQuestion(question: QuizQuestion, work?: Work): QuizQuestion {
  return question.workbench?.followUp
    ? { ...question, workbench: submittedSheet(question.workbench, work) } : question
}
