import type { ParsedQuestion, QuestionType } from '../../types'
import { canConfirmSuggestedAnswer } from '../questions/questionTypes'
import { QUESTION_TYPE_LABELS } from '../questions/visualQuestion'

export type ConflictGroupKind = 'type' | 'answer'

export type ConflictGroup = {
  id: string
  kind: ConflictGroupKind
  section: string
  title: string
  actionLabel: string
  questionIds: string[]
  samples: { id: string; number: number; stem: string }[]
  targetType?: QuestionType
}

const BOOLEAN_KEY_RE = /^(?:[√×对错]|正确|错误|true|false)$/i

function questionTypeLabel(type: QuestionType): string {
  return QUESTION_TYPE_LABELS[type] ?? type
}

/**
 * Group actionable conflicts by section + single-field change so large imported banks
 * (e.g. 200 questions with 15 type or answer conflicts) can be repaired in one click
 * with explicit blast radius and reversible undo.
 */
export function buildConflictGroups(questions: ParsedQuestion[]): ConflictGroup[] {
  const typeBuckets = new Map<string, { section: string; from: QuestionType; to: QuestionType; items: { id: string; number: number; stem: string }[] }>()
  const answerBuckets = new Map<string, { section: string; items: { id: string; number: number; stem: string }[] }>()

  questions.forEach((question, index) => {
    if (question.ignored) return
    const section = question.sourceSection?.trim() || '未分节'
    const entry = { id: question.id, number: index + 1, stem: question.stem.replace(/\s+/g, ' ').trim().slice(0, 72) }

    let targetType: QuestionType | undefined
    if (question.suggestedType && question.suggestedType !== question.type) {
      targetType = question.suggestedType
    } else if (
      question.type === 'true_false'
      && question.answer.trim()
      && !BOOLEAN_KEY_RE.test(question.answer.trim())
      && (question.answer.trim().length > 16 || /\n/.test(question.answer.trim()))
    ) {
      targetType = 'short'
    }

    if (targetType) {
      const key = `type::${section}::${question.type}::${targetType}`
      const bucket = typeBuckets.get(key) ?? { section, from: question.type, to: targetType, items: [] }
      bucket.items.push(entry)
      typeBuckets.set(key, bucket)
      return
    }

    if (question.answerNeedsReview && question.suggestedAnswer && canConfirmSuggestedAnswer(question)) {
      const key = `answer::${section}`
      const bucket = answerBuckets.get(key) ?? { section, items: [] }
      bucket.items.push(entry)
      answerBuckets.set(key, bucket)
    }
  })

  const groups: ConflictGroup[] = []
  for (const [id, bucket] of typeBuckets) {
    const fromLabel = questionTypeLabel(bucket.from)
    const toLabel = questionTypeLabel(bucket.to)
    groups.push({
      id,
      kind: 'type',
      section: bucket.section,
      title: `${bucket.section} · ${bucket.items.length} 题疑似应为${toLabel}（当前：${fromLabel}）`,
      actionLabel: `全部改为${toLabel}（${bucket.items.length} 题）`,
      questionIds: bucket.items.map((item) => item.id),
      samples: bucket.items,
      targetType: bucket.to,
    })
  }

  for (const [id, bucket] of answerBuckets) {
    groups.push({
      id,
      kind: 'answer',
      section: bucket.section,
      title: `${bucket.section} · ${bucket.items.length} 题已有 AI 建议答案待确认`,
      actionLabel: `批量采纳建议答案（${bucket.items.length} 题）`,
      questionIds: bucket.items.map((item) => item.id),
      samples: bucket.items,
    })
  }

  return groups.sort((a, b) => b.questionIds.length - a.questionIds.length)
}
