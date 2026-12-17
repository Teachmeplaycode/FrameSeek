import type { ParsedQuestion, QuestionVisual } from '../../types'

export class ExplanationImageError extends Error {}

export const questionFigureFields = ['figureAssetIds', 'explanationFigureAssetIds'] as const

export function questionFigureIds(question: ParsedQuestion) {
  return questionFigureFields.flatMap((field) => question[field] ?? [])
}

// Searchable PDF text keeps its page coordinates for editing, even when
// there is no diagram. Do not use a text box to satisfy a missing diagram.
export function isPromptCrop(visual?: QuestionVisual): visual is QuestionVisual {
  return Boolean(visual && !visual.hidePreview && !visual.textOnly && visual.source !== 'synthetic_text')
}
